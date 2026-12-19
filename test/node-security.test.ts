import { afterEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeaseKeeper, type LeaseLossReason } from "../src/lease-keeper.ts";
import {
	evaluateOffloadPolicy,
	matchesRepoPattern,
	redactSecrets,
	scrubChildEnv,
	validateTailscaleSource,
	validateUnifiedPatch,
	validateUntrackedManifest,
	type NodeExecutionPolicy,
} from "../src/node-policy.ts";
import {
	MAX_OFFLOAD_DEPTH,
	NonceReplayCache,
	generateNonce,
	loadOrCreateNodeIdentityKey,
	resolveNodeSecret,
	signOffloadSpecEd25519,
	signOffloadSpecHmac,
	verifyOffloadAuthorization,
	verifyOffloadSpecEd25519,
	verifyOffloadSpecHmac,
	type OffloadSpecV1,
} from "../src/node-spec.ts";
import { createStore } from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-node-sec-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function baseComputeSpec(overrides: Partial<OffloadSpecV1> = {}): OffloadSpecV1 {
	const now = Date.now();
	return {
		schema: "offload/v1",
		mode: "compute",
		argv: ["cargo", "test", "--workspace"],
		workspace: { sync_mode: "git-bundle", repo: "danieljohnmorris/peer-bus", base_ref: "abc123" },
		timeout_seconds: 600,
		offload_depth: 0,
		nonce: generateNonce(),
		created_at: new Date(now).toISOString(),
		expires_at: new Date(now + 3600_000).toISOString(),
		...overrides,
	};
}

const DEFAULT_POLICY: NodeExecutionPolicy = {
	allowModes: ["compute", "agent"],
	allowCmd: ["cargo", "bun", "pytest"],
	allowAgents: ["claude", "codex"],
	allowRepos: ["danieljohnmorris/*"],
	blockInjectedPrompts: true,
};

describe("peer-bus node cryptographic auth & NO-REMOTE-EXEC-1", () => {
	test("HMAC-SHA256 and Ed25519 sign/verify, reject tampering, expiry, replay, recursion, and external bridges", () => {
		const homeDir = makeTempDir();
		const secret = "test-cluster-secret-0123456789abcdef";
		const spec = baseComputeSpec();
		const signedHmac = signOffloadSpecHmac(spec, secret);
		expect(verifyOffloadSpecHmac(signedHmac, secret)).toBe(true);
		expect(verifyOffloadSpecHmac(signedHmac, "wrong-secret")).toBe(false);
		expect(verifyOffloadSpecHmac({ ...signedHmac, argv: ["cargo", "publish"] }, secret)).toBe(false);

		const idKey = loadOrCreateNodeIdentityKey(homeDir);
		const idKey2 = loadOrCreateNodeIdentityKey(homeDir);
		expect(idKey2.keyId).toBe(idKey.keyId);
		const signedEd = signOffloadSpecEd25519(spec, idKey);
		expect(verifyOffloadSpecEd25519(signedEd, idKey.pubkeyB64)).toBe(true);
		expect(verifyOffloadSpecEd25519({ ...signedEd, argv: ["cargo", "clean"] }, idKey.pubkeyB64)).toBe(false);

		const okTask = {
			id: 1,
			created_by_id: "cli:hades:1",
			created_by_name: "cli@hades",
			meta: { provenance: { trust: "human_supervisor", origin_host: "hades" } },
		};
		const replayCache = new NonceReplayCache();

		// Valid HMAC
		const hmacAuth = verifyOffloadAuthorization(okTask, signedHmac, {
			nodeSecret: secret,
			localHostName: "omarchy-2",
			replayCache,
		});
		expect(hmacAuth.ok).toBe(true);
		replayCache.record(signedHmac.nonce);

		// Replayed nonce rejected
		const replayAuth = verifyOffloadAuthorization(okTask, signedHmac, {
			nodeSecret: secret,
			localHostName: "omarchy-2",
			replayCache,
		});
		expect(replayAuth.ok).toBe(false);
		if (!replayAuth.ok) expect(replayAuth.reason).toContain("replayed");

		// Valid Ed25519 pinned key
		const edAuth = verifyOffloadAuthorization(okTask, signedEd, {
			trustedKeys: { [idKey.keyId]: idKey.pubkeyB64 },
			localHostName: "omarchy-2",
		});
		expect(edAuth.ok).toBe(true);

		// NO-REMOTE-EXEC-1: external_bridge & untrusted ALWAYS rejected even with valid HMAC!
		const bridgeTask = {
			id: 2,
			created_by_id: "bridge:github:1",
			created_by_name: "github@bridge",
			meta: { provenance: { trust: "external_bridge", origin_host: "github" } },
		};
		const bridgeAuth = verifyOffloadAuthorization(bridgeTask, signOffloadSpecHmac(baseComputeSpec(), secret), {
			nodeSecret: secret,
			localHostName: "omarchy-2",
		});
		expect(bridgeAuth.ok).toBe(false);
		if (!bridgeAuth.ok) expect(bridgeAuth.reason).toContain("NO-REMOTE-EXEC-1");

		// Expired spec rejected
		const expiredSpec = signOffloadSpecHmac(
			baseComputeSpec({ expires_at: new Date(Date.now() - 5000).toISOString() }),
			secret,
		);
		const expAuth = verifyOffloadAuthorization(okTask, expiredSpec, { nodeSecret: secret });
		expect(expAuth.ok).toBe(false);
		if (!expAuth.ok) expect(expAuth.reason).toContain("expired");

		// Recursion depth >= MAX_OFFLOAD_DEPTH rejected
		const recursiveSpec = signOffloadSpecHmac(baseComputeSpec({ offload_depth: MAX_OFFLOAD_DEPTH }), secret);
		const recAuth = verifyOffloadAuthorization(okTask, recursiveSpec, { nodeSecret: secret });
		expect(recAuth.ok).toBe(false);
		if (!recAuth.ok) expect(recAuth.reason).toContain("offload_depth");

		// Unsigned local allowed ONLY when allowLocalUnsigned=true AND same host
		const unsignedSpec = baseComputeSpec();
		expect(
			verifyOffloadAuthorization(okTask, unsignedSpec, { allowLocalUnsigned: false, localHostName: "hades" }).ok,
		).toBe(false);
		expect(
			verifyOffloadAuthorization(okTask, unsignedSpec, { allowLocalUnsigned: true, localHostName: "omarchy-2" }).ok,
		).toBe(false);
		expect(
			verifyOffloadAuthorization(okTask, unsignedSpec, { allowLocalUnsigned: true, localHostName: "hades" }).ok,
		).toBe(true);

		// resolveNodeSecret reads from explicit env file
		const envFile = join(homeDir, "custom.env");
		writeFileSync(envFile, 'export PEER_BUS_NODE_SECRET="file-secret-xyz"\n', { mode: 0o600 });
		expect(resolveNodeSecret({}, envFile, homeDir)).toBe("file-secret-xyz");
	});
});

