import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	agySessionIdentity,
	cleanupStaleAgyState,
	createAgySidecarTickState,
	deriveLabelFromPrompt,
	discoverAgyDaemons,
	findAgyAncestorPid,
	formatPushMessage,
	handleAgyHookPayload,
	isValidAgyConversationId,
	parseHostPort,
	resolveActiveAgySession,
	runAgySidecarTick,
	shouldPushAgyMessage,
	updateAgySessionLabel,
} from "../src/agy.ts";
import { runDoctor, runSetup, runUninstall } from "../src/setup.ts";
import { createStore, localHost } from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-agy-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Antigravity (agy) hooks & push helpers", () => {
	test("registers stable conversationId identity, updates status/label, and injects unread messages once", async () => {
		const dir = makeTempDir();
		const stateDir = join(dir, "state");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "my-app");
		mkdirSync(workDir, { recursive: true });
		const storeCfg = { backend: "sqlite", path: dbPath };
		const convId = "a4ad0916-c177-4a82-bca3-80ffce4db54f";

		// 1. SessionStart registers session and returns startup systemMessage
		const startOut = await handleAgyHookPayload(
			{
				hookEventName: "SessionStart",
				conversationId: convId,
				cwd: workDir,
				modelName: "gemini-3-pro",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		expect(Array.isArray(startOut.injectSteps)).toBe(true);
		const bound = resolveActiveAgySession(workDir, stateDir, {});
		expect(bound?.id).toBe(`agy:${convId}`);
		expect(bound?.name).toContain("my-app@");
		expect(bound?.name).toContain("#a4ad");

		// 2. Another peer sends a direct question to this agy session
		const store = createStore(storeCfg);
		try {
			await store.migrate();
			const sender = {
				id: "codex:mac:1:abcd",
				name: "api@mac#abcd",
				host: "mac",
				agent: "codex",
				cwd: workDir,
			};
			await store.heartbeat(sender, { status: "working", label: "running tests" });
			await store.send(sender, `agy:${convId}`, "ask", "Did the auth migration pass?");
		} finally {
			await store.close();
		}

		// 3. PreInvocation marks session working, derives label, and injects unread message
		const preOut = await handleAgyHookPayload(
			{
				hookEventName: "PreInvocation",
				conversationId: convId,
				cwd: workDir,
				modelName: "gemini-3-pro",
				lastUserInput: "Fix the auth middleware timeout tests",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		const steps = preOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
		expect(steps).toHaveLength(1);
		expect(steps[0]!.systemMessage.systemMessage).toContain("Did the auth migration pass?");

		// 4. Subsequent PreInvocation does NOT re-inject the same message
		const preOut2 = await handleAgyHookPayload(
			{
				hookEventName: "PreInvocation",
				conversationId: convId,
				cwd: workDir,
				modelName: "gemini-3-pro",
				lastUserInput: "yes",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		expect(preOut2).toEqual({});

		// 5. Explicit peer_label override is preserved across Stop hook
		updateAgySessionLabel(`agy:${convId}`, "custom manual label", stateDir);
		await handleAgyHookPayload(
			{
				hookEventName: "Stop",
				conversationId: convId,
				cwd: workDir,
				modelName: "gemini-3-pro",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);

		const checkStore = createStore(storeCfg);
		try {
			const rows = await checkStore.listSessions(20);
			const agyRow = rows.find((r) => r.id === `agy:${convId}`);
			expect(agyRow?.status).toBe("idle");
			expect(agyRow?.model).toBe("gemini-3-pro");
			expect(agyRow?.label).toBe("custom manual label");
		} finally {
			await checkStore.close();
		}
	});

	test("formats push messages cleanly and parses IPv4/IPv6 host:port addresses", () => {
		expect(parseHostPort("[::1]:64095")).toEqual({ host: "::1", port: 64095 });
		expect(parseHostPort("127.0.0.1:8080")).toEqual({ host: "127.0.0.1", port: 8080 });
		expect(parseHostPort("bad")).toBeNull();
		expect(deriveLabelFromPrompt("yes")).toBeNull();
		expect(deriveLabelFromPrompt("Refactor checkout webhook handler")).toBe("Refactor checkout webhook handler");

		const id = agySessionIdentity("12345678-aaaa", "/tmp/demo", "auto", "mac");
		expect(id.id).toBe("agy:12345678-aaaa");
		expect(id.name).toBe("demo@mac#1234");
		expect(id.model).toBeNull();

		const pushed = formatPushMessage({
			id: 42,
			ts: "2026-12-05T18:00:00Z",
			from_id: "codex:1",
			from_name: "codex@mac#c3d4",
			to_id: "agy:12345678-aaaa",
			kind: "ask",
			reply_to: null,
			text: "Can you check port 3000?",
			meta: {},
		});
		expect(pushed.title).toBe("peer-bus: codex@mac#c3d4 (ask)");
		expect(pushed.content).toContain("#42 ask from codex@mac#c3d4");
		expect(pushed.content).toContain("reply_to: 42");

		const chPushed = formatPushMessage({
			id: 43,
			ts: "2026-12-05T18:01:00Z",
			from_id: "codex:1",
			from_name: "codex@mac#c3d4",
			to_id: null,
			kind: "note",
			reply_to: null,
			channel: "auth/api",
			text: "Updated auth router",
			meta: {},
		});
		expect(chPushed.content).toContain("[#auth/api]");
	});

	test("setup/uninstall manages agy hooks.json, rule, sidecar.json, and config.json sidecars while preserving user keys", async () => {
		const homeDir = makeTempDir("peer-bus-agy-setup-");
		const pkgRoot = makeTempDir("peer-bus-agy-pkg-");
		const dbPath = join(makeTempDir("peer-bus-agy-db-"), "bus.sqlite");
		mkdirSync(join(pkgRoot, "dist"), { recursive: true });
		mkdirSync(join(pkgRoot, "src"), { recursive: true });
		writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "peer-bus", version: "1.4.1" }));
		writeFileSync(join(pkgRoot, "dist", "mcp.js"), "#!/usr/bin/env node\n");
		writeFileSync(join(pkgRoot, "dist", "bus.js"), "#!/usr/bin/env node\n");

		mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });
		writeFileSync(
			join(homeDir, ".gemini", "config", "hooks.json"),
			JSON.stringify({ "my-custom-hook": { Stop: [{ type: "command", command: "echo hi" }] } }, null, 2),
		);
		writeFileSync(
			join(homeDir, ".gemini", "config", "config.json"),
			JSON.stringify({ plugins: ["foo"], sidecars: { other: { enabled: true } } }, null, 2),
		);

		const env = {
			homeDir,
			packageRoot: pkgRoot,
			execPath: process.execPath,
			isBun: false,
			which: () => null,
		};

		const setup = runSetup({ only: ["agy"] }, env);
		expect(setup.results.find((r) => r.harness === "agy")?.status).toBe("configured");

		const hooks = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "hooks.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(hooks["my-custom-hook"]).toBeDefined();
		expect(hooks["peer-bus"]).toBeDefined();
		expect(readFileSync(join(homeDir, ".gemini", "config", "rules", "peer-bus.md"), "utf8")).toContain(
			"trigger: always_on",
		);
		const sidecar = JSON.parse(
			readFileSync(join(homeDir, ".gemini", "config", "sidecars", "peer-bus", "sidecar.json"), "utf8"),
		) as { args: string[]; restart_policy: string };
		expect(sidecar.args).toContain("agy-sidecar");
		expect(sidecar.restart_policy).toBe("always");

		// config.json enables sidecars["peer-bus"] while preserving plugins and other sidecars
		const cfgAfterSetup = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "config.json"), "utf8")) as {
			plugins: string[];
			sidecars: Record<string, { enabled?: boolean }>;
		};
		expect(cfgAfterSetup.plugins).toEqual(["foo"]);
		expect(cfgAfterSetup.sidecars.other?.enabled).toBe(true);
		expect(cfgAfterSetup.sidecars["peer-bus"]?.enabled).toBe(true);

		// doctor reports sidecar enabled, and warns when disabled in config.json
		const docEnabled = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		expect(docEnabled.harnesses.find((h) => h.harness === "agy")?.detail).toContain("sidecar enabled");

		writeFileSync(
			join(homeDir, ".gemini", "config", "config.json"),
			JSON.stringify({ plugins: ["foo"], sidecars: { other: { enabled: true } } }, null, 2),
		);
		const docDisabled = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		expect(docDisabled.harnesses.find((h) => h.harness === "agy")?.detail).toContain("sidecar disabled in config.json");

		// Re-run setup restores enabled: true; uninstall removes peer-bus sidecar entry cleanly
		runSetup({ only: ["agy"] }, env);
		const uninstalled = runUninstall({ only: ["agy"] }, env);
		expect(uninstalled[0]?.status).toBe("removed");
		const hooksAfter = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "hooks.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(hooksAfter["my-custom-hook"]).toBeDefined();
		expect(hooksAfter["peer-bus"]).toBeUndefined();
		expect(existsSync(join(homeDir, ".gemini", "config", "rules", "peer-bus.md"))).toBe(false);
		expect(existsSync(join(homeDir, ".gemini", "config", "sidecars", "peer-bus", "sidecar.json"))).toBe(false);
		const cfgAfterUninstall = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "config.json"), "utf8")) as {
			plugins: string[];
			sidecars: Record<string, unknown>;
		};
		expect(cfgAfterUninstall.plugins).toEqual(["foo"]);
		expect(cfgAfterUninstall.sidecars.other).toBeDefined();
		expect(cfgAfterUninstall.sidecars["peer-bus"]).toBeUndefined();
	});

	test("shouldPushAgyMessage wakes on DMs, ask/steer broadcasts, and subscribed channels while queuing routine notes", () => {
		const base = {
			id: 1,
			ts: "2026-12-07T00:00:00Z",
			from_id: "peer-1",
			from_name: "peer@h#1",
			to_id: null as string | null,
			kind: "note" as const,
			text: "hi",
			reply_to: null,
			channel: null as string | null,
			thread_id: 1,
			labels: {},
			meta: {},
		};
		const me = "agy:conv-1";
		expect(shouldPushAgyMessage({ ...base, to_id: me }, me, null, false)).toBe(true);
		expect(shouldPushAgyMessage({ ...base, from_id: me, to_id: me }, me, null, true)).toBe(false);
		expect(shouldPushAgyMessage({ ...base, kind: "ask" }, me, null, false)).toBe(true);
		expect(shouldPushAgyMessage({ ...base, kind: "steer" }, me, null, false)).toBe(true);
		expect(shouldPushAgyMessage({ ...base, channel: "auth/api" }, me, ["auth"], false)).toBe(true);
		expect(shouldPushAgyMessage({ ...base, channel: "dev" }, me, ["auth"], false)).toBe(false);
		expect(shouldPushAgyMessage(base, me, null, false)).toBe(false);
		expect(shouldPushAgyMessage(base, me, null, true)).toBe(true);
	});

	test("failed sidecar push re-queues DM without loss, logs error, and Stop hook continues without looping", async () => {
		const dir = makeTempDir("peer-bus-agy-lossless-");
		const stateDir = join(dir, "state");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "my-app");
		const binDir = join(dir, "bin");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });

		// Mock failing agentapi binary
		const failingAgentApi = join(binDir, "agentapi");
		writeFileSync(failingAgentApi, "#!/bin/sh\necho 'connection refused to LS' >&2\nexit 1\n", { mode: 0o755 });
		chmodSync(failingAgentApi, 0o755);

		const storeCfg = { backend: "sqlite", path: dbPath };
		const convId = "11112222-3333-4444-5555-666677778888";

		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: convId, cwd: workDir, modelName: "gemini-4" },
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);

		const store = createStore(storeCfg);
		try {
			await store.migrate();
			const sender = { id: "omp-1", name: "omp@h#1", host: "h", agent: "omp", cwd: workDir };
			await store.heartbeat(sender, { status: "working" });
			const dm = await store.send(sender, `agy:${convId}`, "ask", "Did PR 42 pass CI?");
			// Also send a non-urgent routine broadcast note
			await store.send(sender, "all", "note", "Routine status broadcast");

			// Sidecar tick attempts push via failing agentapi -> must NOT lose the DM!
			const sessions = await store.listSessions(10);
			const agyHost = sessions.find((s) => s.id === `agy:${convId}`)!.host;
			await runAgySidecarTick(store, failingAgentApi, agyHost, stateDir, false);

			// Error must be logged in watch.log
			const watchLog = readFileSync(join(stateDir, "agy", "watch.log"), "utf8");
			expect(watchLog).toContain(`deliver-failed msg=#${dm.id}`);
			expect(watchLog).toContain("connection refused to LS");
		} finally {
			await store.close();
		}

		// Stop hook with continuationActive=true MUST NOT loop
		const noLoop = await handleAgyHookPayload(
			{
				hookEventName: "Stop",
				conversationId: convId,
				cwd: workDir,
				continuationActive: true,
				terminationReason: "NO_TOOL_CALL",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		expect(noLoop).toEqual({});

		// Stop hook with USER_CANCELED MUST NOT force-continue
		const canceled = await handleAgyHookPayload(
			{
				hookEventName: "Stop",
				conversationId: convId,
				cwd: workDir,
				continuationActive: false,
				terminationReason: "USER_CANCELED",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		expect(canceled).toEqual({});

		// Stop hook with normal NO_TOOL_CALL & !continuationActive catches up the failed-push DM as (direct)!
		const cont = (await handleAgyHookPayload(
			{
				hookEventName: "Stop",
				conversationId: convId,
				cwd: workDir,
				continuationActive: false,
				terminationReason: "NO_TOOL_CALL",
			},
			storeCfg,
			{ stateDir, spawnWatcher: false },
		)) as { decision?: string; reason?: string };
		expect(cont.decision).toBe("continue");
		expect(cont.reason).toContain("(direct)");
		expect(cont.reason).toContain("Did PR 42 pass CI?");
		// Routine broadcast note was NOT forced into Stop continuation; stays queued for next PreInvocation!
		expect(cont.reason).not.toContain("Routine status broadcast");

		const nextPre = await handleAgyHookPayload(
			{ hookEventName: "PreInvocation", conversationId: convId, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		const steps = nextPre.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
		expect(steps).toHaveLength(1);
		expect(steps[0]!.systemMessage.systemMessage).toContain("Routine status broadcast");
		expect(steps[0]!.systemMessage.systemMessage).not.toContain("Did PR 42 pass CI?");

		// Hook invoked with `~/.gemini/config` cwd MUST NOT clobber the conversation's real workspace name (`my-app@`)
		const geminiCfgDir = join(process.env.HOME ?? tmpdir(), ".gemini", "config");
		await handleAgyHookPayload(
			{ hookEventName: "Stop", conversationId: convId, cwd: geminiCfgDir, terminationReason: "NO_TOOL_CALL" },
			storeCfg,
			{ stateDir, spawnWatcher: false },
		);
		const bound = resolveActiveAgySession(workDir, stateDir, {});
		expect(bound?.name).toContain("my-app@");
		expect(bound?.name).not.toContain("config@");
	});

	test("e2e: hook-managed MCP avoids ghost registration and agy-watch pushes direct messages via agentapi", async () => {
		const root = dirname(dirname(fileURLToPath(import.meta.url)));
		const busBin = join(root, "dist", "bus.js");
		const mcpBin = join(root, "dist", "mcp.js");
		const dir = makeTempDir("peer-bus-agy-e2e-");
		const stateDir = join(dir, "state");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "proj");
		const binDir = join(dir, "bin");
		const logPath = join(dir, "agentapi.log");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });

		// Mock agentapi binary that records every invocation
		const mockAgentApi = join(binDir, "agentapi");
		writeFileSync(
			mockAgentApi,
			`#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`,
			{ mode: 0o755 },
		);
		chmodSync(mockAgentApi, 0o755);

		// Mock agy binary (used when ANTIGRAVITY_LS_ADDRESS is absent, e.g. from hooks)
		const mockAgy = join(binDir, "agy");
		writeFileSync(
			mockAgy,
			`#!/bin/sh\nprintf 'AGY %s\\n' "$*" >> ${JSON.stringify(logPath)}\n`,
			{ mode: 0o755 },
		);
		chmodSync(mockAgy, 0o755);

		const convId = "e2e01234-5678-9abc-def0-123456789abc";
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			HOME: dir,
			PATH: `${binDir}:${process.env.PATH ?? ""}`,
			PEER_BUS_STATE_DIR: stateDir,
			PEER_BUS_BACKEND: "sqlite",
			PEER_BUS_PATH: dbPath,
			PEER_BUS_POLL_MS: "500",
			ANTIGRAVITY_CONVERSATION_ID: "",
			ANTIGRAVITY_LS_ADDRESS: "",
			ANTIGRAVITY_CSRF_TOKEN: "",
			ANTIGRAVITY_APP_DATA_DIR: "",
			ANTIGRAVITY_AGENTAPI_EXE: "",
		};

		// 1. Run compiled `dist/bus.js hook agy` for SessionStart (quiet so test controls watcher lifecycle explicitly)
		const hookRes = spawnSync(
			process.execPath,
			[busBin, "hook", "agy", "--backend", "sqlite", "--path", dbPath],
			{
				env: { ...childEnv, PEER_BUS_QUIET: "1" },
				input: JSON.stringify({
					hookEventName: "SessionStart",
					conversationId: convId,
					cwd: workDir,
					modelName: "gemini-3-pro",
				}),
				encoding: "utf8",
			},
		);
		expect(hookRes.status).toBe(0);
		expect(hookRes.stdout).toContain("proj@");

		// 2. Spawn compiled `dist/mcp.js --agent agy --hook-managed` and send initialize + peer_send
		const mcp = spawn(
			process.execPath,
			[mcpBin, "--agent", "agy", "--hook-managed", "--cwd", workDir, "--backend", "sqlite", "--path", dbPath],
			{ env: childEnv, stdio: ["pipe", "pipe", "pipe"] },
		);
		const mcpLines: string[] = [];
		let buf = "";
		mcp.stdout.setEncoding("utf8");
		mcp.stdout.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				mcpLines.push(buf.slice(0, idx));
				buf = buf.slice(idx + 1);
				idx = buf.indexOf("\n");
			}
		});
		const waitForLine = async (count: number) => {
			for (let i = 0; i < 60; i++) {
				if (mcpLines.length >= count) return JSON.parse(mcpLines[count - 1]!) as Record<string, unknown>;
				await new Promise((r) => setTimeout(r, 50));
			}
			throw new Error("timed out waiting for MCP response");
		};

		mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
		await waitForLine(1);

		// Confirm ONLY the hook-registered agy session exists (no duplicate random ghost session!)
		const storeCheck = createStore({ backend: "sqlite", path: dbPath });
		try {
			const sessions = await storeCheck.listSessions(20);
			expect(sessions).toHaveLength(1);
			expect(sessions[0]!.id).toBe(`agy:${convId}`);
		} finally {
			await storeCheck.close();
		}

		// Calling peer_send from MCP uses the unified agy:<convId> identity
		mcp.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "peer_send", arguments: { to: "all", text: "hello from unified agy" } },
			})}\n`,
		);
		const sendResp = await waitForLine(2);
		expect(JSON.stringify(sendResp)).toContain("note");
		mcp.kill("SIGTERM");

		// 3. Start `dist/bus.js agy-watch` (CLI fallback transport) and send a direct message -> verify mock agy --resume receives push!
		const watcher = spawn(
			process.execPath,
			[busBin, "agy-watch", "--conversation", convId, "--cwd", workDir, "--backend", "sqlite", "--path", dbPath],
			{ env: childEnv, stdio: "ignore" },
		);
		try {
			await new Promise((r) => setTimeout(r, 250));
			const senderStore = createStore({ backend: "sqlite", path: dbPath });
			try {
				await senderStore.migrate();
				const peer = { id: "codex:mac:99:beef", name: "codex@mac#beef", host: "mac", agent: "codex", cwd: workDir };
				await senderStore.heartbeat(peer, { status: "working" });
				await senderStore.send(peer, `agy:${convId}`, "ask", "Are the auth tests green?");
			} finally {
				await senderStore.close();
			}

			let pushed = "";
			for (let i = 0; i < 40; i++) {
				if (existsSync(logPath)) {
					pushed = readFileSync(logPath, "utf8");
					if (pushed.includes("Are the auth tests green?")) break;
				}
				await new Promise((r) => setTimeout(r, 100));
			}
			expect(pushed).toContain("--resume");
			expect(pushed).toContain(convId);
			expect(pushed).toContain("Are the auth tests green?");
			expect(pushed).toContain("reply_to:");

			// Reacting to a message MUST NOT wake the idle agy session (0 additional agentapi/agy calls)
			const logBeforeReact = readFileSync(logPath, "utf8");
			const reactStore = createStore({ backend: "sqlite", path: dbPath });
			try {
				await reactStore.addReaction(2, { id: "codex:mac:99:beef", name: "codex@mac#beef" }, "ack");
				await reactStore.addReaction(2, { id: "codex:mac:99:beef", name: "codex@mac#beef" }, "eyes");
			} finally {
				await reactStore.close();
			}
			await new Promise((r) => setTimeout(r, 700));
			expect(readFileSync(logPath, "utf8")).toBe(logBeforeReact);
		} finally {
			watcher.kill("SIGTERM");
		}
	}, 15_000);

	test("lock-free spool directories prevent concurrent message loss and clean up steer spool after push", async () => {
		const dir = makeTempDir();
		const dbPath = join(dir, "spool.sqlite");
		const stateDir = join(dir, "state");
		const workDir = join(dir, "repo");
		mkdirSync(workDir, { recursive: true });
		const convId = "spool-conv-1234";

		const store = createStore({ backend: "sqlite", path: dbPath });
		await store.migrate();
		try {
			await handleAgyHookPayload(
				{ conversationId: convId, cwd: workDir, hookEventName: "SessionStart" },
				{ backend: "sqlite", path: dbPath },
				{ stateDir, spawnWatcher: false },
			);

			const sender = { id: "peer:1", name: "codex@mac#1", host: "mac", agent: "codex", cwd: workDir };
			await store.heartbeat(sender, { status: "working" });

			// 1. Failing agentapi steer stays in steer spool and is delivered on PreInvocation first
			const failBin = join(dir, "agentapi-fail");
			writeFileSync(failBin, "#!/bin/sh\necho 'socket down' >&2\nexit 1\n", { mode: 0o755 });
			await store.send(sender, `agy:${convId}`, "steer", "Abort PR merge immediately");
			await store.send(sender, "all", "note", "Routine broadcast");

			await runAgySidecarTick(store, failBin, localHost(), stateDir, false);

			// Legacy pending-<id>.json file must still be drained cleanly alongside new spool dirs
			writeFileSync(
				join(stateDir, "agy", `pending-${convId}.json`),
				JSON.stringify([
					{ id: 999, ts: new Date().toISOString(), kind: "note", from_name: "legacy@h#1", text: "Legacy queued note" },
				]),
			);

			const preInv = await handleAgyHookPayload(
				{ conversationId: convId, cwd: workDir, hookEventName: "PreInvocation" },
				{ backend: "sqlite", path: dbPath },
				{ stateDir, spawnWatcher: false },
			);
			const injected = JSON.stringify(preInv);
			expect(injected).toContain("Abort PR merge immediately");
			expect(injected).toContain("Routine broadcast");
			expect(injected).toContain("Legacy queued note");
			// Steer appears before routine broadcast
			expect(injected.indexOf("Abort PR merge immediately")).toBeLessThan(injected.indexOf("Routine broadcast"));

			// 2. Successful agentapi steer removes itself from steer spool so PreInvocation does NOT double-deliver
			const okBin = join(dir, "agentapi-ok");
			writeFileSync(okBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			await store.send(sender, `agy:${convId}`, "steer", "Delivered via push already");
			await runAgySidecarTick(store, okBin, localHost(), stateDir, false);

			const afterOk = await handleAgyHookPayload(
				{ conversationId: convId, cwd: workDir, hookEventName: "PreInvocation" },
				{ backend: "sqlite", path: dbPath },
				{ stateDir, spawnWatcher: false },
			);
			expect(afterOk).toEqual({});
		} finally {
			await store.close();
		}
	});

	test("byPid ancestor binding prevents same-cwd multi-session hijacking and sidecar CLI fallback + state GC work", async () => {
		const dir = makeTempDir();
		const stateDir = join(dir, "state");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "shared-workspace");
		mkdirSync(workDir, { recursive: true });
		const storeCfg = { backend: "sqlite", path: dbPath };

		// Mock two live enclosing `agy` processes sharing the exact same workspace cwd
		// Use current process PID and parent PID (both guaranteed alive) as synthetic enclosing agy PIDs
		const livePidA = process.pid;
		const livePidB = process.ppid > 1 ? process.ppid : process.pid;
		const hookChildA = 900_001;
		const hookChildB = 900_002;
		const mcpChildA = 900_011;
		const mcpChildB = 900_012;
		const unrelatedChild = 900_099;
		const procTable = new Map([
			[livePidA, { pid: livePidA, ppid: 1, comm: "agy" }],
			[livePidB, { pid: livePidB, ppid: 1, comm: "agy" }],
			[hookChildA, { pid: hookChildA, ppid: livePidA, comm: "bun" }],
			[hookChildB, { pid: hookChildB, ppid: livePidB, comm: "bun" }],
			[mcpChildA, { pid: mcpChildA, ppid: livePidA, comm: "bun" }],
			[mcpChildB, { pid: mcpChildB, ppid: livePidB, comm: "bun" }],
			[unrelatedChild, { pid: unrelatedChild, ppid: 1, comm: "bun" }],
		]);

		expect(findAgyAncestorPid(hookChildA, procTable)).toBe(livePidA);

		const convA = "aaaa1111-0000-4000-8000-000000000001";
		const convB = "bbbb2222-0000-4000-8000-000000000002";

		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: convA, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false, startPid: hookChildA, processTable: procTable },
		);
		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: convB, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false, startPid: hookChildB, processTable: procTable },
		);

		// Session A resolves to convA even though convB ran second in the exact same cwd!
		const resolvedA = resolveActiveAgySession(workDir, stateDir, {}, { startPid: mcpChildA, processTable: procTable });
		expect(resolvedA?.id).toBe(`agy:${convA}`);

		if (livePidA !== livePidB) {
			const resolvedB = resolveActiveAgySession(workDir, stateDir, {}, { startPid: mcpChildB, processTable: procTable });
			expect(resolvedB?.id).toBe(`agy:${convB}`);

			// Unrelated caller in same cwd must NOT hijack either live session
			const ambiguous = resolveActiveAgySession(workDir, stateDir, {}, { startPid: unrelatedChild, processTable: procTable });
			expect(ambiguous).toBeNull();
		}

		// Consolidated sidecar delivers via `agy --resume` CLI fallback when agentApi is null
		const cliLog = join(dir, "agy-cli.log");
		const mockAgyBin = join(dir, "mock-agy");
		writeFileSync(mockAgyBin, `#!/bin/sh\necho "$@" >> "${cliLog}"\nexit 0\n`, { mode: 0o755 });
		const store = createStore(storeCfg);
		try {
			await store.migrate();
			const sender = { id: "codex:1", name: "codex@h#1", host: localHost(), agent: "codex", cwd: workDir };
			await store.heartbeat(sender, { status: "working" });
			await store.send(sender, `agy:${convA}`, "ask", "Wake via consolidated sidecar CLI fallback");

			const activeCount = await runAgySidecarTick(store, null, localHost(), stateDir, false, () => false, {
				agyBin: mockAgyBin,
			});
			expect(activeCount).toBeGreaterThanOrEqual(1);
			expect(existsSync(cliLog)).toBe(true);
			expect(readFileSync(cliLog, "utf8")).toContain("Wake via consolidated sidecar CLI fallback");
		} finally {
			await store.close();
		}

		// State GC prunes old session-*.json, legacy pending-*.json, and dead watch-*.pid while keeping fresh files
		const agyDir = join(stateDir, "agy");
		const staleSession = join(agyDir, "session-stale-old.json");
		const stalePending = join(agyDir, "pending-stale-old.json");
		const deadWatchPid = join(agyDir, "watch-dead-old.pid");
		writeFileSync(staleSession, "{}");
		writeFileSync(stalePending, "[]");
		writeFileSync(deadWatchPid, "999999\n");
		const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
		utimesSync(staleSession, twoDaysAgo, twoDaysAgo);
		utimesSync(stalePending, twoDaysAgo, twoDaysAgo);

		const removed = cleanupStaleAgyState(stateDir);
		expect(removed).toBe(3);
		expect(existsSync(staleSession)).toBe(false);
		expect(existsSync(stalePending)).toBe(false);
		expect(existsSync(deadWatchPid)).toBe(false);
		expect(existsSync(join(agyDir, `session-${convA}.json`))).toBe(true);
	});

	test("discovers live agy CLI daemon JSON and delivers via agentapi with LS address + CSRF token (no competing agy --resume)", async () => {
		const dir = makeTempDir("peer-bus-agy-daemon-");
		const stateDir = join(dir, "state");
		const homeDir = join(dir, "home");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "workspace");
		const daemonDir = join(homeDir, ".gemini", "antigravity-cli", "daemon");
		const presenceDir = join(homeDir, ".gemini", "antigravity-cli", "presence");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(daemonDir, { recursive: true });
		mkdirSync(presenceDir, { recursive: true });

		const livePid = process.pid;
		const convId = "a642dfee-5a5b-4911-82a8-2aaadc72744c";
		writeFileSync(join(presenceDir, `${convId}.lock`), "");
		writeFileSync(
			join(daemonDir, "cli_57364.json"),
			JSON.stringify({
				pid: livePid,
				httpsPort: 0,
				httpPort: 57364,
				lsVersion: "1.6.1",
				csrfToken: "csrf-secret-token-123",
				subclientType: "cli",
			}),
		);

		const daemons = discoverAgyDaemons(homeDir, {});
		expect(daemons.get(livePid)?.address).toBe("127.0.0.1:57364");
		expect(daemons.get(livePid)?.csrfToken).toBe("csrf-secret-token-123");

		const storeCfg = { backend: "sqlite", path: dbPath };
		const hookChild = 910_001;
		const procTable = new Map([
			[livePid, { pid: livePid, ppid: 1, comm: "agy" }],
			[hookChild, { pid: hookChild, ppid: livePid, comm: "bun" }],
		]);

		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: convId, cwd: workDir, modelName: "gemini-4-neon-xhigh" },
			storeCfg,
			{ stateDir, spawnWatcher: false, startPid: hookChild, processTable: procTable, homeDir },
		);

		// Simulate an earlier buggy fallback that corrupted session-*.json agyPid to a dead PID
		const sessPath = join(stateDir, "agy", `session-${convId}.json`);
		const corrupted = JSON.parse(readFileSync(sessPath, "utf8")) as Record<string, unknown>;
		corrupted.agyPid = 999_999;
		writeFileSync(sessPath, JSON.stringify(corrupted, null, 2));

		// Mock agentapi logs env vars + args; mock agy MUST NOT be invoked while live daemon is alive
		const apiLog = join(dir, "agentapi.log");
		const cliLog = join(dir, "agy-cli.log");
		const mockAgentApi = join(dir, "mock-agentapi");
		const mockAgy = join(dir, "mock-agy");
		writeFileSync(
			mockAgentApi,
			`#!/bin/sh\nprintf 'ADDR=%s CSRF=%s ARGS=%s\\n' "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" "$*" >> "${apiLog}"\nexit 0\n`,
			{ mode: 0o755 },
		);
		writeFileSync(mockAgy, `#!/bin/sh\necho "CALLED $*" >> "${cliLog}"\nexit 0\n`, { mode: 0o755 });

		const store = createStore(storeCfg);
		try {
			await store.migrate();
			const sender = { id: "agy:sender-1111", name: "code@Hades#send", host: localHost(), agent: "agy", cwd: workDir };
			await store.heartbeat(sender, { status: "working" });
			// Also register a bogus synthetic fallback ID that must be ignored by the sidecar
			await store.heartbeat(
				{ id: "agy:Hades:1980:5e69", name: "earwig@Hades#5e69", host: localHost(), agent: "agy", cwd: workDir },
				{ status: "idle" },
			);
			await store.send(sender, `agy:${convId}`, "note", "Live daemon delivery test");
			await store.send(sender, "agy:Hades:1980:5e69", "reply", "To synthetic fallback");

			await runAgySidecarTick(store, mockAgentApi, localHost(), stateDir, false, () => false, {
				agyBin: mockAgy,
				homeDir,
				env: {},
			});

			expect(existsSync(apiLog)).toBe(true);
			const logged = readFileSync(apiLog, "utf8");
			expect(logged).toContain("ADDR=127.0.0.1:57364");
			expect(logged).toContain("CSRF=csrf-secret-token-123");
			expect(logged).toContain(convId);
			expect(logged).toContain("Live daemon delivery test");
			expect(logged).not.toContain("Hades:1980:5e69");
			// Headless `agy --resume` must NOT have been spawned
			expect(existsSync(cliLog)).toBe(false);
			// Stale session-*.json agyPid must have self-healed back to livePid
			const healed = JSON.parse(readFileSync(sessPath, "utf8")) as { agyPid?: number };
			expect(healed.agyPid).toBe(livePid);

			// If the live daemon's agentapi transiently fails, do NOT spawn competing `agy --resume` — spool instead!
			const failAgentApi = join(dir, "mock-agentapi-fail");
			writeFileSync(failAgentApi, "#!/bin/sh\necho 'busy' >&2\nexit 1\n", { mode: 0o755 });
			await store.send(sender, `agy:${convId}`, "ask", "Transient failure must spool, not fork agy");
			await runAgySidecarTick(store, failAgentApi, localHost(), stateDir, false, () => false, {
				agyBin: mockAgy,
				homeDir,
				env: {},
			});
			expect(existsSync(cliLog)).toBe(false);
			const preOut = await handleAgyHookPayload(
				{ hookEventName: "PreInvocation", conversationId: convId, cwd: workDir },
				storeCfg,
				{ stateDir, spawnWatcher: false, startPid: hookChild, processTable: procTable, homeDir },
			);
			expect(JSON.stringify(preOut)).toContain("Transient failure must spool, not fork agy");
		} finally {
			await store.close();
		}
	});

	test("subagents do not hijack parent byPid binding, synthetic IDs are rejected, and sidecar fast-path skips idle polls", async () => {
		expect(isValidAgyConversationId("a642dfee-5a5b-4911-82a8-2aaadc72744c")).toBe(true);
		expect(isValidAgyConversationId("Hades:1980:5e69")).toBe(false);
		expect(isValidAgyConversationId("")).toBe(false);

		const dir = makeTempDir("peer-bus-agy-subagent-");
		const stateDir = join(dir, "state");
		const homeDir = join(dir, "home");
		const dbPath = join(dir, "bus.sqlite");
		const workDir = join(dir, "repo");
		const presenceDir = join(homeDir, ".gemini", "antigravity-cli", "presence");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(presenceDir, { recursive: true });

		const livePid = process.pid;
		const parentConv = "45fe6db3-c48e-4310-8520-b59ce1f76634";
		const subagentConv = "bd7b2dd6-5e0a-44d2-afae-2ed32c15431e";
		const peerConv = "02a0f7e5-ace6-4775-8e80-ef9fbd5fd076";
		// Only root conversations create presence/<id>.lock
		writeFileSync(join(presenceDir, `${parentConv}.lock`), "");
		writeFileSync(join(presenceDir, `${peerConv}.lock`), "");

		const hookChild = 920_001;
		const mcpChild = 920_002;
		const procTable = new Map([
			[livePid, { pid: livePid, ppid: 1, comm: "agy" }],
			[hookChild, { pid: hookChild, ppid: livePid, comm: "bun" }],
			[mcpChild, { pid: mcpChild, ppid: livePid, comm: "bun" }],
		]);
		const storeCfg = { backend: "sqlite", path: dbPath };

		// 1. Parent starts first, then subagent runs inside the exact same agy PID
		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: parentConv, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false, startPid: hookChild, processTable: procTable, homeDir },
		);
		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: subagentConv, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false, startPid: hookChild, processTable: procTable, homeDir },
		);

		// MCP child of livePid MUST still resolve to parentConv, NOT subagentConv!
		const resolved = resolveActiveAgySession(workDir, stateDir, {}, { startPid: mcpChild, processTable: procTable, homeDir });
		expect(resolved?.id).toBe(`agy:${parentConv}`);

		// 2. Multi-day idle byPid binding still resolves while livePid is alive
		const activePath = join(stateDir, "agy", "active.json");
		const activeRaw = JSON.parse(readFileSync(activePath, "utf8")) as {
			byPid: Record<string, { updatedAt: number }>;
			byCwd: Record<string, { updatedAt: number }>;
		};
		activeRaw.byPid[String(livePid)]!.updatedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
		writeFileSync(activePath, JSON.stringify(activeRaw, null, 2));
		const multiDay = resolveActiveAgySession(workDir, stateDir, {}, { startPid: mcpChild, processTable: procTable, homeDir });
		expect(multiDay?.id).toBe(`agy:${parentConv}`);

		// 3. Fast-path watermark skips store.poll() on idle ticks and only polls DM recipient on new messages
		await handleAgyHookPayload(
			{ hookEventName: "SessionStart", conversationId: peerConv, cwd: workDir },
			storeCfg,
			{ stateDir, spawnWatcher: false, homeDir },
		);

		const store = createStore(storeCfg);
		try {
			await store.migrate();
			const polledSessions: string[] = [];
			const origPoll = store.poll.bind(store);
			store.poll = (async (reader, sessionId, limit, opts) => {
				polledSessions.push(sessionId);
				return await origPoll(reader, sessionId, limit, opts);
			}) as typeof store.poll;

			const tickState = createAgySidecarTickState();
			const okApi = join(dir, "ok-api");
			writeFileSync(okApi, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			// Tick 1 establishes watermark + initializes live sessions
			await runAgySidecarTick(store, okApi, localHost(), stateDir, false, () => false, {
				tickState,
				homeDir,
				env: {},
				daemons: new Map(),
			});
			expect(polledSessions.length).toBeGreaterThanOrEqual(2);

			// Tick 2 (idle — zero new messages) MUST make 0 store.poll() calls!
			polledSessions.length = 0;
			await runAgySidecarTick(store, okApi, localHost(), stateDir, false, () => false, {
				tickState,
				homeDir,
				env: {},
				daemons: new Map(),
			});
			expect(polledSessions).toEqual([]);

			// Tick 3 (DM specifically to parentConv) MUST poll ONLY parentConv (not peerConv or subagentConv)!
			const sender = { id: "omp:1", name: "omp@h#1", host: localHost(), agent: "omp", cwd: workDir };
			await store.heartbeat(sender, { status: "working" });
			await store.send(sender, `agy:${parentConv}`, "ask", "Only wake parentConv");
			await runAgySidecarTick(store, okApi, localHost(), stateDir, false, () => false, {
				tickState,
				homeDir,
				env: {},
				daemons: new Map(),
			});
			expect(polledSessions).toEqual([`agy:${parentConv}`]);

			// 4. Presence self-heal: a swept/offline live agy terminal re-registers immediately with its true live PID
			await store.setStatus(`agy:${parentConv}`, "offline");
			tickState.lastSessionsRefreshAt = 0;
			await runAgySidecarTick(store, okApi, localHost(), stateDir, false, () => false, {
				tickState,
				homeDir,
				env: {},
				daemons: new Map(),
				presenceByConv: new Map([[parentConv, livePid]]),
			});
			const healedRows = await store.findSessions(`agy:${parentConv}`);
			expect(healedRows).toHaveLength(1);
			expect(healedRows[0]!.pid).toBe(livePid);
			expect(healedRows[0]!.status).toBe("idle");
		} finally {
			await store.close();
		}
	});
});
