/**
 * Bounded, read-only local transcript reader for `peer-bus ui`.
 *
 * Reads ONLY bounded tails of local harness session logs on the same host
 * (`omp`, `agy`, `claude`, `codex`, `opencode`, `t3-code`), returning clean
 * `user` and `assistant` turns with concise tool-call summaries — without
 * touching the peer-bus database, leaking private thinking, or adding any
 * agent-side token/wire overhead.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type TranscriptHarness = "omp" | "agy" | "claude" | "codex" | "opencode" | "t3-code";
export type TranscriptRole = "user" | "assistant";
export type TranscriptToolStatus = "ok" | "error" | "running";
export type TranscriptOrder = "asc" | "desc";

export interface TranscriptToolCall {
	name: string;
	label: string;
	detail?: string;
	status?: TranscriptToolStatus;
}

export interface TranscriptTurn {
	role: TranscriptRole;
	ts: string | null;
	text: string;
	tools?: string[];
	tool_calls?: TranscriptToolCall[];
	is_error?: boolean;
}

export interface TranscriptResult {
	available: boolean;
	harness: TranscriptHarness | null;
	reason?: "remote_host" | "invalid_id" | "not_found" | "disabled";
	order?: TranscriptOrder;
	has_more?: boolean;
	turns: TranscriptTurn[];
}

export interface TranscriptPreview {
	harness: TranscriptHarness;
	last_role: TranscriptRole;
	last_text: string;
	last_ts: string | null;
	tools: TranscriptToolCall[];
	is_error: boolean;
	turn_count_hint: number;
}

export interface ReadTranscriptOptions {
	localHost: string;
	limit?: number;
	order?: TranscriptOrder;
	homeDir?: string;
	t3CodeHome?: string;
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9:._-]{4,128}$/;
const SAFE_COMPONENT_RE = /^[a-zA-Z0-9._-]{4,128}$/;
const MAX_TAIL_BYTES = 768 * 1024;
const PREVIEW_TAIL_BYTES = 128 * 1024;
const MAX_TURN_CHARS = 2400;
const MAX_PREVIEW_CHARS = 220;
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 120;
const MAX_TOOL_CALLS_PER_TURN = 12;
const MAX_PREVIEW_SESSIONS = 10;
const MAX_PREVIEW_AGE_SECONDS = 600;
const MAX_CACHE_ENTRIES = 64;

const ERROR_TEXT_RE =
	/(?:^|\n)\s*(?:✘|✗|✖|error:|fatal:|unhandled|retry failed|couldn't connect|connection refused|econnrefused|etimedout|enotfound|rate limit|429\b|502\b|503\b|command failed)/i;

const CODEX_SCAFFOLD_RE =
	/^\s*(?:<permissions instructions>|<environment_context>|<INSTRUCTIONS>|<turn_aborted>|#\s*AGENTS\.md\b)/i;

interface SqliteRoStatement {
	all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteRoDb {
	prepare(sql: string): SqliteRoStatement;
	close(): void;
}

const require = createRequire(import.meta.url);

function openSqliteReadOnly(filePath: string): SqliteRoDb | null {
	if (!existsSync(filePath)) return null;
	try {
		if ("Bun" in globalThis) {
			const { Database } = require("bun:sqlite") as {
				Database: new (path: string, opts?: { readonly?: boolean; create?: boolean }) => SqliteRoDb;
			};
			return new Database(filePath, { readonly: true, create: false });
		}
		const { DatabaseSync } = require("node:sqlite") as {
			DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => SqliteRoDb;
		};
		return new DatabaseSync(filePath, { readOnly: true });
	} catch {
		return null;
	}
}

function readTailLines(filePath: string, maxBytes = MAX_TAIL_BYTES): { lines: string[]; truncated: boolean } {
	let fd: number | null = null;
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0) return { lines: [], truncated: false };
		const start = Math.max(0, st.size - maxBytes);
		const len = st.size - start;
		const buf = Buffer.allocUnsafe(len);
		fd = openSync(filePath, "r");
		const bytesRead = readSync(fd, buf, 0, len, start);
		const chunk = buf.subarray(0, bytesRead).toString("utf8");
		const lines = chunk.split("\n");
		if (start > 0 && lines.length > 0) lines.shift();
		return { lines, truncated: start > 0 };
	} catch {
		return { lines: [], truncated: false };
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

function clipText(raw: string, maxChars = MAX_TURN_CHARS): string {
	const cleaned = raw.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1)}…`;
}

function shortPathLabel(raw: string): string {
	const normalized = raw.replace(/\\/g, "/").trim();
	if (!normalized) return "";
	const base = basename(normalized);
	if (base && base !== "." && base !== "/") return base;
	return normalized.length > 40 ? `…${normalized.slice(-39)}` : normalized;
}

function compactCommandLabel(cmd: string): string {
	const oneLine = cmd
		.replace(/\s+/g, " ")
		.replace(/^(?:cd\s+[^\s;&|]+\s*&&\s*)+/i, "")
		.trim();
	if (!oneLine) return "";
	const firstSeg = oneLine.split(/\s*(?:&&|\|\||;|\|)\s*/)[0]?.trim() || oneLine;
	return firstSeg.length > 44 ? `${firstSeg.slice(0, 43)}…` : firstSeg;
}

function parseArgsObject(raw: unknown): Record<string, unknown> | null {
	if (!raw) return null;
	if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.startsWith("{")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					return parsed as Record<string, unknown>;
				}
			} catch {
				return null;
			}
		}
	}
	return null;
}

