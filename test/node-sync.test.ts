import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateOffloadPolicy } from "../src/node-policy.ts";
import {
	buildTailscaleRsyncArgs,
	captureWorkspaceArtifacts,
	cleanupWorkerWorkspace,
	prepareWorkerWorkspace,
	slotCacheEnv,
	sweepOrphanedWorktrees,
} from "../src/node-sync.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-node-sync-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(args: string[], cwd: string): string {
	const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", ...args], {
		cwd,
		encoding: "utf8",
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return res.stdout.trim();
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("peer-bus node git workspace sync (bundle + tracked diff + untracked + mirror mutex)", () => {
	test("round-trips unpushed commits, dirty tracked edits, and untracked files while excluding .env, then cleans up worktrees", async () => {
		const root = makeTempDir();
		const originBare = join(root, "origin.git");
		const devRepo = join(root, "dev-repo");
		const mirrorCache = join(root, "node-cache");
		const workDir1 = join(root, "node-work", "task-1-e1");
		const workDir2 = join(root, "node-work", "task-2-e1");

		// 1. Seed a bare origin repo and clone into devRepo
		mkdirSync(originBare, { recursive: true });
		git(["init", "--bare", "-b", "main"], originBare);
		git(["clone", originBare, devRepo], root);
		git(["config", "user.email", "test@example.com"], devRepo);
		git(["config", "user.name", "Test User"], devRepo);

		writeFileSync(join(devRepo, ".gitignore"), "ignored.log\n");
		writeFileSync(join(devRepo, "hello.txt"), "v1\n");
		git(["add", "."], devRepo);
		git(["commit", "-m", "initial"], devRepo);
		git(["push", "-u", "origin", "main"], devRepo);

		// 2. Make an UNPUSHED local commit + a dirty tracked edit + a new untracked test file + a sensitive .env
		writeFileSync(join(devRepo, "committed.txt"), "unpushed-commit-content\n");
		git(["add", "committed.txt"], devRepo);
		git(["commit", "-m", "unpushed feature commit"], devRepo);

		writeFileSync(join(devRepo, "hello.txt"), "v1\ndirty-tracked-line\n");
		mkdirSync(join(devRepo, "src"), { recursive: true });
		writeFileSync(join(devRepo, "src", "brand-new.ts"), "export const answer = 42;\n");
		writeFileSync(join(devRepo, ".env"), "SECRET=never-ship-this\n");
		writeFileSync(join(devRepo, "ignored.log"), "should-not-ship\n");

		// 3. Capture artifacts
		const captured = captureWorkspaceArtifacts(devRepo, {
			repoOverride: "danieljohnmorris/demo-repo",
			cloneUrlOverride: originBare,
		});
		expect(captured.workspaceSpec.sync_mode).toBe("git-bundle");
		expect(captured.workspaceSpec.bundle_sha256).toBeTruthy();
		expect(captured.workspaceSpec.tracked_patch_sha256).toBeTruthy();
		expect(captured.workspaceSpec.untracked_sha256).toBeTruthy();
		expect(captured.attachments.map((a) => a.name).sort()).toEqual([
			"commits.bundle",
			"tracked.patch",
			"untracked.json",
		]);
		expect(captured.warnings.some((w) => w.includes(".env"))).toBe(true);

		const bundleBuf = Buffer.from(
			captured.attachments.find((a) => a.name === "commits.bundle")!.data_base64!,
			"base64",
		);
		const trackedBuf = Buffer.from(
			captured.attachments.find((a) => a.name === "tracked.patch")!.data_base64!,
			"base64",
		);
		const untrackedBuf = Buffer.from(
			captured.attachments.find((a) => a.name === "untracked.json")!.data_base64!,
			"base64",
		);

		// 4. Reconstruct TWO concurrent slots against the exact same bare mirror (verifies per-repo mutex!)
		const [prep1, prep2] = await Promise.all([
			prepareWorkerWorkspace(workDir1, mirrorCache, captured.workspaceSpec, {
				bundle: bundleBuf,
				trackedPatch: trackedBuf,
				untrackedJson: untrackedBuf,
			}),
			prepareWorkerWorkspace(workDir2, mirrorCache, captured.workspaceSpec, {
				bundle: bundleBuf,
				trackedPatch: trackedBuf,
				untrackedJson: untrackedBuf,
			}),
		]);

		for (const prep of [prep1, prep2]) {
			expect(readFileSync(join(prep.workDir, "committed.txt"), "utf8")).toBe("unpushed-commit-content\n");
			expect(readFileSync(join(prep.workDir, "hello.txt"), "utf8")).toBe("v1\ndirty-tracked-line\n");
			expect(readFileSync(join(prep.workDir, "src", "brand-new.ts"), "utf8")).toBe("export const answer = 42;\n");
			// Sensitive .env and gitignored files MUST NOT exist in reconstructed worktree!
			expect(existsSync(join(prep.workDir, ".env"))).toBe(false);
			expect(existsSync(join(prep.workDir, "ignored.log"))).toBe(false);
		}

		// Tampered SHA-256 must fail closed before touching git
		await expect(
			prepareWorkerWorkspace(join(root, "node-work", "task-bad"), mirrorCache, captured.workspaceSpec, {
				bundle: bundleBuf,
				trackedPatch: Buffer.from("tampered"),
				untrackedJson: untrackedBuf,
			}),
		).rejects.toThrow(/SHA-256 mismatch/);

		// 5. Cleanup & orphan sweep
		await cleanupWorkerWorkspace(prep1.workDir, prep1.mirrorDir);
		await cleanupWorkerWorkspace(prep2.workDir, prep2.mirrorDir);
		expect(existsSync(workDir1)).toBe(false);
		expect(existsSync(workDir2)).toBe(false);

		const orphanDir = join(root, "node-work", "task-999-e1");
		mkdirSync(orphanDir, { recursive: true });
		const swept = await sweepOrphanedWorktrees(join(root, "node-work"), mirrorCache);
		expect(swept).toBe(1);
		expect(existsSync(orphanDir)).toBe(false);

		// 6. Slot-scoped write caches vs shared read caches
		const env0 = slotCacheEnv(mirrorCache, 0, "danieljohnmorris/demo-repo");
		const env1 = slotCacheEnv(mirrorCache, 1, "danieljohnmorris/demo-repo");
		expect(env0.CARGO_TARGET_DIR).not.toBe(env1.CARGO_TARGET_DIR);
		expect(env0.CARGO_HOME).toBe(env1.CARGO_HOME);
		expect(env0.BUN_INSTALL_CACHE_DIR).toBe(env1.BUN_INSTALL_CACHE_DIR);
	});

	test("buildTailscaleRsyncArgs & policy enforce opt-in allowlists, block shell metacharacters/option injection, and exclude sensitive files", () => {
		const args = buildTailscaleRsyncArgs("dan@omarchy-2:/home/dan/code/app", "/tmp/work", ["omarchy-*"]);
		expect(args).toContain("--rsh=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new");
		expect(args).toContain("--exclude=.git/");
		expect(args).toContain("--exclude=.env");
		expect(args).toContain("--exclude=.env.*");
		expect(args).toContain("--exclude=postgres.env");
		expect(args).toContain("--exclude=*.pem");
		expect(args).toContain("--exclude=*.key");
		expect(args).toContain("--exclude=credentials.json");
		expect(args).toContain("--filter=:- .gitignore");
		expect(args[args.length - 2]).toBe("dan@omarchy-2:/home/dan/code/app/");
		expect(args[args.length - 1]).toBe("/tmp/work/");

		// Unallowlisted host rejected
		expect(() => buildTailscaleRsyncArgs("dan@evil-box:/tmp/app", "/tmp/work", ["omarchy-*"])).toThrow(
			/not in --allow-tailscale-host/,
		);
		// Option injection / shell metacharacters / path traversal rejected
		expect(() => buildTailscaleRsyncArgs("-oProxyCommand=id:/tmp/app", "/tmp/work", ["*"])).toThrow(/invalid tailscale host/i);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:/tmp/app;rm -rf /", "/tmp/work", ["omarchy-*"])).toThrow(
			/invalid tailscale_source characters/i,
		);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:/tmp/$(whoami)", "/tmp/work", ["omarchy-*"])).toThrow(
			/invalid tailscale_source characters/i,
		);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:/tmp/'quoted'", "/tmp/work", ["omarchy-*"])).toThrow(
			/invalid tailscale_source characters/i,
		);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:relative/path", "/tmp/work", ["omarchy-*"])).toThrow(
			/invalid tailscale remote path/i,
		);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:/home/dan/../etc", "/tmp/work", ["omarchy-*"])).toThrow(
			/invalid tailscale remote path/i,
		);
		expect(() => buildTailscaleRsyncArgs("dan@omarchy-2:/home/dan/app", "-evil", ["omarchy-*"])).toThrow(
			/invalid rsync destination/i,
		);

		// Policy refuses tailscale-rsync unless explicitly enabled on worker node
		const tsSpec = {
			schema: "offload/v1" as const,
			mode: "compute" as const,
			argv: ["cargo", "test"],
			workspace: {
				sync_mode: "tailscale-rsync" as const,
				repo: "danieljohnmorris/demo",
				tailscale_source: "dan@omarchy-2:/home/dan/code/demo",
			},
			timeout_seconds: 300,
			offload_depth: 0,
			nonce: "0123456789abcdef0123456789abcdef",
			created_at: new Date().toISOString(),
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		};
		expect(
			evaluateOffloadPolicy(tsSpec, {
				allowModes: ["compute"],
				allowCmd: ["cargo"],
				allowAgents: [],
				allowRepos: ["danieljohnmorris/*"],
				allowTailscaleRsync: false,
				allowTailscaleHosts: ["omarchy-*"],
			}).allowed,
		).toBe(false);
		expect(
			evaluateOffloadPolicy(tsSpec, {
				allowModes: ["compute"],
				allowCmd: ["cargo"],
				allowAgents: [],
				allowRepos: ["danieljohnmorris/*"],
				allowTailscaleRsync: true,
				allowTailscaleHosts: ["omarchy-*"],
			}).allowed,
		).toBe(true);
	});
});
