import { afterEach, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteBusStore } from "../src/store/sqlite.ts";
import { localHost } from "../src/store/index.ts";
import {
	cleanHarnessText,
	clearTranscriptPreviewCache,
	readLocalSessionTranscript,
	readLocalTranscriptPreviews,
	summarizeToolCall,
} from "../src/transcript.ts";

const require = createRequire(import.meta.url);
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

function createSqliteTestDb(dbPath: string, sql: string): void {
	if ("Bun" in globalThis) {
		const { Database } = require("bun:sqlite") as {
			Database: new (p: string, opts?: { create?: boolean }) => { exec(s: string): void; close(): void };
		};
		const db = new Database(dbPath, { create: true });
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
		return;
	}
	const { DatabaseSync } = require("node:sqlite") as {
		DatabaseSync: new (p: string) => { exec(s: string): void; close(): void };
	};
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}

afterEach(() => {
	clearTranscriptPreviewCache();
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("6-harness local transcript reader (src/transcript.ts)", () => {
	test("cleanHarnessText strips XML scaffolding, thinking blocks, and unwraps peer-bus frames", () => {
		const agyPrompt = [
			"<USER_REQUEST>",
			"Fix the Dockerfile memory spike",
			"</USER_REQUEST>",
			"<ADDITIONAL_METADATA>",
			"The current local time is: 2026-12-20T11:00:00Z.",
			"</ADDITIONAL_METADATA>",
		].join("\n");
		expect(cleanHarnessText(agyPrompt, "user")).toBe("Fix the Dockerfile memory spike");

		const withThinking = "<thinking>SECRET_CHAIN_OF_THOUGHT</thinking>\nHere is the fix.\n<system-reminder>ignore me</system-reminder>";
		const cleaned = cleanHarnessText(withThinking, "assistant");
		expect(cleaned).toBe("Here is the fix.");
		expect(cleaned).not.toContain("SECRET_CHAIN_OF_THOUGHT");

		const withPeerBus = '<peer-bus-message from="codex" id="42">Please re-run tests</peer-bus-message>';
		expect(cleanHarnessText(withPeerBus, "user")).toBe("[peer-bus] Please re-run tests");

		expect(cleanHarnessText("<environment_context><cwd>/tmp</cwd></environment_context>", "user")).toBe("");
	});

	test("summarizeToolCall formats readable action pills across harness tool names", () => {
		expect(summarizeToolCall("read_file", { Path: "/Users/dan/code/app/Dockerfile" })).toMatchObject({
			label: "Read Dockerfile",
			detail: "/Users/dan/code/app/Dockerfile",
		});
		expect(summarizeToolCall("edit_file", { Path: "/Users/dan/code/peer-bus/src/ui.ts" }, "ok")).toMatchObject({
			label: "Edited ui.ts",
			status: "ok",
		});
		expect(summarizeToolCall("bash", { command: "cd /Users/dan/code/app && bun test --watch" }, "error")).toMatchObject({
			label: "Ran bun test --watch",
			status: "error",
		});
		expect(summarizeToolCall("peer_tasks", { action: "claim", title: "Deploy v1.8" })).toMatchObject({
			label: "peer-bus tasks (claim)",
			detail: "Deploy v1.8",
		});
	});

	test("reads Codex rollout JSONL, pairs tool call outputs, skips developer scaffold, and supports asc/desc + has_more", () => {
		const home = makeTempDir("peer-bus-tr-codex-");
		const sid = "01a2913a-d6a6-77e2-b6be-a90bc4252474";
		const dayDir = join(home, ".codex", "sessions", "2026", "12", "20");
		mkdirSync(dayDir, { recursive: true });
		writeFileSync(
			join(dayDir, `rollout-2026-12-20T02-14-42-${sid}.jsonl`),
			[
				JSON.stringify({
					timestamp: "2026-12-20T02:14:50.000Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "<environment_context>\n<cwd>/tmp/app</cwd>\n</environment_context>" }],
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:51.000Z",
					type: "event_msg",
					payload: { type: "user_message", message: "Shrink the Docker image under 4 GB" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:52.000Z",
					type: "response_item",
					payload: {
						type: "function_call",
						call_id: "call_0",
						name: "edit_file",
						arguments: JSON.stringify({ Path: "Dockerfile" }),
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:52.500Z",
					type: "response_item",
					payload: { type: "function_call_output", call_id: "call_0", output: "ok" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:53.000Z",
					type: "response_item",
					payload: {
						type: "function_call",
						call_id: "call_1",
						name: "exec",
						arguments: JSON.stringify({ command: "docker build --no-cache ." }),
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:54.000Z",
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "call_1",
						output: "Exit code: 0\nSuccessfully built 2.9 GB image",
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:14:55.000Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "Dropped build-essential. Peak RSS is now 2.9 GB." },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:15:00.000Z",
					type: "event_msg",
					payload: { type: "user_message", message: "Run the test suite now" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:15:05.000Z",
					type: "response_item",
					payload: {
						type: "custom_tool_call",
						call_id: "call_2",
						name: "bash",
						input: "bun test",
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:15:06.000Z",
					type: "response_item",
					payload: {
						type: "custom_tool_call_output",
						call_id: "call_2",
						output: "Exit code: 1\nFAIL test/auth.test.ts",
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T02:15:07.000Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "Auth test failed on missing token." },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const asc = readLocalSessionTranscript(
			{ id: `codex:${sid}`, host: "Hades", agent: "codex" },
			{ localHost: "Hades", homeDir: home, order: "asc", limit: 10 },
		);
		expect(asc.available).toBe(true);
		expect(asc.harness).toBe("codex");
		expect(asc.order).toBe("asc");
		expect(asc.has_more).toBe(false);
		expect(asc.turns).toHaveLength(4);
		expect(asc.turns[0]!.role).toBe("user");
		expect(asc.turns[0]!.text).toBe("Shrink the Docker image under 4 GB");
		expect(asc.turns[1]!.role).toBe("assistant");
		expect(asc.turns[1]!.text).toContain("Peak RSS is now 2.9 GB");
		expect(asc.turns[1]!.tool_calls).toHaveLength(2);
		expect(asc.turns[1]!.tool_calls?.[0]).toMatchObject({ label: "Edited Dockerfile", status: "ok" });
		expect(asc.turns[1]!.tool_calls?.[1]).toMatchObject({ label: "Ran docker build --no-cache .", status: "ok" });
		expect(asc.turns[3]!.is_error).toBe(true);
		expect(asc.turns[3]!.tool_calls?.[0]).toMatchObject({ label: "Ran bun test", status: "error" });

		// Pagination + default desc order
		const paged = readLocalSessionTranscript(
			{ id: `codex:${sid}`, host: "Hades", agent: "codex" },
			{ localHost: "Hades", homeDir: home, limit: 2 },
		);
		expect(paged.order).toBe("desc");
		expect(paged.has_more).toBe(true);
		expect(paged.turns).toHaveLength(2);
		expect(paged.turns[0]!.text).toContain("Auth test failed");
	});

	test("reads OpenCode file storage (message/ + part/) skipping reasoning and preserving tool status", () => {
		const home = makeTempDir("peer-bus-tr-opencode-");
		const sesId = "ses_abc123456789";
		const msgDir = join(home, ".local", "share", "opencode", "storage", "message", sesId);
		const partRoot = join(home, ".local", "share", "opencode", "storage", "part");
		mkdirSync(msgDir, { recursive: true });
		mkdirSync(join(partRoot, "msg_01"), { recursive: true });
		mkdirSync(join(partRoot, "msg_02"), { recursive: true });

		writeFileSync(
			join(msgDir, "msg_01.json"),
			JSON.stringify({ id: "msg_01", sessionID: sesId, role: "user", time: { created: 1797735070000 } }),
		);
		writeFileSync(
			join(partRoot, "msg_01", "prt_01.json"),
			JSON.stringify({ type: "text", text: "Run peer-bus offload for bun test" }),
		);

		writeFileSync(
			join(msgDir, "msg_02.json"),
			JSON.stringify({ id: "msg_02", sessionID: sesId, role: "assistant", time: { created: 1797735080000 } }),
		);
		writeFileSync(
			join(partRoot, "msg_02", "prt_01.json"),
			JSON.stringify({ type: "reasoning", text: "PRIVATE_OPENCODE_REASONING" }),
		);
		writeFileSync(
			join(partRoot, "msg_02", "prt_02.json"),
			JSON.stringify({
				type: "tool",
				tool: "bash",
				state: { status: "completed", input: { command: "peer-bus offload -- bun test" } },
			}),
		);
		writeFileSync(
			join(partRoot, "msg_02", "prt_03.json"),
			JSON.stringify({ type: "text", text: "Tests passed via bun offload (2/2)." }),
		);

		const res = readLocalSessionTranscript(
			{ id: `opencode:${sesId}`, host: "Hades", agent: "opencode" },
			{ localHost: "Hades", homeDir: home, order: "asc" },
		);
		expect(res.available).toBe(true);
		expect(res.harness).toBe("opencode");
		expect(res.turns).toHaveLength(2);
		expect(res.turns[0]!.text).toBe("Run peer-bus offload for bun test");
		expect(res.turns[1]!.text).toBe("Tests passed via bun offload (2/2).");
		expect(res.turns[1]!.tool_calls?.[0]).toMatchObject({ label: "Ran peer-bus offload -- bun test", status: "ok" });
		expect(JSON.stringify(res)).not.toContain("PRIVATE_OPENCODE_REASONING");
	});

	test("reads T3 Code statev2.sqlite read-only via T3CODE_HOME override", () => {
		const home = makeTempDir("peer-bus-tr-t3-");
		const t3Home = join(home, "custom-t3");
		mkdirSync(join(t3Home, "userdata"), { recursive: true });
		const dbPath = join(t3Home, "userdata", "statev2.sqlite");
		createSqliteTestDb(
			dbPath,
			`
			CREATE TABLE projection_thread_messages (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				role TEXT NOT NULL,
				text TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			INSERT INTO projection_thread_messages VALUES
				('m1', 'thr_9901', 'user', 'Check the mobile supervisor layout', '2026-12-20T10:00:00Z'),
				('m2', 'thr_9901', 'assistant', 'Updated mobile cards with clean tool pills.', '2026-12-20T10:00:12Z');
			`,
		);

		const res = readLocalSessionTranscript(
			{ id: "t3-code:thr_9901", host: "Hades", agent: "t3-code" },
			{ localHost: "Hades", homeDir: home, t3CodeHome: t3Home, order: "asc" },
		);
		expect(res.available).toBe(true);
		expect(res.harness).toBe("t3-code");
		expect(res.turns).toHaveLength(2);
		expect(res.turns[0]!.text).toBe("Check the mobile supervisor layout");
		expect(res.turns[1]!.text).toBe("Updated mobile cards with clean tool pills.");
	});

	test("readLocalTranscriptPreviews returns cached active previews and skips remote, node, and stale sessions", () => {
		const home = makeTempDir("peer-bus-tr-prev-");
		const ompDir = join(home, ".omp", "agent", "sessions", "-Users-dan-code-earwig");
		mkdirSync(ompDir, { recursive: true });
		const logPath = join(ompDir, "2026-12-20_omp-err-1gp4.jsonl");
		writeFileSync(
			logPath,
			[
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-20T10:00:00Z",
					message: { role: "user", content: "Connect to spark1 inference server" },
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-20T10:00:05Z",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "curl spark1:8888/health" } },
						],
					},
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-20T10:00:06Z",
					message: { role: "toolResult", toolCallId: "tc1", isError: true, content: "RAW_SECRET_STDOUT" },
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-20T10:00:07Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "✘ Retry failed after 10 attempts: Couldn't connect to spark1:8888" }],
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const previews = readLocalTranscriptPreviews(
			[
				{ id: "omp-err-1gp4", host: "Hades", agent: "omp", status: "working", age_seconds: 8 },
				{ id: "remote-1234", host: "spark3", agent: "omp", status: "working", age_seconds: 5 },
				{ id: "node:Hades:999:aa", host: "Hades", agent: "node", status: "idle", age_seconds: 3 },
				{ id: "stale-9999", host: "Hades", agent: "omp", status: "idle", age_seconds: 900 },
			],
			{ localHost: "Hades", homeDir: home },
		);

		expect(Object.keys(previews)).toEqual(["omp-err-1gp4"]);
		expect(previews["omp-err-1gp4"]).toMatchObject({
			harness: "omp",
			last_role: "assistant",
			is_error: true,
		});
		expect(previews["omp-err-1gp4"]!.last_text).toContain("Couldn't connect to spark1:8888");
		expect(previews["omp-err-1gp4"]!.tools[0]).toMatchObject({ label: "Ran curl spark1:8888/health", status: "error" });
		expect(JSON.stringify(previews)).not.toContain("RAW_SECRET_STDOUT");

		// Second call hits mtime/size cache cleanly
		const cached = readLocalTranscriptPreviews(
			[{ id: "omp-err-1gp4", host: "Hades", agent: "omp", status: "working", age_seconds: 9 }],
			{ localHost: "Hades", homeDir: home },
		);
		expect(cached["omp-err-1gp4"]?.last_text).toBe(previews["omp-err-1gp4"]?.last_text);
	});

	test("blocks path traversal and remote hosts cleanly", () => {
		expect(
			readLocalSessionTranscript({ id: "../etc/passwd", host: "Hades", agent: "codex" }, { localHost: "Hades" }),
		).toMatchObject({ available: false, reason: "invalid_id" });
		expect(
			readLocalSessionTranscript({ id: "codex:12345678", host: "spark3", agent: "codex" }, { localHost: "Hades" }),
		).toMatchObject({ available: false, reason: "remote_host" });
	});

	test("security & edge-case hardening: symlink escape, OpenCode raw.id traversal & byte cap, T3 thinking non-leak, unclosed <think>, Codex exec_command + tail exit_code + retry recovery", () => {
		const home = makeTempDir("peer-bus-tr-sec-");
		const secretFile = join(home, "outside-secret.jsonl");
		writeFileSync(
			secretFile,
			JSON.stringify({ type: "message", timestamp: "2026-12-20T10:00:00Z", message: { role: "assistant", content: "OUTSIDE_SECRET" } }) + "\n",
		);

		// 1. Symlink inside ~/.omp/agent/sessions pointing outside root MUST be ignored
		const ompDir = join(home, ".omp", "agent", "sessions", "proj");
		mkdirSync(ompDir, { recursive: true });
		symlinkSync(secretFile, join(ompDir, "2026-12-20_sym-sess-1.jsonl"));
		expect(
			readLocalSessionTranscript({ id: "sym-sess-1", host: "Hades", agent: "omp" }, { localHost: "Hades", homeDir: home }),
		).toMatchObject({ available: false, reason: "not_found" });

		// 2. OpenCode raw.id path traversal + oversized part cap
		const sesId = "ses_sec_0001";
		const msgDir = join(home, ".local", "share", "opencode", "storage", "message", sesId);
		const partRoot = join(home, ".local", "share", "opencode", "storage", "part");
		const escapeDir = join(home, "escaped-parts");
		mkdirSync(msgDir, { recursive: true });
		mkdirSync(join(partRoot, "msg_ok"), { recursive: true });
		mkdirSync(escapeDir, { recursive: true });
		writeFileSync(join(escapeDir, "p1.json"), JSON.stringify({ type: "text", text: "ESCAPED_PART_SECRET" }));
		writeFileSync(
			join(msgDir, "msg_evil.json"),
			JSON.stringify({ id: "../../../../../../escaped-parts", role: "assistant", time: { created: 1797735070000 } }),
		);
		writeFileSync(
			join(msgDir, "msg_ok.json"),
			JSON.stringify({ id: "msg_ok", role: "assistant", time: { created: 1797735080000 } }),
		);
		writeFileSync(join(partRoot, "msg_ok", "p1.json"), JSON.stringify({ type: "text", text: "Safe OpenCode reply" }));
		writeFileSync(
			join(partRoot, "msg_ok", "p2.json"),
			JSON.stringify({ type: "text", text: "X".repeat(300 * 1024) }),
		);
		const ocRes = readLocalSessionTranscript(
			{ id: `opencode:${sesId}`, host: "Hades", agent: "opencode" },
			{ localHost: "Hades", homeDir: home, order: "asc" },
		);
		expect(ocRes.available).toBe(true);
		expect(ocRes.turns).toHaveLength(1);
		expect(ocRes.turns[0]!.text).toBe("Safe OpenCode reply");
		expect(JSON.stringify(ocRes)).not.toContain("ESCAPED_PART_SECRET");

		// 3. T3 Code thinking-only JSON content array MUST NOT leak raw JSON
		const t3Home = join(home, "t3");
		mkdirSync(join(t3Home, "userdata"), { recursive: true });
		createSqliteTestDb(
			join(t3Home, "userdata", "statev2.sqlite"),
			`
			CREATE TABLE projection_thread_messages (id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT);
			INSERT INTO projection_thread_messages VALUES
				('m1', 'thr_sec', 'assistant', '[{"type":"thinking","thinking":"PRIVATE_T3_THOUGHT"}]', '2026-12-20T10:00:00Z'),
				('m2', 'thr_sec', 'assistant', '[{"type":"text","text":"Visible T3 reply"}]', '2026-12-20T10:00:05Z');
			`,
		);
		const t3Res = readLocalSessionTranscript(
			{ id: "t3-code:thr_sec", host: "Hades", agent: "t3-code" },
			{ localHost: "Hades", homeDir: home, t3CodeHome: t3Home, order: "asc" },
		);
		expect(t3Res.available).toBe(true);
		expect(t3Res.turns).toHaveLength(1);
		expect(t3Res.turns[0]!.text).toBe("Visible T3 reply");
		expect(JSON.stringify(t3Res)).not.toContain("PRIVATE_T3_THOUGHT");

		// 4. cleanHarnessText strips <think>, <reasoning>, attributed tags, and unclosed <think>
		expect(cleanHarnessText('<think mode="deep">HIDDEN</think>Clean answer<reasoning>HIDDEN2</reasoning>', "assistant")).toBe(
			"Clean answer",
		);
		expect(cleanHarnessText("Partial answer\n<think>TRUNCATED_PRIVATE_THOUGHT", "assistant")).toBe("Partial answer");

		// 5. Codex exec_command + tail exit_code + non-error after retry succeeds
		const codexSid = "01a2913a-9999-8888-7777-666655554444";
		const dayDir = join(home, ".codex", "sessions", "2026", "12", "20");
		mkdirSync(dayDir, { recursive: true });
		writeFileSync(
			join(dayDir, `rollout-2026-12-20T11-00-00-${codexSid}.jsonl`),
			[
				JSON.stringify({
					timestamp: "2026-12-20T11:00:00Z",
					type: "response_item",
					payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T11:00:01Z",
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "c1",
						output: JSON.stringify({ output: "A".repeat(700), metadata: { exit_code: 1 } }),
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T11:00:02Z",
					type: "response_item",
					payload: { type: "function_call", call_id: "c2", name: "shell_command", arguments: JSON.stringify({ command: "bun test" }) },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T11:00:03Z",
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "c2",
						output: JSON.stringify({ output: "all green", metadata: { exit_code: 0 } }),
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T11:00:04Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "Fixed the flaky test; all tests pass now." },
				}),
			].join("\n") + "\n",
		);
		const cxRes = readLocalSessionTranscript(
			{ id: `codex:${codexSid}`, host: "Hades", agent: "codex" },
			{ localHost: "Hades", homeDir: home, order: "asc" },
		);
		expect(cxRes.available).toBe(true);
		expect(cxRes.turns).toHaveLength(1);
		expect(cxRes.turns[0]!.tool_calls?.[0]).toMatchObject({ label: "Ran bun test", status: "error" });
		expect(cxRes.turns[0]!.tool_calls?.[1]).toMatchObject({ label: "Ran bun test", status: "ok" });
		expect(cxRes.turns[0]!.is_error).toBeUndefined();
	});

	test("resolves standard MCP session IDs for OpenCode and T3 Code via cwd, detects OpenCode in-place part edits, and preserves ordinary JSON messages in T3 Code", async () => {
		const root = makeTempDir("peer-bus-tr-mcp-");
		const home = join(root, "home");
		const projectDir = join(root, "my-app");
		const t3Home = join(home, ".t3");
		mkdirSync(projectDir, { recursive: true });

		// 1. Seed OpenCode session metadata + messages + parts for `projectDir`
		const sesId = "ses_mcp_live_001";
		const sessDir = join(home, ".local", "share", "opencode", "storage", "session", "projhash1");
		const msgDir = join(home, ".local", "share", "opencode", "storage", "message", sesId);
		const partDir = join(home, ".local", "share", "opencode", "storage", "part", "msg_02");
		mkdirSync(sessDir, { recursive: true });
		mkdirSync(msgDir, { recursive: true });
		mkdirSync(partDir, { recursive: true });
		const nowMs = Date.now();
		writeFileSync(
			join(sessDir, `${sesId}.json`),
			JSON.stringify({ id: sesId, directory: projectDir, time: { created: nowMs - 5000, updated: nowMs } }),
		);
		writeFileSync(
			join(msgDir, "msg_02.json"),
			JSON.stringify({ id: "msg_02", sessionID: sesId, role: "assistant", time: { created: nowMs - 1000 } }),
		);
		const toolPartPath = join(partDir, "prt_01.json");
		const textPartPath = join(partDir, "prt_02.json");
		writeFileSync(
			toolPartPath,
			JSON.stringify({ type: "tool", tool: "bash", state: { status: "running", input: { command: "bun test" } } }),
		);
		writeFileSync(textPartPath, JSON.stringify({ type: "text", text: "Running suite now..." }));

		// 2. Seed T3 Code statev2.sqlite with projection_projects + projection_threads + ordinary JSON messages
		mkdirSync(join(t3Home, "userdata"), { recursive: true });
		createSqliteTestDb(
			join(t3Home, "userdata", "statev2.sqlite"),
			`
			CREATE TABLE projection_projects (id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL);
			CREATE TABLE projection_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL);
			CREATE TABLE projection_thread_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
			INSERT INTO projection_projects VALUES ('proj_1', '${projectDir.replace(/'/g, "''")}');
			INSERT INTO projection_threads VALUES ('thr_mcp_01', 'proj_1', '${new Date(nowMs).toISOString()}');
			INSERT INTO projection_thread_messages VALUES
				('m1', 'thr_mcp_01', 'user', '{"ok":true}', '2026-12-20T12:00:00Z'),
				('m2', 'thr_mcp_01', 'assistant', '[{"type":"thinking","thinking":"PRIVATE_T3_SECRET"}]', '2026-12-20T12:00:01Z'),
				('m3', 'thr_mcp_01', 'assistant', '[1,2,3]', '2026-12-20T12:00:02Z');
			`,
		);

		// 3. Register BOTH harnesses through the real MCP server (`--agent opencode` and `--agent t3-code`)
		//    using `dist/mcp.js` when built or `bin/mcp.ts` via Bun on clean unbuilt checkouts!
		const dbPath = join(root, "bus.sqlite");
		const distMcpBin = fileURLToPath(new URL("../dist/mcp.js", import.meta.url));
		const srcMcpBin = fileURLToPath(new URL("../bin/mcp.ts", import.meta.url));
		const useBuilt = existsSync(distMcpBin);
		const mcpRuntime = useBuilt ? process.execPath : "bun";
		const mcpEntry = useBuilt ? distMcpBin : srcMcpBin;
		const startMcpSession = async (agentName: string) => {
			const child = spawn(
				mcpRuntime,
				[mcpEntry, "--agent", agentName, "--backend", "sqlite", "--path", dbPath],
				{ cwd: projectDir, stdio: ["pipe", "pipe", "pipe"] },
			);
			await new Promise<void>((resolveDone, rejectDone) => {
				let out = "";
				let settled = false;
				const timer = setTimeout(() => {
					if (!settled) {
						settled = true;
						child.kill("SIGTERM");
						rejectDone(new Error(`MCP ${agentName} timed out; stdout=${out}`));
					}
				}, 8000);
				child.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString("utf8");
					if (out.includes('"id":2') && !settled) {
						settled = true;
						clearTimeout(timer);
						resolveDone();
					}
				});
				child.on("error", (err) => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						rejectDone(err);
					}
				});
				child.stdin.write(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: agentName, version: "1.0" } },
					}) +
						"\n" +
						JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "peer_sessions", arguments: {} } }) +
						"\n",
				);
			});
			return child;
		};

		const ocProc = await startMcpSession("opencode");
		const t3Proc = await startMcpSession("t3-code");

		const store = new SqliteBusStore(dbPath);
		try {
			const sessions = await store.listSessions(20);
			const ocSession = sessions.find((s) => s.agent === "opencode");
			const t3Session = sessions.find((s) => s.agent === "t3-code");
			expect(ocSession).toBeDefined();
			expect(t3Session).toBeDefined();
			// Confirm MCP registered standard colon-delimited IDs (NOT native IDs)
			expect(ocSession!.id).toMatch(/^opencode:[^:]+:\d+:/);
			expect(t3Session!.id).toMatch(/^t3-code:[^:]+:\d+:/);

			// OpenCode MCP session resolves native `ses_mcp_live_001` chat log cleanly!
			const ocTr = readLocalSessionTranscript(ocSession!, { localHost: localHost(), homeDir: home, order: "asc" });
			expect(ocTr.available).toBe(true);
			expect(ocTr.harness).toBe("opencode");
			expect(ocTr.turns[0]!.text).toBe("Running suite now...");
			expect(ocTr.turns[0]!.tool_calls?.[0]).toMatchObject({ label: "Ran bun test", status: "running" });

			// OpenCode preview cache detects in-place rewrite of existing part files (without adding/removing files!)
			const prev1 = readLocalTranscriptPreviews([ocSession!], { localHost: localHost(), homeDir: home });
			expect(prev1[ocSession!.id]?.last_text).toBe("Running suite now...");
			expect(prev1[ocSession!.id]?.tools[0]?.status).toBe("running");

			writeFileSync(
				toolPartPath,
				JSON.stringify({ type: "tool", tool: "bash", state: { status: "completed", input: { command: "bun test" } } }),
			);
			writeFileSync(textPartPath, JSON.stringify({ type: "text", text: "All 42 tests passed cleanly!" }));
			const future = new Date(Date.now() + 2000);
			utimesSync(toolPartPath, future, future);
			utimesSync(textPartPath, future, future);

			const prev2 = readLocalTranscriptPreviews([ocSession!], { localHost: localHost(), homeDir: home });
			expect(prev2[ocSession!.id]?.last_text).toBe("All 42 tests passed cleanly!");
			expect(prev2[ocSession!.id]?.tools[0]?.status).toBe("ok");

			// T3 Code MCP session resolves native `thr_mcp_01`, preserves ordinary JSON `{"ok":true}` & `[1,2,3]`, and drops thinking!
			const t3Tr = readLocalSessionTranscript(t3Session!, {
				localHost: localHost(),
				homeDir: home,
				t3CodeHome: t3Home,
				order: "asc",
			});
			expect(t3Tr.available).toBe(true);
			expect(t3Tr.harness).toBe("t3-code");
			expect(t3Tr.turns.map((t) => t.text)).toEqual(['{"ok":true}', "[1,2,3]"]);
			expect(JSON.stringify(t3Tr)).not.toContain("PRIVATE_T3_SECRET");

			// Cross-harness isolation: a Codex session in the SAME `projectDir` with no local rollout
			// MUST NOT receive OpenCode's or T3 Code's chat log via cwd fallback!
			const missingCodex = {
				id: "codex:01a2913a-0000-0000-0000-000000000000",
				host: localHost(),
				agent: "codex",
				cwd: projectDir,
			};
			expect(
				readLocalSessionTranscript(missingCodex, { localHost: localHost(), homeDir: home, t3CodeHome: t3Home }),
			).toMatchObject({ available: false, reason: "not_found" });
			expect(
				readLocalTranscriptPreviews([missingCodex], { localHost: localHost(), homeDir: home, t3CodeHome: t3Home }),
			).toEqual({});
		} finally {
			ocProc.kill("SIGTERM");
			t3Proc.kill("SIGTERM");
			await store.close();
		}
	});
});
