import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentHarnessArgv, createNodeRuntimeState, runNodeTick } from "../src/node.ts";
import { extractOffloadResult, generateNonce, signOffloadSpecHmac, type OffloadSpecV1 } from "../src/node-spec.ts";
import { runOffload } from "../src/offload.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";
import { isHandoffV1Data, validateHandoffV1 } from "../src/swarm.ts";

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", ...args], {
		cwd,
		encoding: "utf8",
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
	}
	return res.stdout.trim();
}

function createRepoFixture(root: string): { bareOrigin: string; devRepo: string } {
	const bareOrigin = join(root, "origin.git");
	const devRepo = join(root, "dev-repo");
	git(root, ["init", "--bare", "-b", "main", bareOrigin]);
	git(root, ["clone", bareOrigin, devRepo]);
	git(devRepo, ["config", "user.name", "PeerBus Test"]);
	git(devRepo, ["config", "user.email", "test@peer-bus.local"]);

	writeFileSync(join(devRepo, "src.txt"), "initial\n", "utf8");
	git(devRepo, ["add", "src.txt"]);
	git(devRepo, ["commit", "-m", "initial commit"]);
	git(devRepo, ["push", "-u", "origin", "main"]);
	return { bareOrigin, devRepo };
}

function writeMockAgentBinary(dir: string, filename: string, scriptBody: string): string {
	const p = join(dir, filename);
	writeFileSync(p, `#!/usr/bin/env node\n${scriptBody}\n`, { encoding: "utf8", mode: 0o755 });
	chmodSync(p, 0o755);
	return p;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const d = tmpDirs.pop()!;
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
});