describe("peer-bus node policy, patch/path validation, env scrubbing & secret redaction", () => {
	test("enforces deny-by-default allowlists, blocks shells & protected branches, validates repos", () => {
		expect(evaluateOffloadPolicy(baseComputeSpec(), DEFAULT_POLICY)).toEqual({ allowed: true });

		// Disallowed binary
		const disallowed = evaluateOffloadPolicy(baseComputeSpec({ argv: ["curl", "https://example.com"] }), DEFAULT_POLICY);
		expect(disallowed.allowed).toBe(false);

		// Shells always blocked even if someone accidentally adds sh/bash to allowCmd
		const badPolicy: NodeExecutionPolicy = { ...DEFAULT_POLICY, allowCmd: ["sh", "bash", "zsh", "cargo"] };
		for (const shellBin of ["sh", "/bin/bash", "zsh", "env", "sudo"]) {
			const res = evaluateOffloadPolicy(baseComputeSpec({ argv: [shellBin, "-c", "id"] }), badPolicy);
			expect(res.allowed).toBe(false);
		}

		// Repo glob matching
		expect(matchesRepoPattern("danieljohnmorris/peer-bus", ["danieljohnmorris/*"])).toBe(true);
		expect(matchesRepoPattern("evil/repo", ["danieljohnmorris/*"])).toBe(false);
		expect(matchesRepoPattern("../escape", ["*"])).toBe(false);
		const badRepo = evaluateOffloadPolicy(
			baseComputeSpec({ workspace: { sync_mode: "git-bundle", repo: "evil/repo" } }),
			DEFAULT_POLICY,
		);
		expect(badRepo.allowed).toBe(false);

		// Agent mode policy & protected branch guard
		const goodAgent = baseComputeSpec({
			mode: "agent",
			argv: undefined,
			harness: "codex",
			prompt: "Add unit tests for lease renewal",
			push_branch: "feat/lease-tests",
		});
		expect(evaluateOffloadPolicy(goodAgent, DEFAULT_POLICY)).toEqual({ allowed: true });

		const mainBranchAgent = { ...goodAgent, push_branch: "main" };
		expect(evaluateOffloadPolicy(mainBranchAgent, DEFAULT_POLICY).allowed).toBe(false);

		const badHarness = { ...goodAgent, harness: "agy" as const };
		expect(evaluateOffloadPolicy(badHarness, DEFAULT_POLICY).allowed).toBe(false);

		// Tailscale source validation
		expect(validateTailscaleSource("dan@omarchy-2:/home/dan/code/repo", ["omarchy-*"]).ok).toBe(true);
		expect(validateTailscaleSource("dan@evil-host:/home/dan/code/repo", ["omarchy-*"]).ok).toBe(false);
		expect(validateTailscaleSource("dan@omarchy-2:/home/dan/../etc/passwd", ["omarchy-*"]).ok).toBe(false);
		expect(validateTailscaleSource("dan@omarchy-2:/tmp/a;rm -rf /", ["*"]).ok).toBe(false);
	});

	test("validateUnifiedPatch blocks traversal, .git/hooks, .gitmodules, symlink 120000, and sensitive files", () => {
		const safePatch = [
			"diff --git a/src/foo.ts b/src/foo.ts",
			"index 1111111..2222222 100644",
			"--- a/src/foo.ts",
			"+++ b/src/foo.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		expect(validateUnifiedPatch(safePatch)).toEqual({ ok: true, files: ["src/foo.ts"] });

		const symlinkPatch = [
			"diff --git a/evil-link b/evil-link",
			"new file mode 120000",
			"--- /dev/null",
			"+++ b/evil-link",
			"@@ -0,0 +1 @@",
			"+/Users/dan/.ssh/id_rsa",
		].join("\n");
		const symRes = validateUnifiedPatch(symlinkPatch);
		expect(symRes.ok).toBe(false);
		if (!symRes.ok) expect(symRes.reason).toContain("120000");

		const hookPatch = [
			"diff --git a/.git/hooks/post-checkout b/.git/hooks/post-checkout",
			"new file mode 100755",
			"--- /dev/null",
			"+++ b/.git/hooks/post-checkout",
		].join("\n");
		expect(validateUnifiedPatch(hookPatch).ok).toBe(false);

		const traversalPatch = "diff --git a/../escape.txt b/../escape.txt\n--- /dev/null\n+++ b/../escape.txt\n";
		expect(validateUnifiedPatch(traversalPatch).ok).toBe(false);

		const gitmodulesPatch = "diff --git a/.gitmodules b/.gitmodules\n--- /dev/null\n+++ b/.gitmodules\n";
		expect(validateUnifiedPatch(gitmodulesPatch).ok).toBe(false);

		const envPatch = "diff --git a/.env.local b/.env.local\n--- /dev/null\n+++ b/.env.local\n";
		expect(validateUnifiedPatch(envPatch).ok).toBe(false);
	});

	test("validateUntrackedManifest checks SHA-256, safe paths, and blocks inline secrets", () => {
		const content = "export const ok = true;\n";
		const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
		expect(validateUntrackedManifest([{ path: "src/new.ts", content, mode: "0644", sha256 }]).ok).toBe(true);
		expect(validateUntrackedManifest([{ path: "src/new.ts", content, mode: "0644", sha256: "deadbeef" }]).ok).toBe(false);
		expect(validateUntrackedManifest([{ path: "../evil.ts", content, mode: "0644", sha256 }]).ok).toBe(false);

		const fakeToken = "ghp_" + "1234567890abcdefghij1234567890";
		const secretSha = createHash("sha256").update(fakeToken, "utf8").digest("hex");
		expect(validateUntrackedManifest([{ path: "src/leak.ts", content: fakeToken, mode: "0644", sha256: secretSha }]).ok).toBe(
			false,
		);
	});

	test("scrubChildEnv removes bus/cloud secrets and redactSecrets scrubs synthetic tokens from logs", () => {
		const scrubbedCompute = scrubChildEnv(
			{
				PATH: "/usr/bin:/bin",
				PEER_BUS_URL: "postgresql://u:p@host/db",
				PEER_BUS_NODE_SECRET: "cluster-secret",
				GITHUB_TOKEN: "tok",
				ANTHROPIC_API_KEY: "ant-tok",
			},
			{ mode: "compute", taskId: 42, nodeHost: "omarchy-2", offloadDepth: 1 },
		);
		expect(scrubbedCompute.PATH).toBe("/usr/bin:/bin");
		expect(scrubbedCompute.PEER_BUS_URL).toBeUndefined();
		expect(scrubbedCompute.PEER_BUS_NODE_SECRET).toBeUndefined();
		expect(scrubbedCompute.GITHUB_TOKEN).toBeUndefined();
		expect(scrubbedCompute.ANTHROPIC_API_KEY).toBeUndefined();
		expect(scrubbedCompute.PEER_BUS_OFFLOAD_TASK_ID).toBe("42");
		expect(scrubbedCompute.PEER_BUS_OFFLOAD_DEPTH).toBe("1");

		// Agent mode keeps model API keys for the local harness while still stripping bus DB & node secrets
		const scrubbedAgent = scrubChildEnv(
			{
				PEER_BUS_URL: "postgresql://u:p@host/db",
				PEER_BUS_NODE_SECRET: "cluster-secret",
				ANTHROPIC_API_KEY: "ant-tok",
			},
			{ mode: "agent", taskId: 43, nodeHost: "omarchy-2", offloadDepth: 1 },
		);
		expect(scrubbedAgent.PEER_BUS_URL).toBeUndefined();
		expect(scrubbedAgent.PEER_BUS_NODE_SECRET).toBeUndefined();
		expect(scrubbedAgent.ANTHROPIC_API_KEY).toBe("ant-tok");

		const syntheticLog = [
			"aws=" + "AKIA" + "IOSFODNN7EXAMPLE",
			"ant=" + "sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz",
			"slack=" + ["xoxb", "1234567890", "abcdefghijklmno"].join("-"),
			"pg=postgresql://alice:s3cr3tPass@db.neon.tech/bus",
		].join("\n");
		const redacted = redactSecrets(syntheticLog);
		expect(redacted.count).toBe(4);
		expect(redacted.text).toContain("[REDACTED:aws_access_key]");
		expect(redacted.text).toContain("[REDACTED:anthropic_api_key]");
		expect(redacted.text).toContain("[REDACTED:slack_token]");
		expect(redacted.text).toContain("[REDACTED:postgres_uri_credentials]");
		expect(redacted.text).not.toContain("IOSFODNN7EXAMPLE");
		expect(redacted.text).not.toContain("s3cr3tPass");
	});

	test("LeaseKeeper fires onClaimLost on task cancellation and epoch/owner loss", async () => {
		const dir = makeTempDir();
		const store = createStore({ backend: "sqlite", path: join(dir, "bus.sqlite") });
		await store.migrate();
		try {
			const ownerA = { id: "node:a", name: "node@a#1" };
			const ownerB = { id: "node:b", name: "node@b#2" };
			const t1 = await store.createTask(ownerA, { title: "Job 1" });
			const t2 = await store.createTask(ownerA, { title: "Job 2" });
			const claimed1 = await store.claimTask(ownerA, { id: t1.id, leaseSeconds: 30 });
			const claimed2 = await store.claimTask(ownerA, { id: t2.id, leaseSeconds: 30 });
			expect(claimed1).not.toBeNull();
			expect(claimed2).not.toBeNull();

			const losses: Array<{ taskId: number; reason: LeaseLossReason }> = [];
			let fakeNow = Date.now();
			const keeper = new LeaseKeeper(store, {
				minRenewMs: 0,
				now: () => fakeNow,
				onClaimLost: (taskId, reason) => losses.push({ taskId, reason }),
			});
			keeper.track(t1.id, ownerA, 30, claimed1!.epoch);
			keeper.track(t2.id, ownerA, 30, claimed2!.epoch);

			// Cancel t1 externally -> onClaimLost fires with "cancelled"
			await store.cancelTask(t1.id, ownerB);
			// Reclaim t2 after expiry by ownerB -> onClaimLost fires with "owner_changed"
			const reclaimed2 = await store.claimTask(ownerB, { id: t2.id, leaseSeconds: 30, nowMs: fakeNow + 60_000 });
			expect(reclaimed2?.claimed_by_id).toBe(ownerB.id);

			fakeNow += 15_000;
			await keeper.tick(fakeNow);
			expect(losses).toEqual([
				{ taskId: t1.id, reason: "cancelled" },
				{ taskId: t2.id, reason: "owner_changed" },
			]);
			expect(keeper.size).toBe(0);
		} finally {
			await store.close();
		}
	});
});
