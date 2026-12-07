import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	agySessionIdentity,
	deriveLabelFromPrompt,
	formatPushMessage,
	handleAgyHookPayload,
	parseHostPort,
	resolveActiveAgySession,
	updateAgySessionLabel,
} from "../src/agy.ts";
import { runSetup, runUninstall } from "../src/setup.ts";
import { createStore } from "../src/store/index.ts";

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

	test("setup/uninstall manages agy hooks.json, rule, and sidecar while preserving user hooks", () => {
		const homeDir = makeTempDir("peer-bus-agy-setup-");
		const pkgRoot = makeTempDir("peer-bus-agy-pkg-");
		mkdirSync(join(pkgRoot, "dist"), { recursive: true });
		mkdirSync(join(pkgRoot, "src"), { recursive: true });
		writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "peer-bus", version: "1.2.0" }));
		writeFileSync(join(pkgRoot, "dist", "mcp.js"), "#!/usr/bin/env node\n");
		writeFileSync(join(pkgRoot, "dist", "bus.js"), "#!/usr/bin/env node\n");

		mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });
		writeFileSync(
			join(homeDir, ".gemini", "config", "hooks.json"),
			JSON.stringify({ "my-custom-hook": { Stop: [{ type: "command", command: "echo hi" }] } }, null, 2),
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
		) as { args: string[] };
		expect(sidecar.args).toContain("agy-sidecar");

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
			PATH: `${binDir}:${process.env.PATH ?? ""}`,
			PEER_BUS_STATE_DIR: stateDir,
			PEER_BUS_BACKEND: "sqlite",
			PEER_BUS_PATH: dbPath,
			PEER_BUS_POLL_MS: "500",
			ANTIGRAVITY_CONVERSATION_ID: "",
			ANTIGRAVITY_LS_ADDRESS: "",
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
		expect(JSON.stringify(sendResp)).toContain("hello from unified agy" ? "note" : "");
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
});