function pickStringArg(args: Record<string, unknown> | null, keys: string[]): string {
	if (!args) return "";
	for (const k of keys) {
		const val = args[k];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return "";
}

/**
 * Turn a raw harness tool call into a compact, human-readable action pill.
 */
export function summarizeToolCall(name: string, rawArgs?: unknown, status?: TranscriptToolStatus): TranscriptToolCall {
	const cleanName = String(name || "tool").trim();
	const lower = cleanName.toLowerCase().replace(/^mcp__[^_]+__/, "");
	const args = parseArgsObject(rawArgs);
	const rawStr = typeof rawArgs === "string" && !args ? rawArgs.trim() : "";

	const pathArg = pickStringArg(args, ["Path", "path", "file_path", "filePath", "TargetFile", "target_file", "filename"]);
	const cmdArg = pickStringArg(args, ["CommandLine", "command", "cmd", "script", "input"]) || rawStr;
	const queryArg = pickStringArg(args, ["query", "Query", "pattern", "Pattern", "regex", "url", "Url"]);
	const summaryArg = pickStringArg(args, ["toolSummary", "i", "description"]);

	let label = cleanName;
	let detail: string | undefined;

	if (/(?:^|_)(?:read_file|view_file|read)$/.test(lower)) {
		const short = shortPathLabel(pathArg);
		label = short ? `Read ${short}` : "Read file";
		if (pathArg) detail = clipText(pathArg, 140);
	} else if (/(?:edit_file|replace_file_content|multi_replace_file_content|apply_patch|patch|^edit$)/.test(lower)) {
		const short = shortPathLabel(pathArg);
		label = short ? `Edited ${short}` : "Edited file";
		if (pathArg) detail = clipText(pathArg, 140);
	} else if (/(?:write_file|write_to_file|create_file|^write$)/.test(lower)) {
		const short = shortPathLabel(pathArg);
		label = short ? `Wrote ${short}` : "Wrote file";
		if (pathArg) detail = clipText(pathArg, 140);
	} else if (/(?:run_command|^bash$|^exec$|^shell$|execute_command|terminal)/.test(lower)) {
		const cmdShort = compactCommandLabel(cmdArg);
		if (cmdShort) {
			label = `Ran ${cmdShort}`;
		} else if (summaryArg) {
			label = clipText(summaryArg, 46);
		} else {
			label = "Ran command";
		}
		if (cmdArg) detail = clipText(cmdArg.replace(/\s+/g, " "), 160);
	} else if (/(?:grep|ripgrep|search_web|web_search|websearch|find_by_name|glob|find)/.test(lower)) {
		if (queryArg) {
			label = `Searched ${clipText(queryArg, 38)}`;
			detail = clipText(queryArg, 140);
		} else if (pathArg) {
			label = `Listed ${shortPathLabel(pathArg)}`;
			detail = clipText(pathArg, 140);
		} else {
			label = "Searched";
		}
	} else if (lower.startsWith("peer_")) {
		const action = pickStringArg(args, ["action", "kind", "to", "channel"]);
		const verb = lower.slice("peer_".length);
		label = action ? `peer-bus ${verb} (${clipText(action, 24)})` : `peer-bus ${verb}`;
		const textArg = pickStringArg(args, ["text", "title", "label"]);
		if (textArg) detail = clipText(textArg, 140);
	} else if (summaryArg) {
		label = clipText(summaryArg, 48);
		if (cmdArg) detail = clipText(cmdArg, 140);
	} else if (pathArg) {
		label = `${cleanName} ${shortPathLabel(pathArg)}`;
		detail = clipText(pathArg, 140);
	} else if (queryArg) {
		label = `${cleanName} ${clipText(queryArg, 32)}`;
		detail = clipText(queryArg, 140);
	} else if (cmdArg) {
		detail = clipText(cmdArg.replace(/\s+/g, " "), 140);
	}

	return {
		name: cleanName,
		label: clipText(label, 64),
		...(detail ? { detail } : {}),
		...(status ? { status } : {}),
	};
}

/**
 * Strip harness XML scaffolding and private reasoning blocks so turns read like
 * normal human/agent chat.
 */
export function cleanHarnessText(raw: string, role?: TranscriptRole): string {
	let text = String(raw || "").replace(/\r\n/g, "\n");
	if (!text.trim()) return "";

	// Never display private thinking blocks
	text = text.replace(/<(?:thinking|thought|antml:thinking)>[\s\S]*?<\/(?:thinking|thought|antml:thinking)>/gi, "");

	// Antigravity user prompt wrapper: unwrap <USER_REQUEST>...</USER_REQUEST> and drop trailing metadata
	const userReqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
	if (userReqMatch) {
		const inner = userReqMatch[1]?.trim() ?? "";
		const peerMatches = [...text.matchAll(/<peer-bus-message\b[^>]*>([\s\S]*?)<\/peer-bus-message>/gi)]
			.map((m) => (m[1] ?? "").trim())
			.filter(Boolean);
		if (inner) {
			text = peerMatches.length > 0 ? `${inner}\n\n${peerMatches.map((p) => `[peer-bus] ${p}`).join("\n")}` : inner;
		} else if (peerMatches.length > 0) {
			text = peerMatches.map((p) => `[peer-bus] ${p}`).join("\n");
		}
	}

	// Strip remaining scaffolding blocks across harnesses
	text = text
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
		.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
		.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
		.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
		.replace(/<permissions instructions>[\s\S]*?<\/permissions instructions>/gi, "")
		.replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, "")
		.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, "");

	// Unwrap <peer-bus-message> frames cleanly instead of showing XML tags
	text = text.replace(/<peer-bus-message\b[^>]*>([\s\S]*?)<\/peer-bus-message>/gi, (_m, inner: string) => {
		const trimmed = inner.trim();
		return trimmed ? `[peer-bus] ${trimmed}` : "";
	});

	// Drop standalone Claude/Codex empty wrapper remnants
	text = text.replace(/<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|command-message|command-name|command-args)>/gi, "");
	text = text.replace(/\n{3,}/g, "\n\n").trim();

	if (role === "user" && CODEX_SCAFFOLD_RE.test(text)) {
		return "";
	}
	return text;
}