describe("Slice 3 — Remote headless agent offloading", () => {
	it("builds non-interactive argv cleanly for claude, codex, agy, and omp", () => {
		expect(buildAgentHarnessArgv("claude", "fix tests", { model: "claude-sonnet-4-6" })).toEqual([
			"claude",
			"-p",
			"fix tests",
			"--model",
			"claude-sonnet-4-6",
			"--output-format",
			"text",
		]);
		expect(buildAgentHarnessArgv("codex", "add kani proof", { model: "gpt-5.4" })).toEqual([
			"codex",
			"exec",
			"--model",
			"gpt-5.4",
			"add kani proof",
		]);
		expect(buildAgentHarnessArgv("agy", "audit auth", { model: "gemini-pro" })).toEqual([
			"agy",
			"-p",
			"audit auth",
			"--model",
			"gemini-pro",
		]);
		expect(buildAgentHarnessArgv("omp", "refactor sync", { binaryOverride: "/usr/local/bin/omp-custom" })).toEqual([
			"/usr/local/bin/omp-custom",
			"-p",
			"refactor sync",
		]);
	});

	it("runs mock agent in isolated worktree branch, pushes to origin, attaches result.patch, wakes requester with handoff/v1, and cleans up worktree", async () => {
		const root = mkTmp("pb-node-agent-");
		const { bareOrigin, devRepo } = createRepoFixture(root);
		const store = new SqliteBusStore(join(root, "bus.sqlite"));
		await store.migrate();
		const secret = "agent-cluster-secret-0123456789abcdef";

		// Requester orchestrator session
		const requester = { id: "agy:orchestrator-1", name: "orch@Hades#01", host: "Hades", agent: "agy" };
		await store.heartbeat(requester, { status: "idle" });

		// Write mock codex harness script that verifies scrubbed env + depth=1, edits + commits on feature branch
		const mockCodex = writeMockAgentBinary(
			root,
			"mock-codex",
			`
const fs = require("node:fs");
const cp = require("node:child_process");
if (process.env.PEER_BUS_OFFLOAD_DEPTH !== "1") {
  console.error("EXPECTED PEER_BUS_OFFLOAD_DEPTH=1, got " + process.env.PEER_BUS_OFFLOAD_DEPTH);
  process.exit(2);
}
if (process.env.PEER_BUS_NODE_SECRET || process.env.DATABASE_URL) {
  console.error("SENSITIVE ENV LEAKED");
  process.exit(3);
}
const argv = process.argv.slice(2);
if (argv[0] !== "exec" || argv[1] !== "--model" || argv[2] !== "gpt-5.4") {
  console.error("UNEXPECTED ARGV: " + JSON.stringify(argv));
  process.exit(4);
}
const branch = cp.execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8" }).trim();
if (branch !== "feat/remote-agent-test") {
  console.error("WRONG BRANCH: " + branch);
  process.exit(5);
}
fs.writeFileSync("src.txt", "initial\\nupdated-by-remote-agent\\n");
fs.writeFileSync("agent-added.txt", "new feature file\\n");
cp.execSync("git -c user.name='Mock Agent' -c user.email='agent@peer-bus.local' add src.txt agent-added.txt");
cp.execSync("git -c user.name='Mock Agent' -c user.email='agent@peer-bus.local' commit -m 'feat: remote agent change'");
const fakeToken = "sk-ant-" + "api03-MOCKAGENTSECRET0123456789abcdef0123456789";
console.log("AGENT_DONE prompt=" + argv[3] + " leak=" + fakeToken);
`,
		);

		const stateDir = join(root, "node-state");
		const workerState = createNodeRuntimeState(store, {
			host: "omarchy-agent-1",
			slotsMax: 2,
			maxLoadRatio: 0.9,
			minFreeMemMb: 256,
			capabilities: ["linux", "codex"],
			autoCaps: false,
			nodeSecret: secret,
			allowGitPush: true,
			stateDir,
			jitterScale: 0,
			agentBinaries: { codex: mockCodex },
			policy: {
				allowModes: ["agent"],
				allowCmd: [],
				allowAgents: ["codex"],
				allowRepos: ["danieljohnmorris/*"],
			},
			metricsProvider: () => ({
				cpuCount: 8,
				load1m: 0.4,
				memFreeMb: 16384,
				memTotalMb: 32768,
				platform: "linux",
				arch: "x64",
			}),
		});

		const submitted = await runOffload(store, {
			me: requester,
			cwd: devRepo,
			mode: "agent",
			harness: "codex",
			model: "gpt-5.4",
			prompt: "Implement remote feature cleanly",
			pushBranch: "feat/remote-agent-test",
			repoOverride: "danieljohnmorris/demo-agent",
			cloneUrlOverride: bareOrigin,
			nodeSecret: secret,
			replyToSession: requester.id,
			async: true,
		});
		expect(submitted.async).toBe(true);
		expect(submitted.taskId).toBeGreaterThan(0);

		const claimed = await runNodeTick(store, workerState);
		expect(claimed).toBe(1);

		// Wait for background agent job to finish
		const job = workerState.activeJobs.get(submitted.taskId);
		expect(job).toBeDefined();
		await job!.done;

		// 1. Task completed with result_branch, result_commit, redacted stdout, and artifact_message_id
		const finished = await store.getTask(submitted.taskId);
		expect(finished?.status).toBe("completed");
		const res = extractOffloadResult(finished!);
		expect(res).not.toBeNull();
		expect(res?.exit_code).toBe(0);
		expect(res?.host).toBe("omarchy-agent-1");
		expect(res?.result_branch).toBe("feat/remote-agent-test");
		expect(res?.result_commit).toMatch(/^[0-9a-f]{40}$/);
		expect(res?.secrets_redacted_count).toBeGreaterThanOrEqual(1);
		expect(res?.stdout_tail).toContain("[REDACTED:");
		expect(res?.stdout_tail).not.toContain("MOCKAGENTSECRET");
		expect(res?.artifact_message_id).toBeGreaterThan(0);

		// 2. Branch was actually pushed to bare origin.git with exact commit SHA
		const pushedSha = git(bareOrigin, ["rev-parse", "refs/heads/feat/remote-agent-test"]);
		expect(pushedSha).toBe(res?.result_commit);

		// 3. result.patch attachment exists on artifact message and contains our changes
		const att = await store.getAttachmentData(res!.artifact_message_id!, 0);
		expect(att).not.toBeNull();
		expect(att?.meta.name).toBe("result.patch");
		const patchText = att!.data.toString("utf8");
		expect(patchText).toContain("updated-by-remote-agent");
		expect(patchText).toContain("new feature file");

		// 4. Requester received a valid handoff/v1 wake packet
		const recent = await store.recent(requester.id, 10);
		const wake = recent.find((m) => m.to_id === requester.id && m.labels?.kind === "offload-complete");
		expect(wake).toBeDefined();
		expect(isHandoffV1Data(wake?.meta?.data)).toBe(true);
		const handoff = validateHandoffV1(wake!.meta!.data);
		expect(handoff.status).toBe("done");
		expect(handoff.files.some((f) => f.path === "src.txt" && f.action === "modified")).toBe(true);
		expect(handoff.files.some((f) => f.path === "agent-added.txt" && f.action === "created")).toBe(true);
		expect(handoff.facts.find((f) => f.key === "result_branch")?.value).toBe("feat/remote-agent-test");
		expect(handoff.facts.find((f) => f.key === "branch_pushed")?.value).toBe(true);

		// 5. Worktree was cleaned up
		const workDir = join(stateDir, "node-work");
		const remaining = existsSync(workDir) ? readdirSync(workDir) : [];
		expect(remaining).toEqual([]);

		await store.close();
	});

	it("does not push branch when --allow-git-push is false but still returns result.patch and handoff/v1", async () => {
		const root = mkTmp("pb-node-agent-nopush-");
		const { bareOrigin, devRepo } = createRepoFixture(root);
		const store = new SqliteBusStore(join(root, "bus.sqlite"));
		await store.migrate();
		const secret = "nopush-cluster-secret-0123456789abcdef";

		const requester = { id: "agy:orchestrator-2", name: "orch@Hades#02", host: "Hades", agent: "agy" };
		await store.heartbeat(requester, { status: "idle" });

		const mockClaude = writeMockAgentBinary(
			root,
			"mock-claude",
			`
const fs = require("node:fs");
const cp = require("node:child_process");
fs.writeFileSync("src.txt", "initial\\nno-push-edit\\n");
cp.execSync("git -c user.name='Mock' -c user.email='m@local' add src.txt");
cp.execSync("git -c user.name='Mock' -c user.email='m@local' commit -m 'local commit only'");
console.log("CLAUDE_OK");
`,
		);

		const workerState = createNodeRuntimeState(store, {
			host: "omarchy-nopush",
			slotsMax: 1,
			maxLoadRatio: 0.9,
			minFreeMemMb: 128,
			capabilities: ["claude"],
			autoCaps: false,
			nodeSecret: secret,
			allowGitPush: false,
			stateDir: join(root, "node-state"),
			jitterScale: 0,
			agentBinaries: { claude: mockClaude },
			policy: {
				allowModes: ["agent"],
				allowCmd: [],
				allowAgents: ["claude"],
				allowRepos: ["danieljohnmorris/*"],
			},
			metricsProvider: () => ({
				cpuCount: 4,
				load1m: 0.2,
				memFreeMb: 8192,
				memTotalMb: 16384,
				platform: "linux",
				arch: "x64",
			}),
		});

		const submitted = await runOffload(store, {
			me: requester,
			cwd: devRepo,
			mode: "agent",
			harness: "claude",
			prompt: "Edit src.txt",
			pushBranch: "feat/no-push-branch",
			repoOverride: "danieljohnmorris/demo-nopush",
			cloneUrlOverride: bareOrigin,
			nodeSecret: secret,
			replyToSession: requester.id,
			async: true,
		});

		expect(await runNodeTick(store, workerState)).toBe(1);
		await workerState.activeJobs.get(submitted.taskId)!.done;

		const finished = await store.getTask(submitted.taskId);
		const res = extractOffloadResult(finished!);
		expect(finished?.status).toBe("completed");
		expect(res?.result_commit).toMatch(/^[0-9a-f]{40}$/);
		expect(res?.artifact_message_id).toBeGreaterThan(0);

		// Bare origin must NOT have feat/no-push-branch
		const checkRef = spawnSync("git", ["rev-parse", "--verify", "refs/heads/feat/no-push-branch"], {
			cwd: bareOrigin,
			encoding: "utf8",
		});
		expect(checkRef.status).not.toBe(0);

		const recent = await store.recent(requester.id, 10);
		const wake = recent.find((m) => m.labels?.kind === "offload-complete");
		const handoff = validateHandoffV1(wake!.meta!.data);
		expect(handoff.facts.find((f) => f.key === "branch_pushed")?.value).toBe(false);

		await store.close();
	});

	it("blocks protected branches (--branch main/master) on both client and worker node by default", async () => {
		const root = mkTmp("pb-node-agent-branch-");
		const { bareOrigin, devRepo } = createRepoFixture(root);
		const store = new SqliteBusStore(join(root, "bus.sqlite"));
		await store.migrate();
		const secret = "branch-guard-secret-0123456789abcdef";
		const requester = { id: "cli:dev", name: "dev@Hades", host: "Hades", agent: "cli" };

		// 1. Client rejects --branch main immediately
		await expect(
			runOffload(store, {
				me: requester,
				cwd: devRepo,
				mode: "agent",
				harness: "codex",
				prompt: "Modify main directly",
				pushBranch: "main",
				repoOverride: "danieljohnmorris/demo",
				cloneUrlOverride: bareOrigin,
				nodeSecret: secret,
				async: true,
			}),
		).rejects.toThrow(/protected/i);

		// 2. Even if a signed task targeting main is injected directly, default node refuses to claim it
		const now = Date.now();
		const craftedSpec = signOffloadSpecHmac(
			{
				schema: "offload/v1",
				mode: "agent",
				harness: "codex",
				prompt: "Direct push to main",
				push_branch: "main",
				workspace: { sync_mode: "none" },
				timeout_seconds: 60,
				offload_depth: 0,
				nonce: generateNonce(),
				created_at: new Date(now).toISOString(),
				expires_at: new Date(now + 60_000).toISOString(),
			},
			secret,
		);
		const injected = await store.createTask(requester, {
			title: "direct main push",
			channel: "offload",
			meta: { offload: craftedSpec, provenance: { trust: "same_machine" } },
		});

		const workerState = createNodeRuntimeState(store, {
			host: "omarchy-guard",
			slotsMax: 2,
			maxLoadRatio: 0.9,
			minFreeMemMb: 128,
			capabilities: ["codex"],
			autoCaps: false,
			nodeSecret: secret,
			stateDir: join(root, "node-state"),
			jitterScale: 0,
			policy: {
				allowModes: ["agent"],
				allowCmd: [],
				allowAgents: ["codex"],
				allowRepos: ["*"],
			},
			metricsProvider: () => ({
				cpuCount: 4,
				load1m: 0.1,
				memFreeMb: 8192,
				memTotalMb: 16384,
				platform: "linux",
				arch: "x64",
			}),
		});

		expect(await runNodeTick(store, workerState)).toBe(0);
		expect((await store.getTask(injected.id))?.status).toBe("open");

		await store.close();
	});

	it("blocks nested/recursive offloads when offload_depth >= 1 on both client and worker node", async () => {
		const root = mkTmp("pb-node-agent-depth-");
		const store = new SqliteBusStore(join(root, "bus.sqlite"));
		await store.migrate();
		const secret = "depth-guard-secret-0123456789abcdef";
		const requester = { id: "cli:nested", name: "nested@omarchy", host: "omarchy", agent: "cli" };

		// 1. Client running inside an offloaded job (PEER_BUS_OFFLOAD_DEPTH=1) is blocked
		await expect(
			runOffload(store, {
				me: requester,
				cwd: root,
				mode: "agent",
				harness: "codex",
				prompt: "Spawn recursive sub-offload",
				syncMode: "none",
				nodeSecret: secret,
				env: { ...process.env, PEER_BUS_OFFLOAD_DEPTH: "1" },
				async: true,
			}),
		).rejects.toThrow(/MAX_OFFLOAD_DEPTH|nested offload/i);

		// 2. Worker node also refuses any crafted spec with offload_depth >= 1
		const now = Date.now();
		const nestedSpec: OffloadSpecV1 = signOffloadSpecHmac(
			{
				schema: "offload/v1",
				mode: "agent",
				harness: "codex",
				prompt: "Nested task",
				workspace: { sync_mode: "none" },
				timeout_seconds: 60,
				offload_depth: 1,
				nonce: generateNonce(),
				created_at: new Date(now).toISOString(),
				expires_at: new Date(now + 60_000).toISOString(),
			},
			secret,
		);
		const injected = await store.createTask(requester, {
			title: "nested agent offload",
			channel: "offload",
			meta: { offload: nestedSpec, provenance: { trust: "same_machine" } },
		});

		const workerState = createNodeRuntimeState(store, {
			host: "omarchy-depth",
			slotsMax: 2,
			maxLoadRatio: 0.9,
			minFreeMemMb: 128,
			capabilities: ["codex"],
			autoCaps: false,
			nodeSecret: secret,
			stateDir: join(root, "node-state"),
			jitterScale: 0,
			policy: {
				allowModes: ["agent"],
				allowCmd: [],
				allowAgents: ["codex"],
				allowRepos: ["*"],
			},
			metricsProvider: () => ({
				cpuCount: 4,
				load1m: 0.1,
				memFreeMb: 8192,
				memTotalMb: 16384,
				platform: "linux",
				arch: "x64",
			}),
		});

		expect(await runNodeTick(store, workerState)).toBe(0);
		expect((await store.getTask(injected.id))?.status).toBe("open");

		await store.close();
	});
});
