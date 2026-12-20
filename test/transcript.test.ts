import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