function isErrorTurn(text: string, toolCalls: TranscriptToolCall[]): boolean {
	if (toolCalls.some((t) => t.status === "error")) return true;
	return Boolean(text && ERROR_TEXT_RE.test(text));
}

function fallbackToolText(toolCalls: TranscriptToolCall[]): string {
	if (toolCalls.length === 0) return "";
	return toolCalls
		.slice(0, 4)
		.map((t) => t.label)
		.join(" · ");
}

function extractOmpOrClaudeContent(
	content: unknown,
	toolErrorsById: Map<string, boolean>,
): { text: string; toolCalls: TranscriptToolCall[] } {
	if (typeof content === "string") {
		return { text: content, toolCalls: [] };
	}
	if (!Array.isArray(content)) return { text: "", toolCalls: [] };
	const texts: string[] = [];
	const toolCalls: TranscriptToolCall[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			texts.push(rec.text.trim());
		} else if ((rec.type === "toolCall" || rec.type === "tool_use") && typeof rec.name === "string" && rec.name.trim()) {
			const callId = typeof rec.id === "string" ? rec.id : "";
			const hasErr = callId && toolErrorsById.has(callId) ? toolErrorsById.get(callId) : undefined;
			const status: TranscriptToolStatus | undefined =
				hasErr === true ? "error" : hasErr === false ? "ok" : undefined;
			toolCalls.push(summarizeToolCall(rec.name, rec.arguments ?? rec.input, status));
		}
	}
	return { text: texts.join("\n\n").trim(), toolCalls };
}

function parseOmpOrClaudeLines(lines: string[]): TranscriptTurn[] {
	const parsedRows: Record<string, unknown>[] = [];
	const toolErrorsById = new Map<string, boolean>();

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			if (!obj || typeof obj !== "object") continue;
			const rec = obj as Record<string, unknown>;
			parsedRows.push(rec);

			// Index tool results so tool pills can show ok vs error status without leaking stdout!
			const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
			if (msg && msg.role === "toolResult" && typeof msg.toolCallId === "string") {
				toolErrorsById.set(msg.toolCallId, Boolean(msg.isError));
			}
			if (msg && Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!part || typeof part !== "object") continue;
					const p = part as Record<string, unknown>;
					if (p.type === "tool_result" && typeof p.tool_use_id === "string") {
						toolErrorsById.set(p.tool_use_id, Boolean(p.is_error));
					}
				}
			}
		} catch {
			// skip malformed line
		}
	}

	const turns: TranscriptTurn[] = [];
	for (const rec of parsedRows) {
		const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
		if (!msg) continue;
		const role = msg.role;
		if (role !== "user" && role !== "assistant") continue;
		const { text: rawText, toolCalls } = extractOmpOrClaudeContent(msg.content, toolErrorsById);
		const text = cleanHarnessText(rawText, role);
		if (!text && toolCalls.length === 0) continue;
		const ts =
			typeof rec.timestamp === "string"
				? rec.timestamp
				: typeof msg.timestamp === "string"
					? msg.timestamp
					: null;
		turns.push(buildTurn(role, ts, text, toolCalls));
	}
	return mergeAdjacentAssistantTurns(turns);
}

function parseAgyLines(lines: string[]): TranscriptTurn[] {
	const turns: TranscriptTurn[] = [];
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		let rec: Record<string, unknown>;
		try {
			const obj = JSON.parse(trimmed);
			if (!obj || typeof obj !== "object") continue;
			rec = obj as Record<string, unknown>;
		} catch {
			continue;
		}
		const type = rec.type;
		const ts = typeof rec.created_at === "string" ? rec.created_at : null;
		if (type === "USER_INPUT") {
			const raw = typeof rec.content === "string" ? rec.content : "";
			const text = cleanHarnessText(raw, "user");
			if (!text) continue;
			turns.push(buildTurn("user", ts, text, []));
		} else if (type === "PLANNER_RESPONSE") {
			const raw = typeof rec.content === "string" ? rec.content : "";
			const text = cleanHarnessText(raw, "assistant");
			const toolCalls: TranscriptToolCall[] = [];
			if (Array.isArray(rec.tool_calls)) {
				for (const tc of rec.tool_calls) {
					if (!tc || typeof tc !== "object") continue;
					const tRec = tc as Record<string, unknown>;
					if (typeof tRec.name === "string" && tRec.name.trim()) {
						toolCalls.push(summarizeToolCall(tRec.name, tRec.args ?? tRec.arguments ?? tRec.input));
					}
				}
			}
			if (!text && toolCalls.length === 0) continue;
			turns.push(buildTurn("assistant", ts, text, toolCalls));
		}
	}
	return mergeAdjacentAssistantTurns(turns);
}

function detectCodexOutputError(output: unknown): boolean {
	if (typeof output !== "string") return false;
	const head = output.slice(0, 400);
	if (/exit\s+code:\s*[1-9]\d*/i.test(head)) return true;
	if (/"exit_code"\s*:\s*[1-9]\d*/i.test(head)) return true;
	if (/^\s*(?:error:|command failed|fatal:)/i.test(head)) return true;
	return false;
}

function extractCodexMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n\n").trim();
}

function parseCodexLines(lines: string[]): TranscriptTurn[] {
	const rows: Record<string, unknown>[] = [];
	const outputErrors = new Map<string, boolean>();
	let hasEventUserMsg = false;
	let hasEventAgentMsg = false;

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			if (!obj || typeof obj !== "object") continue;
			const rec = obj as Record<string, unknown>;
			rows.push(rec);
			const p = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : null;
			if (!p) continue;
			if (rec.type === "event_msg") {
				if (p.type === "user_message" && typeof p.message === "string" && p.message.trim()) hasEventUserMsg = true;
				if (p.type === "agent_message" && typeof p.message === "string" && p.message.trim()) hasEventAgentMsg = true;
			} else if (
				rec.type === "response_item" &&
				(p.type === "function_call_output" || p.type === "custom_tool_call_output") &&
				typeof p.call_id === "string"
			) {
				outputErrors.set(p.call_id, detectCodexOutputError(p.output));
			}
		} catch {
			// skip malformed line
		}
	}

	const turns: TranscriptTurn[] = [];
	for (const rec of rows) {
		const ts = typeof rec.timestamp === "string" ? rec.timestamp : null;
		const p = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : null;
		if (!p) continue;

		if (rec.type === "event_msg") {
			if (p.type === "user_message" && typeof p.message === "string") {
				const text = cleanHarnessText(p.message, "user");
				if (text) turns.push(buildTurn("user", ts, text, []));
			} else if (p.type === "agent_message" && typeof p.message === "string") {
				const text = cleanHarnessText(p.message, "assistant");
				if (text) turns.push(buildTurn("assistant", ts, text, []));
			}
			continue;
		}

		if (rec.type === "response_item") {
			if (p.type === "function_call" || p.type === "custom_tool_call") {
				const name = typeof p.name === "string" ? p.name : "tool";
				const callId = typeof p.call_id === "string" ? p.call_id : "";
				const errFlag = callId && outputErrors.has(callId) ? outputErrors.get(callId) : undefined;
				const status: TranscriptToolStatus | undefined =
					errFlag === true
						? "error"
						: errFlag === false || p.status === "completed"
							? "ok"
							: undefined;
				const tc = summarizeToolCall(name, p.arguments ?? p.input, status);
				turns.push(buildTurn("assistant", ts, "", [tc]));
			} else if (p.type === "message") {
				const role = p.role;
				if (role === "user" && !hasEventUserMsg) {
					const raw = extractCodexMessageText(p.content);
					if (CODEX_SCAFFOLD_RE.test(raw)) continue;
					const text = cleanHarnessText(raw, "user");
					if (text) turns.push(buildTurn("user", ts, text, []));
				} else if (role === "assistant" && !hasEventAgentMsg) {
					const raw = extractCodexMessageText(p.content);
					const text = cleanHarnessText(raw, "assistant");
					if (text) turns.push(buildTurn("assistant", ts, text, []));
				}
			}
		}
	}

	return mergeAdjacentAssistantTurns(turns);
}

function buildTurn(
	role: TranscriptRole,
	ts: string | null,
	cleanedText: string,
	toolCalls: TranscriptToolCall[],
): TranscriptTurn {
	const dedupedTools = toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN);
	const toolNames = [...new Set(dedupedTools.map((t) => t.name))].slice(0, 8);
	const text = cleanedText ? clipText(cleanedText) : fallbackToolText(dedupedTools);
	const err = isErrorTurn(cleanedText, dedupedTools);
	return {
		role,
		ts,
		text,
		...(toolNames.length > 0 ? { tools: toolNames } : {}),
		...(dedupedTools.length > 0 ? { tool_calls: dedupedTools } : {}),
		...(err ? { is_error: true } : {}),
	};
}

/**
 * Merge consecutive assistant tool-only turns into their neighboring assistant turn
 * so multi-step tool bursts render as one clean bubble with tool pills instead of
 * 12 separate "Used tools" rows.
 */
function mergeAdjacentAssistantTurns(turns: TranscriptTurn[]): TranscriptTurn[] {
	const merged: TranscriptTurn[] = [];
	for (const turn of turns) {
		const prev = merged[merged.length - 1];
		if (!prev || prev.role !== "assistant" || turn.role !== "assistant") {
			merged.push(turn);
			continue;
		}
		const prevToolOnly = Boolean(prev.tool_calls?.length) && prev.text === fallbackToolText(prev.tool_calls ?? []);
		const currToolOnly = Boolean(turn.tool_calls?.length) && turn.text === fallbackToolText(turn.tool_calls ?? []);

		if (prevToolOnly || currToolOnly) {
			const combinedCalls = [...(prev.tool_calls ?? []), ...(turn.tool_calls ?? [])].slice(0, MAX_TOOL_CALLS_PER_TURN);
			const combinedNames = [...new Set(combinedCalls.map((c) => c.name))].slice(0, 8);
			const nextText =
				prevToolOnly && currToolOnly
					? fallbackToolText(combinedCalls)
					: currToolOnly
						? prev.text
						: prevToolOnly
							? turn.text
							: `${prev.text}\n\n${turn.text}`;
			merged[merged.length - 1] = {
				role: "assistant",
				ts: turn.ts ?? prev.ts,
				text: clipText(nextText),
				...(combinedNames.length > 0 ? { tools: combinedNames } : {}),
				...(combinedCalls.length > 0 ? { tool_calls: combinedCalls } : {}),
				...(prev.is_error || turn.is_error ? { is_error: true } : {}),
			};
			continue;
		}
		merged.push(turn);
	}
	return merged;
}

function findOmpTranscript(home: string, sessionId: string): string | null {
	const root = join(home, ".omp", "agent", "sessions");
	if (!existsSync(root)) return null;
	const suffix = `_${sessionId}.jsonl`;
	const exact = `${sessionId}.jsonl`;
	try {
		const dirs = readdirSync(root, { withFileTypes: true });
		for (const d of dirs) {
			if (!d.isDirectory()) continue;
			const dirPath = join(root, d.name);
			let entries: string[];
			try {
				entries = readdirSync(dirPath);
			} catch {
				continue;
			}
			for (const f of entries) {
				if (f.endsWith(suffix) || f === exact) {
					return join(dirPath, f);
				}
			}
		}
	} catch {
		return null;
	}
	return null;
}

function findAgyTranscript(home: string, sessionId: string): string | null {
	const convId = sessionId.startsWith("agy:") ? sessionId.slice(4) : sessionId;
	if (!SAFE_COMPONENT_RE.test(convId) || convId.includes("..")) return null;
	const p = join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
	return existsSync(p) ? p : null;
}

function findClaudeTranscript(home: string, sessionId: string): string | null {
	const cleanId = sessionId.startsWith("claude:") ? sessionId.slice(7) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const root = join(home, ".claude", "projects");
	if (!existsSync(root)) return null;
	const target = `${cleanId}.jsonl`;
	try {
		const dirs = readdirSync(root, { withFileTypes: true });
		for (const d of dirs) {
			if (!d.isDirectory()) continue;
			const candidate = join(root, d.name, target);
			if (existsSync(candidate)) return candidate;
		}
	} catch {
		return null;
	}
	return null;
}

function findCodexTranscript(home: string, sessionId: string): string | null {
	const cleanId = sessionId.startsWith("codex:") ? sessionId.slice(6) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const root = join(home, ".codex", "sessions");
	if (!existsSync(root)) return null;
	const suffix = `${cleanId}.jsonl`;
	try {
		// Check flat files directly in ~/.codex/sessions first
		const topEntries = readdirSync(root, { withFileTypes: true });
		for (const e of topEntries) {
			if (e.isFile() && (e.name === suffix || e.name.endsWith(`-${suffix}`))) {
				return join(root, e.name);
			}
		}
		// Walk YYYY/MM/DD newest-first, bounded to 60 day directories
		const years = topEntries
			.filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
			.map((e) => e.name)
			.sort()
			.reverse();
		let scannedDays = 0;
		for (const y of years) {
			const yDir = join(root, y);
			const months = readdirSync(yDir, { withFileTypes: true })
				.filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
				.map((e) => e.name)
				.sort()
				.reverse();
			for (const m of months) {
				const mDir = join(yDir, m);
				const days = readdirSync(mDir, { withFileTypes: true })
					.filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
					.map((e) => e.name)
					.sort()
					.reverse();
				for (const d of days) {
					if (++scannedDays > 60) return null;
					const dDir = join(mDir, d);
					let files: string[];
					try {
						files = readdirSync(dDir);
					} catch {
						continue;
					}
					for (const f of files) {
						if (f === suffix || f.endsWith(`-${suffix}`)) {
							return join(dDir, f);
						}
					}
				}
			}
		}
	} catch {
		return null;
	}
	return null;
}

function findOpenCodeStorageDir(home: string, sessionId: string): { msgDir: string; partRoot: string; cleanId: string } | null {
	const cleanId = sessionId.startsWith("opencode:") ? sessionId.slice(9) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const storageRoot = join(home, ".local", "share", "opencode", "storage");
	const msgDir = join(storageRoot, "message", cleanId);
	if (!existsSync(msgDir)) return null;
	return { msgDir, partRoot: join(storageRoot, "part"), cleanId };
}

function toIsoTs(val: unknown): string | null {
	if (typeof val === "string" && val.trim()) return val.trim();
	if (typeof val === "number" && Number.isFinite(val) && val > 0) {
		const ms = val < 1e12 ? val * 1000 : val;
		try {
			return new Date(ms).toISOString();
		} catch {
			return null;
		}
	}
	return null;
}

function readOpenCodeStorageTurns(
	loc: { msgDir: string; partRoot: string },
	maxMsgs: number,
): { turns: TranscriptTurn[]; truncated: boolean } {
	let files: string[];
	try {
		files = readdirSync(loc.msgDir).filter((f) => f.endsWith(".json"));
	} catch {
		return { turns: [], truncated: false };
	}
	if (files.length === 0) return { turns: [], truncated: false };

	const msgs: Array<{ id: string; role: TranscriptRole; created: number; ts: string | null }> = [];
	for (const f of files) {
		try {
			const raw = JSON.parse(readFileSync(join(loc.msgDir, f), "utf8")) as Record<string, unknown>;
			const role = raw.role;
			if (role !== "user" && role !== "assistant") continue;
			const id = typeof raw.id === "string" ? raw.id : f.slice(0, -5);
			const timeObj = raw.time && typeof raw.time === "object" ? (raw.time as Record<string, unknown>) : null;
			const created = typeof timeObj?.created === "number" ? timeObj.created : 0;
			msgs.push({ id, role, created, ts: toIsoTs(timeObj?.created ?? raw.created_at) });
		} catch {
			// skip unreadable file
		}
	}
	msgs.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
	const truncated = msgs.length > maxMsgs;
	const windowMsgs = truncated ? msgs.slice(msgs.length - maxMsgs) : msgs;

	const turns: TranscriptTurn[] = [];
	for (const m of windowMsgs) {
		const pDir = join(loc.partRoot, m.id);
		const texts: string[] = [];
		const toolCalls: TranscriptToolCall[] = [];
		if (existsSync(pDir)) {
			let pFiles: string[];
			try {
				pFiles = readdirSync(pDir)
					.filter((f) => f.endsWith(".json"))
					.sort();
			} catch {
				pFiles = [];
			}
			for (const pf of pFiles) {
				try {
					const part = JSON.parse(readFileSync(join(pDir, pf), "utf8")) as Record<string, unknown>;
					if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
						texts.push(part.text.trim());
					} else if (part.type === "tool" && typeof part.tool === "string") {
						const stateObj =
							part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : null;
						const stRaw = typeof stateObj?.status === "string" ? stateObj.status.toLowerCase() : "";
						const status: TranscriptToolStatus | undefined =
							stRaw === "completed" || stRaw === "done"
								? "ok"
								: stRaw === "error" || stRaw === "failed"
									? "error"
									: stRaw === "running" || stRaw === "pending"
										? "running"
										: undefined;
						toolCalls.push(summarizeToolCall(part.tool, stateObj?.input ?? part.input, status));
					}
				} catch {
					// skip malformed part
				}
			}
		}
		const text = cleanHarnessText(texts.join("\n\n"), m.role);
		if (!text && toolCalls.length === 0) continue;
		turns.push(buildTurn(m.role, m.ts, text, toolCalls));
	}
	return { turns: mergeAdjacentAssistantTurns(turns), truncated };
}

function readOpenCodeSqliteTurns(
	home: string,
	sessionId: string,
	maxMsgs: number,
): { turns: TranscriptTurn[]; truncated: boolean } | null {
	const cleanId = sessionId.startsWith("opencode:") ? sessionId.slice(9) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const dbPath = join(home, ".local", "share", "opencode", "opencode.db");
	const db = openSqliteReadOnly(dbPath);
	if (!db) return null;
	try {
		const msgRows = db
			.prepare("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT ?")
			.all(cleanId, maxMsgs + 1);
		if (msgRows.length === 0) return null;
		const truncated = msgRows.length > maxMsgs;
		const recent = (truncated ? msgRows.slice(0, maxMsgs) : msgRows).reverse();

		const turns: TranscriptTurn[] = [];
		const partStmt = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY id ASC");
		for (const row of recent) {
			const msgId = typeof row.id === "string" ? row.id : "";
			let msgData: Record<string, unknown> = {};
			if (typeof row.data === "string") {
				try {
					msgData = JSON.parse(row.data) as Record<string, unknown>;
				} catch {
					continue;
				}
			}
			const role = msgData.role;
			if (role !== "user" && role !== "assistant") continue;
			const texts: string[] = [];
			const toolCalls: TranscriptToolCall[] = [];
			for (const pr of partStmt.all(msgId)) {
				if (typeof pr.data !== "string") continue;
				try {
					const part = JSON.parse(pr.data) as Record<string, unknown>;
					if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
						texts.push(part.text.trim());
					} else if (part.type === "tool" && typeof part.tool === "string") {
						const stateObj =
							part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : null;
						const stRaw = typeof stateObj?.status === "string" ? stateObj.status.toLowerCase() : "";
						const status: TranscriptToolStatus | undefined =
							stRaw === "completed" ? "ok" : stRaw === "error" || stRaw === "failed" ? "error" : undefined;
						toolCalls.push(summarizeToolCall(part.tool, stateObj?.input, status));
					}
				} catch {
					// skip
				}
			}
			const text = cleanHarnessText(texts.join("\n\n"), role);
			if (!text && toolCalls.length === 0) continue;
			turns.push(buildTurn(role, toIsoTs(row.time_created), text, toolCalls));
		}
		return { turns: mergeAdjacentAssistantTurns(turns), truncated };
	} catch {
		return null;
	} finally {
		try {
			db.close();
		} catch {
			// ignore
		}
	}
}

function readT3CodeSqliteTurns(
	t3Home: string,
	sessionId: string,
	maxMsgs: number,
): { turns: TranscriptTurn[]; truncated: boolean; dbPath: string } | null {
	const cleanId = sessionId.startsWith("t3-code:") ? sessionId.slice(8) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const dbPath = join(t3Home, "userdata", "statev2.sqlite");
	const db = openSqliteReadOnly(dbPath);
	if (!db) return null;
	try {
		const tables = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((r) => String(r.name ?? ""));
		const candidateTables = ["projection_thread_messages", "thread_messages", "messages"].filter((t) =>
			tables.includes(t),
		);
		for (const tbl of candidateTables) {
			const cols = db
				.prepare(`PRAGMA table_info(${tbl})`)
				.all()
				.map((r) => String(r.name ?? ""));
			const idCol = cols.includes("thread_id") ? "thread_id" : cols.includes("session_id") ? "session_id" : null;
			const roleCol = cols.includes("role") ? "role" : null;
			const textCol = cols.includes("text") ? "text" : cols.includes("content") ? "content" : null;
			const tsCol = cols.includes("created_at")
				? "created_at"
				: cols.includes("timestamp")
					? "timestamp"
					: cols.includes("updated_at")
						? "updated_at"
						: null;
			if (!idCol || !roleCol || !textCol) continue;

			const orderCol = tsCol ?? "rowid";
			const rows = db
				.prepare(
					`SELECT ${roleCol} AS role, ${textCol} AS content${tsCol ? `, ${tsCol} AS ts` : ""} FROM ${tbl} WHERE ${idCol} = ? ORDER BY ${orderCol} DESC LIMIT ?`,
				)
				.all(cleanId, maxMsgs + 1);
			if (rows.length === 0) continue;

			const truncated = rows.length > maxMsgs;
			const ordered = (truncated ? rows.slice(0, maxMsgs) : rows).reverse();
			const turns: TranscriptTurn[] = [];
			for (const r of ordered) {
				const roleRaw = String(r.role ?? "").toLowerCase();
				const role: TranscriptRole | null =
					roleRaw === "user" ? "user" : roleRaw === "assistant" ? "assistant" : null;
				if (!role) continue;
				let textRaw = "";
				const toolCalls: TranscriptToolCall[] = [];
				if (typeof r.content === "string") {
					const trimmed = r.content.trim();
					if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
						try {
							const parsed = JSON.parse(trimmed);
							const extracted = extractOmpOrClaudeContent(parsed, new Map());
							textRaw = extracted.text || trimmed;
							toolCalls.push(...extracted.toolCalls);
						} catch {
							textRaw = trimmed;
						}
					} else {
						textRaw = trimmed;
					}
				}
				const text = cleanHarnessText(textRaw, role);
				if (!text && toolCalls.length === 0) continue;
				turns.push(buildTurn(role, toIsoTs(r.ts), text, toolCalls));
			}
			return { turns: mergeAdjacentAssistantTurns(turns), truncated, dbPath };
		}
		return null;
	} catch {
		return null;
	} finally {
		try {
			db.close();
		} catch {
			// ignore
		}
	}
}

function candidateHarnessOrder(session: { id: string; agent?: string | null }): TranscriptHarness[] {
	const agent = (session.agent ?? "").toLowerCase();
	const id = session.id;
	const all: TranscriptHarness[] = ["omp", "claude", "agy", "codex", "opencode", "t3-code"];
	let primary: TranscriptHarness | null = null;
	if (agent === "agy" || id.startsWith("agy:")) primary = "agy";
	else if (agent === "claude" || agent === "claude-code" || id.startsWith("claude:")) primary = "claude";
	else if (agent === "codex" || id.startsWith("codex:")) primary = "codex";
	else if (agent === "opencode" || id.startsWith("opencode:") || id.startsWith("ses_")) primary = "opencode";
	else if (agent === "t3-code" || agent === "t3code" || id.startsWith("t3-code:")) primary = "t3-code";
	else if (agent === "omp") primary = "omp";

	if (!primary) return all;
	return [primary, ...all.filter((h) => h !== primary)];
}

function readChronologicalTurnsForSession(
	session: { id: string; host: string; agent?: string | null },
	home: string,
	t3Home: string,
	limit: number,
	tailBytes: number,
): { harness: TranscriptHarness; turns: TranscriptTurn[]; truncated: boolean; cacheKey?: string } | null {
	for (const candidate of candidateHarnessOrder(session)) {
		if (candidate === "omp") {
			const fp = findOmpTranscript(home, session.id);
			if (!fp) continue;
			const { lines, truncated } = readTailLines(fp, tailBytes);
			return { harness: "omp", turns: parseOmpOrClaudeLines(lines), truncated, cacheKey: fp };
		}
		if (candidate === "claude") {
			const fp = findClaudeTranscript(home, session.id);
			if (!fp) continue;
			const { lines, truncated } = readTailLines(fp, tailBytes);
			return { harness: "claude", turns: parseOmpOrClaudeLines(lines), truncated, cacheKey: fp };
		}
		if (candidate === "agy") {
			const fp = findAgyTranscript(home, session.id);
			if (!fp) continue;
			const { lines, truncated } = readTailLines(fp, tailBytes);
			return { harness: "agy", turns: parseAgyLines(lines), truncated, cacheKey: fp };
		}
		if (candidate === "codex") {
			const fp = findCodexTranscript(home, session.id);
			if (!fp) continue;
			const { lines, truncated } = readTailLines(fp, tailBytes);
			return { harness: "codex", turns: parseCodexLines(lines), truncated, cacheKey: fp };
		}
		if (candidate === "opencode") {
			const loc = findOpenCodeStorageDir(home, session.id);
			if (loc) {
				const res = readOpenCodeStorageTurns(loc, Math.max(limit * 3, 24));
				return { harness: "opencode", turns: res.turns, truncated: res.truncated, cacheKey: loc.msgDir };
			}
			const sqlRes = readOpenCodeSqliteTurns(home, session.id, Math.max(limit * 2, 24));
			if (sqlRes) {
				return {
					harness: "opencode",
					turns: sqlRes.turns,
					truncated: sqlRes.truncated,
					cacheKey: join(home, ".local", "share", "opencode", "opencode.db"),
				};
			}
		}
		if (candidate === "t3-code") {
			const t3Res = readT3CodeSqliteTurns(t3Home, session.id, Math.max(limit * 2, 24));
			if (t3Res) {
				return { harness: "t3-code", turns: t3Res.turns, truncated: t3Res.truncated, cacheKey: t3Res.dbPath };
			}
		}
	}
	return null;
}

export function readLocalSessionTranscript(
	session: { id: string; host: string; agent?: string | null },
	options: ReadTranscriptOptions = { localHost: "" },
): TranscriptResult {
	if (!SAFE_SESSION_ID_RE.test(session.id) || session.id.includes("..")) {
		return { available: false, harness: null, reason: "invalid_id", turns: [] };
	}
	if (options.localHost && session.host && session.host !== options.localHost) {
		return { available: false, harness: null, reason: "remote_host", turns: [] };
	}

	const home = options.homeDir ?? homedir();
	const t3Home = options.t3CodeHome ?? process.env.T3CODE_HOME ?? join(home, ".t3");
	const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? DEFAULT_LIMIT)));
	const order: TranscriptOrder = options.order === "asc" ? "asc" : "desc";

	const loaded = readChronologicalTurnsForSession(session, home, t3Home, limit, MAX_TAIL_BYTES);
	if (!loaded) {
		return { available: false, harness: null, reason: "not_found", order, has_more: false, turns: [] };
	}

	const hasMore = loaded.truncated || loaded.turns.length > limit;
	const slicedAsc = loaded.turns.length > limit ? loaded.turns.slice(loaded.turns.length - limit) : loaded.turns;
	const turns = order === "asc" ? slicedAsc : [...slicedAsc].reverse();

	return {
		available: true,
		harness: loaded.harness,
		order,
		has_more: hasMore,
		turns,
	};
}

interface PreviewCacheEntry {
	mtimeMs: number;
	size: number;
	preview: TranscriptPreview | null;
}

const previewCache = new Map<string, PreviewCacheEntry>();

export function clearTranscriptPreviewCache(): void {
	previewCache.clear();
}

function statSignature(path: string): { mtimeMs: number; size: number } | null {
	try {
		const st = statSync(path);
		return { mtimeMs: st.mtimeMs, size: st.size };
	} catch {
		return null;
	}
}

function findFastStatTarget(
	session: { id: string; agent?: string | null },
	home: string,
	t3Home: string,
): string | null {
	for (const candidate of candidateHarnessOrder(session)) {
		if (candidate === "omp") {
			const fp = findOmpTranscript(home, session.id);
			if (fp) return fp;
		} else if (candidate === "claude") {
			const fp = findClaudeTranscript(home, session.id);
			if (fp) return fp;
		} else if (candidate === "agy") {
			const fp = findAgyTranscript(home, session.id);
			if (fp) return fp;
		} else if (candidate === "codex") {
			const fp = findCodexTranscript(home, session.id);
			if (fp) return fp;
		} else if (candidate === "opencode") {
			const loc = findOpenCodeStorageDir(home, session.id);
			if (loc) return loc.msgDir;
			const dbPath = join(home, ".local", "share", "opencode", "opencode.db");
			if (existsSync(dbPath)) return dbPath;
		} else if (candidate === "t3-code") {
			const dbPath = join(t3Home, "userdata", "statev2.sqlite");
			if (existsSync(dbPath)) return dbPath;
		}
	}
	return null;
}

function buildPreviewFromLoaded(loaded: {
	harness: TranscriptHarness;
	turns: TranscriptTurn[];
}): TranscriptPreview | null {
	if (loaded.turns.length === 0) return null;
	// Prefer latest assistant turn for human "what is this agent doing?" skim; fall back to latest turn
	let chosen = loaded.turns[loaded.turns.length - 1]!;
	for (let i = loaded.turns.length - 1; i >= Math.max(0, loaded.turns.length - 4); i--) {
		const candidate = loaded.turns[i]!;
		if (candidate.role === "assistant") {
			chosen = candidate;
			break;
		}
	}
	const recentTools: TranscriptToolCall[] = [];
	for (let i = loaded.turns.length - 1; i >= Math.max(0, loaded.turns.length - 3) && recentTools.length < 3; i--) {
		const t = loaded.turns[i]!;
		if (t.role !== "assistant" || !t.tool_calls?.length) continue;
		for (let j = t.tool_calls.length - 1; j >= 0 && recentTools.length < 3; j--) {
			recentTools.unshift(t.tool_calls[j]!);
		}
	}
	const oneLine = chosen.text
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean)
		.join(" ");
	return {
		harness: loaded.harness,
		last_role: chosen.role,
		last_text: clipText(oneLine, MAX_PREVIEW_CHARS),
		last_ts: chosen.ts,
		tools: recentTools,
		is_error: Boolean(chosen.is_error),
		turn_count_hint: loaded.turns.length,
	};
}

/**
 * Compute lightweight, mtime/size-cached last-reply previews for a bounded set
 * of active local sessions. Only called when transcripts are enabled (`--supervisor`
 * or `--transcripts`). Never touches remote or idle/stale sessions.
 */
export function readLocalTranscriptPreviews(
	sessions: Array<{ id: string; host: string; agent?: string | null; status?: string | null; age_seconds?: number | null }>,
	options: { localHost: string; homeDir?: string; t3CodeHome?: string; maxSessions?: number } = { localHost: "" },
): Record<string, TranscriptPreview> {
	const out: Record<string, TranscriptPreview> = {};
	if (!options.localHost) return out;
	const home = options.homeDir ?? homedir();
	const t3Home = options.t3CodeHome ?? process.env.T3CODE_HOME ?? join(home, ".t3");
	const maxSessions = Math.max(1, Math.min(20, options.maxSessions ?? MAX_PREVIEW_SESSIONS));

	const eligible = sessions
		.filter((s) => {
			if (!s || !SAFE_SESSION_ID_RE.test(s.id) || s.id.includes("..")) return false;
			if (s.host !== options.localHost) return false;
			if ((s.agent ?? "").toLowerCase() === "node") return false;
			const age = Number(s.age_seconds ?? 0);
			return Number.isFinite(age) && age <= MAX_PREVIEW_AGE_SECONDS;
		})
		.sort((a, b) => {
			const aWork = a.status === "working" ? 0 : 1;
			const bWork = b.status === "working" ? 0 : 1;
			if (aWork !== bWork) return aWork - bWork;
			return Number(a.age_seconds ?? 0) - Number(b.age_seconds ?? 0);
		})
		.slice(0, maxSessions);

	for (const s of eligible) {
		const target = findFastStatTarget(s, home, t3Home);
		if (!target) continue;
		const sig = statSignature(target);
		const cacheKey = `${s.id}::${target}`;
		if (sig) {
			const cached = previewCache.get(cacheKey);
			if (cached && cached.mtimeMs === sig.mtimeMs && cached.size === sig.size) {
				if (cached.preview) out[s.id] = cached.preview;
				continue;
			}
		}

		const loaded = readChronologicalTurnsForSession(s, home, t3Home, 8, PREVIEW_TAIL_BYTES);
		const preview = loaded ? buildPreviewFromLoaded(loaded) : null;
		if (sig) {
			if (previewCache.size >= MAX_CACHE_ENTRIES) {
				const oldestKey = previewCache.keys().next().value;
				if (oldestKey !== undefined) previewCache.delete(oldestKey);
			}
			previewCache.set(cacheKey, { mtimeMs: sig.mtimeMs, size: sig.size, preview });
		}
		if (preview) out[s.id] = preview;
	}

	return out;
}
