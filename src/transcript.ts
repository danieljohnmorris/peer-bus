/**
 * Bounded, read-only local transcript reader for `peer-bus ui`.
 *
 * Reads ONLY bounded tails of local harness session logs on the same host
 * (`omp`, `agy`, `claude`, `codex`, `opencode`, `t3-code`), returning clean
 * `user` and `assistant` turns with concise tool-call summaries — without
 * touching the peer-bus database, following symlinks/FIFOs, leaking private
 * thinking, or adding any agent-side token/wire overhead.
 */
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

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

export interface TranscriptSessionInput {
	id: string;
	host: string;
	agent?: string | null;
	cwd?: string | null;
	status?: string | null;
	age_seconds?: number | null;
	started_at?: string | null;
	last_seen?: string | null;
	meta?: Record<string, unknown> | null;
}

export interface ReadTranscriptOptions {
	localHost: string;
	limit?: number;
	order?: TranscriptOrder;
	homeDir?: string;
	t3CodeHome?: string;
}

interface InternalTurn {
	role: TranscriptRole;
	ts: string | null;
	text: string;
	toolOnly: boolean;
	toolCalls: TranscriptToolCall[];
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9:._-]{4,128}$/;
const SAFE_COMPONENT_RE = /^[a-zA-Z0-9._-]{2,128}$/;
const MAX_TAIL_BYTES = 768 * 1024;
const PREVIEW_TAIL_BYTES = 128 * 1024;
const MAX_OPENCODE_MSG_BYTES = 64 * 1024;
const MAX_OPENCODE_PART_BYTES = 256 * 1024;
const MAX_OPENCODE_PARTS_PER_MSG = 40;
const MAX_TURN_CHARS = 2400;
const MAX_PREVIEW_CHARS = 220;
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 120;
const MAX_TOOL_CALLS_PER_TURN = 12;
const MAX_PREVIEW_SESSIONS = 10;
const MAX_PREVIEW_AGE_SECONDS = 600;
const MAX_CACHE_ENTRIES = 64;

const ERROR_TEXT_RE =
	/(?:^|\n)\s*(?:✘|✗|✖|error:|fatal:|retry failed\b|couldn't connect\b|connection refused\b|econnrefused\b|etimedout\b|enotfound\b|command failed\b|rate limit exceeded\b|http\s+(?:429|502|503)\b)/i;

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

function isPathInsideRoot(candidatePath: string, rootDir: string, expectDir = false): boolean {
	try {
		const lst = lstatSync(candidatePath);
		if (lst.isSymbolicLink()) return false;
		if (expectDir ? !lst.isDirectory() : !lst.isFile()) return false;
		const realRoot = realpathSync(rootDir);
		const realCandidate = realpathSync(candidatePath);
		return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
	} catch {
		return false;
	}
}

function safeOpenRegularFile(filePath: string, rootDir: string): { fd: number; size: number } | null {
	if (!isPathInsideRoot(filePath, rootDir, false)) return null;
	const flags =
		fsConstants.O_RDONLY |
		(typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
		(typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
	let fd: number | null = null;
	try {
		fd = openSync(filePath, flags);
		const st = fstatSync(fd);
		if (!st.isFile()) {
			closeSync(fd);
			return null;
		}
		return { fd, size: st.size };
	} catch {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
		return null;
	}
}

function readBoundedJsonFile(filePath: string, rootDir: string, maxBytes: number): Record<string, unknown> | null {
	const opened = safeOpenRegularFile(filePath, rootDir);
	if (!opened) return null;
	try {
		if (opened.size === 0 || opened.size > maxBytes) return null;
		const buf = Buffer.allocUnsafe(opened.size);
		let offset = 0;
		while (offset < opened.size) {
			const n = readSync(opened.fd, buf, offset, opened.size - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
		const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	} finally {
		try {
			closeSync(opened.fd);
		} catch {
			// ignore close error
		}
	}
}

function openSqliteReadOnly(filePath: string, rootDir: string): SqliteRoDb | null {
	if (!existsSync(filePath)) return null;
	if (!isPathInsideRoot(filePath, rootDir, false)) return null;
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

function readTailLines(filePath: string, rootDir: string, maxBytes = MAX_TAIL_BYTES): { lines: string[]; truncated: boolean } {
	const opened = safeOpenRegularFile(filePath, rootDir);
	if (!opened) return { lines: [], truncated: false };
	try {
		if (opened.size === 0) return { lines: [], truncated: false };
		const start = Math.max(0, opened.size - maxBytes);
		const len = opened.size - start;
		const buf = Buffer.allocUnsafe(len);
		const bytesRead = readSync(opened.fd, buf, 0, len, start);
		const chunk = buf.subarray(0, bytesRead).toString("utf8");
		const lines = chunk.split("\n");
		if (start > 0 && lines.length > 0) lines.shift();
		return { lines, truncated: start > 0 };
	} catch {
		return { lines: [], truncated: false };
	} finally {
		try {
			closeSync(opened.fd);
		} catch {
			// ignore close error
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
	} else if (/(?:run_command|^bash$|^exec$|^shell$|exec_command|shell_command|execute_command|terminal)/.test(lower)) {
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

	// Never display private thinking / reasoning blocks (closed, attribute-bearing, or truncated/unclosed)
	text = text
		.replace(
			/<(?:thinking|think|thought|reasoning|antml:thinking)\b[^>]*>[\s\S]*?<\/(?:thinking|think|thought|reasoning|antml:thinking)>/gi,
			"",
		)
		.replace(/<(?:thinking|think|thought|reasoning|antml:thinking)\b[^>]*>[\s\S]*$/gi, "");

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

function fallbackToolText(toolCalls: TranscriptToolCall[]): string {
	if (toolCalls.length === 0) return "";
	return toolCalls
		.slice(0, 4)
		.map((t) => t.label)
		.join(" · ");
}

function finalizeTurn(t: InternalTurn): TranscriptTurn {
	const keptCalls = t.toolCalls.slice(-MAX_TOOL_CALLS_PER_TURN);
	const toolNames = [...new Set(keptCalls.map((c) => c.name))].slice(0, 8);
	const text = t.toolOnly ? fallbackToolText(keptCalls) : clipText(t.text);

	// Avoid false-positive errors when an earlier failed tool call was retried and succeeded.
	const lastTool = keptCalls.length > 0 ? keptCalls[keptCalls.length - 1]! : null;
	const textHasError = !t.toolOnly && Boolean(t.text && ERROR_TEXT_RE.test(t.text));
	const trailingToolError = Boolean(lastTool && lastTool.status === "error");
	const err = textHasError || trailingToolError;

	return {
		role: t.role,
		ts: t.ts,
		text,
		...(toolNames.length > 0 ? { tools: toolNames } : {}),
		...(keptCalls.length > 0 ? { tool_calls: keptCalls } : {}),
		...(err ? { is_error: true } : {}),
	};
}

/**
 * Merge consecutive assistant tool-only turns into their neighboring assistant turn
 * so multi-step tool bursts render as one clean bubble with tool pills instead of
 * 12 separate "Used tools" rows.
 */
function mergeAdjacentAssistantTurns(rawTurns: InternalTurn[]): TranscriptTurn[] {
	const merged: InternalTurn[] = [];
	for (const turn of rawTurns) {
		const prev = merged[merged.length - 1];
		if (!prev || prev.role !== "assistant" || turn.role !== "assistant") {
			merged.push(turn);
			continue;
		}
		if (prev.toolOnly || turn.toolOnly) {
			const combinedCalls = [...prev.toolCalls, ...turn.toolCalls].slice(-MAX_TOOL_CALLS_PER_TURN);
			const nextToolOnly = prev.toolOnly && turn.toolOnly;
			const nextText = nextToolOnly
				? ""
				: turn.toolOnly
					? prev.text
					: prev.toolOnly
						? turn.text
						: `${prev.text}\n\n${turn.text}`;
			merged[merged.length - 1] = {
				role: "assistant",
				ts: turn.ts ?? prev.ts,
				text: nextText,
				toolOnly: nextToolOnly,
				toolCalls: combinedCalls,
			};
			continue;
		}
		merged.push(turn);
	}
	return merged.map(finalizeTurn);
}

function makeInternalTurn(
	role: TranscriptRole,
	ts: string | null,
	cleanedText: string,
	toolCalls: TranscriptToolCall[],
): InternalTurn {
	return {
		role,
		ts,
		text: cleanedText,
		toolOnly: !cleanedText && toolCalls.length > 0,
		toolCalls: toolCalls.slice(-MAX_TOOL_CALLS_PER_TURN),
	};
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

	const turns: InternalTurn[] = [];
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
		turns.push(makeInternalTurn(role, ts, text, toolCalls));
	}
	return mergeAdjacentAssistantTurns(turns);
}

function parseAgyLines(lines: string[]): TranscriptTurn[] {
	const turns: InternalTurn[] = [];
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
			turns.push(makeInternalTurn("user", ts, text, []));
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
			turns.push(makeInternalTurn("assistant", ts, text, toolCalls));
		}
	}
	return mergeAdjacentAssistantTurns(turns);
}

function detectCodexOutputError(output: unknown): boolean {
	if (typeof output !== "string") return false;
	const head = output.slice(0, 500);
	const tail = output.length > 500 ? output.slice(-500) : "";
	const sample = tail ? `${head}\n${tail}` : head;
	if (/exit\s+code:\s*[1-9]\d*/i.test(sample)) return true;
	if (/"exit_code"\s*:\s*[1-9]\d*/i.test(sample)) return true;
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

	const turns: InternalTurn[] = [];
	for (const rec of rows) {
		const ts = typeof rec.timestamp === "string" ? rec.timestamp : null;
		const p = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : null;
		if (!p) continue;

		if (rec.type === "event_msg") {
			if (p.type === "user_message" && typeof p.message === "string") {
				const text = cleanHarnessText(p.message, "user");
				if (text) turns.push(makeInternalTurn("user", ts, text, []));
			} else if (p.type === "agent_message" && typeof p.message === "string") {
				const text = cleanHarnessText(p.message, "assistant");
				if (text) turns.push(makeInternalTurn("assistant", ts, text, []));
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
				turns.push(makeInternalTurn("assistant", ts, "", [tc]));
			} else if (p.type === "message") {
				const role = p.role;
				if (role === "user" && !hasEventUserMsg) {
					const raw = extractCodexMessageText(p.content);
					if (CODEX_SCAFFOLD_RE.test(raw)) continue;
					const text = cleanHarnessText(raw, "user");
					if (text) turns.push(makeInternalTurn("user", ts, text, []));
				} else if (role === "assistant" && !hasEventAgentMsg) {
					const raw = extractCodexMessageText(p.content);
					const text = cleanHarnessText(raw, "assistant");
					if (text) turns.push(makeInternalTurn("assistant", ts, text, []));
				}
			}
		}
	}

	return mergeAdjacentAssistantTurns(turns);
}

function findOmpTranscript(home: string, sessionId: string): { path: string; root: string } | null {
	const root = join(home, ".omp", "agent", "sessions");
	if (!existsSync(root)) return null;
	const suffix = `_${sessionId}.jsonl`;
	const exact = `${sessionId}.jsonl`;
	try {
		const dirs = readdirSync(root, { withFileTypes: true });
		for (const d of dirs) {
			if (!d.isDirectory() || d.isSymbolicLink()) continue;
			const dirPath = join(root, d.name);
			let entries: string[];
			try {
				entries = readdirSync(dirPath);
			} catch {
				continue;
			}
			for (const f of entries) {
				if (f.endsWith(suffix) || f === exact) {
					const candidate = join(dirPath, f);
					if (isPathInsideRoot(candidate, root, false)) {
						return { path: candidate, root };
					}
				}
			}
		}
	} catch {
		return null;
	}
	return null;
}

function findAgyTranscript(home: string, sessionId: string): { path: string; root: string } | null {
	const convId = sessionId.startsWith("agy:") ? sessionId.slice(4) : sessionId;
	if (!SAFE_COMPONENT_RE.test(convId) || convId.includes("..")) return null;
	const root = join(home, ".gemini", "antigravity-cli", "brain");
	const p = join(root, convId, ".system_generated", "logs", "transcript.jsonl");
	return isPathInsideRoot(p, root, false) ? { path: p, root } : null;
}

function findClaudeTranscript(home: string, sessionId: string): { path: string; root: string } | null {
	const cleanId = sessionId.startsWith("claude:") ? sessionId.slice(7) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const root = join(home, ".claude", "projects");
	if (!existsSync(root)) return null;
	const target = `${cleanId}.jsonl`;
	try {
		const dirs = readdirSync(root, { withFileTypes: true });
		for (const d of dirs) {
			if (!d.isDirectory() || d.isSymbolicLink()) continue;
			const candidate = join(root, d.name, target);
			if (isPathInsideRoot(candidate, root, false)) {
				return { path: candidate, root };
			}
		}
	} catch {
		return null;
	}
	return null;
}

function findCodexTranscript(home: string, sessionId: string): { path: string; root: string } | null {
	const cleanId = sessionId.startsWith("codex:") ? sessionId.slice(6) : sessionId;
	if (!SAFE_COMPONENT_RE.test(cleanId) || cleanId.includes("..")) return null;
	const root = join(home, ".codex", "sessions");
	if (!existsSync(root)) return null;
	const suffix = `${cleanId}.jsonl`;
	try {
		const topEntries = readdirSync(root, { withFileTypes: true });
		for (const e of topEntries) {
			if (e.isFile() && !e.isSymbolicLink() && (e.name === suffix || e.name.endsWith(`-${suffix}`))) {
				const candidate = join(root, e.name);
				if (isPathInsideRoot(candidate, root, false)) return { path: candidate, root };
			}
		}
		const years = topEntries
			.filter((e) => e.isDirectory() && !e.isSymbolicLink() && /^\d{4}$/.test(e.name))
			.map((e) => e.name)
			.sort()
			.reverse();
		let scannedDays = 0;
		for (const y of years) {
			const yDir = join(root, y);
			const months = readdirSync(yDir, { withFileTypes: true })
				.filter((e) => e.isDirectory() && !e.isSymbolicLink() && /^\d{2}$/.test(e.name))
				.map((e) => e.name)
				.sort()
				.reverse();
			for (const m of months) {
				const mDir = join(yDir, m);
				const days = readdirSync(mDir, { withFileTypes: true })
					.filter((e) => e.isDirectory() && !e.isSymbolicLink() && /^\d{2}$/.test(e.name))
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
							const candidate = join(dDir, f);
							if (isPathInsideRoot(candidate, root, false)) return { path: candidate, root };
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

const RECOGNIZED_CONTENT_BLOCK_TYPES = new Set([
	"text",
	"thinking",
	"reasoning",
	"thought",
	"tool_use",
	"toolCall",
	"tool_result",
	"toolResult",
	"image",
	"input_text",
	"output_text",
]);

function isRecognizedContentBlock(val: unknown): val is Record<string, unknown> {
	if (!val || typeof val !== "object" || Array.isArray(val)) return false;
	const rec = val as Record<string, unknown>;
	return typeof rec.type === "string" && RECOGNIZED_CONTENT_BLOCK_TYPES.has(rec.type);
}

function normalizeFsPath(raw: string | null | undefined): string {
	if (!raw || typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	let candidate = trimmed;
	try {
		if (existsSync(trimmed)) candidate = realpathSync(trimmed);
	} catch {
		// keep raw path if not resolvable
	}
	return candidate.replace(/\\/g, "/").replace(/\/+$/, "");
}

function parseIsoMs(val: string | number | null | undefined): number {
	if (typeof val === "number" && Number.isFinite(val) && val > 0) {
		return val < 1e12 ? val * 1000 : val;
	}
	if (typeof val === "string" && val.trim()) {
		const ms = Date.parse(val);
		if (Number.isFinite(ms)) return ms;
	}
	return 0;
}

function extractNativeIdFromMeta(meta: Record<string, unknown> | null | undefined, keys: string[]): string | null {
	if (!meta || typeof meta !== "object") return null;
	for (const k of keys) {
		const val = meta[k];
		if (typeof val === "string") {
			const trimmed = val.trim();
			if (SAFE_COMPONENT_RE.test(trimmed) && !trimmed.includes("..")) return trimmed;
		}
	}
	return null;
}

function pickBestCandidateByTime<T extends { createdMs: number; updatedMs: number }>(
	candidates: T[],
	session: TranscriptSessionInput,
): T | null {
	if (candidates.length === 0) return null;
	const startMs = parseIsoMs(session.started_at);
	const lastMs = parseIsoMs(session.last_seen);
	const refMs = lastMs || startMs;
	const ranked = [...candidates].sort((a, b) => {
		const aEnd = a.updatedMs || a.createdMs;
		const bEnd = b.updatedMs || b.createdMs;
		if (startMs > 0 && lastMs > 0) {
			const aOverlaps = aEnd >= startMs - 120_000 && (a.createdMs || aEnd) <= lastMs + 120_000;
			const bOverlaps = bEnd >= startMs - 120_000 && (b.createdMs || bEnd) <= lastMs + 120_000;
			if (aOverlaps !== bOverlaps) return aOverlaps ? -1 : 1;
		}
		if (refMs > 0 && aEnd > 0 && bEnd > 0) {
			const aDiff = Math.abs(aEnd - refMs);
			const bDiff = Math.abs(bEnd - refMs);
			if (aDiff !== bDiff) return aDiff - bDiff;
		}
		return bEnd - aEnd;
	});
	return ranked[0] ?? null;
}

function isOpenCodeSession(session: TranscriptSessionInput): boolean {
	const agent = (session.agent ?? "").toLowerCase();
	return agent === "opencode" || session.id.startsWith("opencode:") || session.id.startsWith("ses_");
}

function isT3CodeSession(session: TranscriptSessionInput): boolean {
	const agent = (session.agent ?? "").toLowerCase();
	return agent === "t3-code" || agent === "t3code" || session.id.startsWith("t3-code:");
}

function resolveOpenCodeSessionIdsFromStorage(home: string, session: TranscriptSessionInput): string[] {
	const out: string[] = [];
	const pushId = (id: string | null) => {
		if (id && SAFE_COMPONENT_RE.test(id) && !id.includes("..") && !out.includes(id)) {
			out.push(id);
		}
	};

	pushId(extractNativeIdFromMeta(session.meta, ["opencode_session_id", "native_session_id", "session_id"]));
	const stripped = session.id.startsWith("opencode:") ? session.id.slice(9) : session.id;
	pushId(stripped);

	// Only allow directory-based lookup when the session actually belongs to OpenCode
	// (prevents a Codex/Claude/omp session with no log from picking up an old OpenCode chat in the same cwd).
	if (!isOpenCodeSession(session)) return out;

	// Standard MCP registration uses `opencode:<host>:<pid>:<tag>` — resolve native `ses_*` via exact `cwd` match
	const targetCwd = normalizeFsPath(session.cwd);
	if (!targetCwd) return out;

	const sessionRoot = join(home, ".local", "share", "opencode", "storage", "session");
	if (!existsSync(sessionRoot)) return out;

	const matches: Array<{ id: string; createdMs: number; updatedMs: number }> = [];
	try {
		const projDirs = readdirSync(sessionRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.isSymbolicLink())
			.slice(0, 40);
		let scannedFiles = 0;
		for (const pd of projDirs) {
			if (scannedFiles >= 120) break;
			const pDir = join(sessionRoot, pd.name);
			if (!isPathInsideRoot(pDir, sessionRoot, true)) continue;
			let files: string[];
			try {
				files = readdirSync(pDir)
					.filter((f) => f.endsWith(".json"))
					.sort()
					.reverse();
			} catch {
				continue;
			}
			for (const f of files) {
				if (++scannedFiles > 120) break;
				const rec = readBoundedJsonFile(join(pDir, f), pDir, 32 * 1024);
				if (!rec) continue;
				const dirRaw = typeof rec.directory === "string" ? rec.directory : typeof rec.cwd === "string" ? rec.cwd : "";
				if (!dirRaw || normalizeFsPath(dirRaw) !== targetCwd) continue;
				const id = typeof rec.id === "string" ? rec.id.trim() : f.slice(0, -5);
				if (!SAFE_COMPONENT_RE.test(id) || id.includes("..")) continue;
				const timeObj = rec.time && typeof rec.time === "object" ? (rec.time as Record<string, unknown>) : null;
				matches.push({
					id,
					createdMs: parseIsoMs(timeObj?.created as number | string | undefined),
					updatedMs: parseIsoMs((timeObj?.updated ?? timeObj?.created) as number | string | undefined),
				});
			}
		}
	} catch {
		return out;
	}

	const best = pickBestCandidateByTime(matches, session);
	if (best) pushId(best.id);
	return out;
}

function findOpenCodeStorageDir(
	home: string,
	session: TranscriptSessionInput,
): { msgDir: string; partRoot: string; cleanId: string } | null {
	const storageRoot = join(home, ".local", "share", "opencode", "storage");
	const msgRoot = join(storageRoot, "message");
	for (const candidateId of resolveOpenCodeSessionIdsFromStorage(home, session)) {
		const msgDir = join(msgRoot, candidateId);
		if (isPathInsideRoot(msgDir, msgRoot, true)) {
			return { msgDir, partRoot: join(storageRoot, "part"), cleanId: candidateId };
		}
	}
	return null;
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
): { turns: TranscriptTurn[]; truncated: boolean; statTargets: string[] } {
	let files: string[];
	try {
		files = readdirSync(loc.msgDir)
			.filter((f) => f.endsWith(".json"))
			.sort();
	} catch {
		return { turns: [], truncated: false, statTargets: [loc.msgDir] };
	}
	if (files.length === 0) return { turns: [], truncated: false, statTargets: [loc.msgDir] };

	// Cap synchronous file reads to a bounded tail window (filenames are monotonic `msg_*`)
	const scanCap = Math.max(maxMsgs * 3, 60);
	const filesTruncated = files.length > scanCap;
	const candidateFiles = filesTruncated ? files.slice(files.length - scanCap) : files;

	const msgs: Array<{ id: string; filePath: string; role: TranscriptRole; created: number; ts: string | null }> = [];
	for (const f of candidateFiles) {
		const filePath = join(loc.msgDir, f);
		const raw = readBoundedJsonFile(filePath, loc.msgDir, MAX_OPENCODE_MSG_BYTES);
		if (!raw) continue;
		const role = raw.role;
		if (role !== "user" && role !== "assistant") continue;
		const rawId = typeof raw.id === "string" ? raw.id.trim() : f.slice(0, -5);
		// Strictly validate message id before joining into `part/<id>` (prevents path traversal)
		if (!SAFE_COMPONENT_RE.test(rawId) || rawId.includes("..")) continue;
		const timeObj = raw.time && typeof raw.time === "object" ? (raw.time as Record<string, unknown>) : null;
		const created = typeof timeObj?.created === "number" ? timeObj.created : 0;
		msgs.push({ id: rawId, filePath, role, created, ts: toIsoTs(timeObj?.created ?? raw.created_at) });
	}
	msgs.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
	const truncated = filesTruncated || msgs.length > maxMsgs;
	const windowMsgs = msgs.length > maxMsgs ? msgs.slice(msgs.length - maxMsgs) : msgs;

	const turns: InternalTurn[] = [];
	const trackedStatSet = new Set<string>([loc.msgDir]);
	const recentMsgStart = Math.max(0, windowMsgs.length - 2);
	for (let mi = 0; mi < windowMsgs.length; mi++) {
		const m = windowMsgs[mi]!;
		const trackFiles = mi >= recentMsgStart;
		if (trackFiles) trackedStatSet.add(m.filePath);
		const pDir = join(loc.partRoot, m.id);
		const texts: string[] = [];
		const toolCalls: TranscriptToolCall[] = [];
		if (isPathInsideRoot(pDir, loc.partRoot, true)) {
			if (trackFiles) trackedStatSet.add(pDir);
			let pFiles: string[];
			try {
				pFiles = readdirSync(pDir)
					.filter((f) => f.endsWith(".json"))
					.sort()
					.slice(0, MAX_OPENCODE_PARTS_PER_MSG);
			} catch {
				pFiles = [];
			}
			for (const pf of pFiles) {
				const partPath = join(pDir, pf);
				// Track individual part files for the newest messages so in-place part rewrites bust cache!
				if (trackFiles && trackedStatSet.size < 20) trackedStatSet.add(partPath);
				const part = readBoundedJsonFile(partPath, pDir, MAX_OPENCODE_PART_BYTES);
				if (!part) continue;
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
			}
		}
		const text = cleanHarnessText(texts.join("\n\n"), m.role);
		if (!text && toolCalls.length === 0) continue;
		turns.push(makeInternalTurn(m.role, m.ts, text, toolCalls));
	}
	return { turns: mergeAdjacentAssistantTurns(turns), truncated, statTargets: [...trackedStatSet] };
}

function readOpenCodeSqliteTurns(
	home: string,
	session: TranscriptSessionInput,
	maxMsgs: number,
): { turns: TranscriptTurn[]; truncated: boolean; dbPath: string } | null {
	const root = join(home, ".local", "share", "opencode");
	const dbPath = join(root, "opencode.db");
	const db = openSqliteReadOnly(dbPath, root);
	if (!db) return null;
	try {
		const candidateIds: string[] = [];
		const pushId = (id: string | null) => {
			if (id && SAFE_COMPONENT_RE.test(id) && !id.includes("..") && !candidateIds.includes(id)) {
				candidateIds.push(id);
			}
		};
		pushId(extractNativeIdFromMeta(session.meta, ["opencode_session_id", "native_session_id", "session_id"]));
		const stripped = session.id.startsWith("opencode:") ? session.id.slice(9) : session.id;
		pushId(stripped);

		// Fallback for standard MCP IDs (`opencode:<host>:<pid>:<tag>`): resolve via `session` table matching exact `cwd`
		// strictly when the session actually belongs to OpenCode.
		const targetCwd = isOpenCodeSession(session) ? normalizeFsPath(session.cwd) : "";
		if (targetCwd) {
			try {
				const tables = db
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all()
					.map((r) => String(r.name ?? ""));
				if (tables.includes("session")) {
					const sCols = db
						.prepare("PRAGMA table_info(session)")
						.all()
						.map((r) => String(r.name ?? ""));
					const dirCol = sCols.includes("directory") ? "directory" : sCols.includes("cwd") ? "cwd" : null;
					if (dirCol && sCols.includes("id")) {
						const orderCol = sCols.includes("time_updated")
							? "time_updated"
							: sCols.includes("time_created")
								? "time_created"
								: "rowid";
						const sRows = db
							.prepare(
								`SELECT id, ${dirCol} AS dir${sCols.includes("time_created") ? ", time_created" : ""}${sCols.includes("time_updated") ? ", time_updated" : ""} FROM session ORDER BY ${orderCol} DESC LIMIT 40`,
							)
							.all();
						const matches: Array<{ id: string; createdMs: number; updatedMs: number }> = [];
						for (const r of sRows) {
							if (typeof r.id !== "string" || typeof r.dir !== "string") continue;
							if (normalizeFsPath(r.dir) !== targetCwd) continue;
							matches.push({
								id: r.id.trim(),
								createdMs: parseIsoMs(r.time_created as number | string | undefined),
								updatedMs: parseIsoMs((r.time_updated ?? r.time_created) as number | string | undefined),
							});
						}
						const best = pickBestCandidateByTime(matches, session);
						if (best) pushId(best.id);
					}
				}
			} catch {
				// ignore schema variations
			}
		}

		for (const cleanId of candidateIds) {
			const msgRows = db
				.prepare("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT ?")
				.all(cleanId, maxMsgs + 1);
			if (msgRows.length === 0) continue;
			const truncated = msgRows.length > maxMsgs;
			const recent = (truncated ? msgRows.slice(0, maxMsgs) : msgRows).reverse();

			const turns: InternalTurn[] = [];
			const partStmt = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY id ASC LIMIT ?");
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
				for (const pr of partStmt.all(msgId, MAX_OPENCODE_PARTS_PER_MSG)) {
					if (typeof pr.data !== "string" || pr.data.length > MAX_OPENCODE_PART_BYTES) continue;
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
				turns.push(makeInternalTurn(role, toIsoTs(row.time_created), text, toolCalls));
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

function resolveT3CodeThreadIds(
	db: SqliteRoDb,
	tables: string[],
	session: TranscriptSessionInput,
): string[] {
	const out: string[] = [];
	const pushId = (id: string | null) => {
		if (id && SAFE_COMPONENT_RE.test(id) && !id.includes("..") && !out.includes(id)) {
			out.push(id);
		}
	};

	pushId(extractNativeIdFromMeta(session.meta, ["thread_id", "t3_thread_id", "native_session_id", "session_id"]));
	const stripped = session.id.startsWith("t3-code:") ? session.id.slice(8) : session.id;
	pushId(stripped);

	// Only allow directory-based lookup when the session actually belongs to T3 Code
	// (prevents other harnesses with no local log from receiving a T3 Code thread in the same cwd).
	if (!isT3CodeSession(session)) return out;

	// Standard MCP registration uses `t3-code:<host>:<pid>:<tag>` — resolve native thread ID via exact `cwd`
	const targetCwd = normalizeFsPath(session.cwd);
	if (!targetCwd) return out;

	const projectCwdById = new Map<string, string>();
	for (const projTbl of ["projection_projects", "projects"].filter((t) => tables.includes(t))) {
		try {
			const cols = db
				.prepare(`PRAGMA table_info(${projTbl})`)
				.all()
				.map((r) => String(r.name ?? ""));
			const pidCol = cols.includes("project_id") ? "project_id" : cols.includes("id") ? "id" : null;
			const pathCol =
				cols.find((c) => ["workspace_root", "workspace_path", "path", "cwd", "directory"].includes(c)) ?? null;
			if (!pidCol || !pathCol) continue;
			for (const r of db.prepare(`SELECT ${pidCol} AS pid, ${pathCol} AS p FROM ${projTbl} LIMIT 100`).all()) {
				if (typeof r.pid === "string" && typeof r.p === "string") {
					projectCwdById.set(r.pid, normalizeFsPath(r.p));
				}
			}
		} catch {
			// ignore
		}
	}

	const matches: Array<{ id: string; createdMs: number; updatedMs: number }> = [];
	for (const thrTbl of ["projection_threads", "threads"].filter((t) => tables.includes(t))) {
		try {
			const cols = db
				.prepare(`PRAGMA table_info(${thrTbl})`)
				.all()
				.map((r) => String(r.name ?? ""));
			const idCol = cols.includes("thread_id") ? "thread_id" : cols.includes("id") ? "id" : null;
			if (!idCol) continue;
			const pathCols = cols.filter((c) =>
				["worktree_path", "workspace_path", "workspace_root", "cwd", "directory", "path"].includes(c),
			);
			const projCol = cols.includes("project_id") ? "project_id" : null;
			if (pathCols.length === 0 && (!projCol || projectCwdById.size === 0)) continue;
			const createdCol = cols.includes("created_at") ? "created_at" : null;
			const updatedCol = cols.includes("updated_at") ? "updated_at" : createdCol;
			const selectCols = [
				`${idCol} AS tid`,
				...pathCols,
				...(projCol ? [projCol] : []),
				...(createdCol ? [`${createdCol} AS c_at`] : []),
				...(updatedCol ? [`${updatedCol} AS u_at`] : []),
			];
			const orderCol = updatedCol ?? "rowid";
			const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM ${thrTbl} ORDER BY ${orderCol} DESC LIMIT 60`).all();
			for (const r of rows) {
				if (typeof r.tid !== "string") continue;
				const directHit = pathCols.some((c) => typeof r[c] === "string" && normalizeFsPath(String(r[c])) === targetCwd);
				const projHit =
					!directHit &&
					projCol &&
					typeof r[projCol] === "string" &&
					projectCwdById.get(String(r[projCol])) === targetCwd;
				if (!directHit && !projHit) continue;
				matches.push({
					id: r.tid.trim(),
					createdMs: parseIsoMs(r.c_at as string | number | undefined),
					updatedMs: parseIsoMs((r.u_at ?? r.c_at) as string | number | undefined),
				});
			}
		} catch {
			// ignore
		}
	}

	const best = pickBestCandidateByTime(matches, session);
	if (best) pushId(best.id);
	return out;
}

function readT3CodeSqliteTurns(
	t3Home: string,
	session: TranscriptSessionInput,
	maxMsgs: number,
): { turns: TranscriptTurn[]; truncated: boolean; dbPath: string } | null {
	const root = join(t3Home, "userdata");
	const dbCandidates = [join(root, "statev2.sqlite"), join(root, "state.sqlite")];
	const dbPath = dbCandidates.find((p) => existsSync(p));
	if (!dbPath) return null;
	const db = openSqliteReadOnly(dbPath, root);
	if (!db) return null;
	try {
		const tables = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((r) => String(r.name ?? ""));
		const threadIds = resolveT3CodeThreadIds(db, tables, session);
		if (threadIds.length === 0) return null;

		const candidateTables = ["projection_thread_messages", "thread_messages", "messages"].filter((t) =>
			tables.includes(t),
		);
		for (const cleanId of threadIds) {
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
				const turns: InternalTurn[] = [];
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
								if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isRecognizedContentBlock)) {
									// Recognized LLM content-block array: never fall back to raw JSON (excludes thinking/tool_result blocks)
									const extracted = extractOmpOrClaudeContent(parsed, new Map());
									textRaw = extracted.text;
									toolCalls.push(...extracted.toolCalls);
								} else if (isRecognizedContentBlock(parsed)) {
									const blkType = String(parsed.type);
									if (blkType !== "thinking" && blkType !== "reasoning" && blkType !== "thought") {
										if (typeof parsed.text === "string") textRaw = parsed.text;
										else if (blkType === "toolCall" || blkType === "tool_use") {
											const extracted = extractOmpOrClaudeContent([parsed], new Map());
											textRaw = extracted.text;
											toolCalls.push(...extracted.toolCalls);
										}
									}
								} else if (
									parsed &&
									typeof parsed === "object" &&
									!Array.isArray(parsed) &&
									Array.isArray((parsed as Record<string, unknown>).content) &&
									((parsed as Record<string, unknown>).content as unknown[]).length > 0 &&
									((parsed as Record<string, unknown>).content as unknown[]).every(isRecognizedContentBlock)
								) {
									const extracted = extractOmpOrClaudeContent((parsed as Record<string, unknown>).content, new Map());
									textRaw = extracted.text;
									toolCalls.push(...extracted.toolCalls);
								} else {
									// Ordinary JSON payload (e.g. `{"ok":true}` or `[1,2,3]`): preserve verbatim!
									textRaw = trimmed;
								}
							} catch {
								textRaw = trimmed;
							}
						} else {
							textRaw = trimmed;
						}
					}
					const text = cleanHarnessText(textRaw, role);
					if (!text && toolCalls.length === 0) continue;
					turns.push(makeInternalTurn(role, toIsoTs(r.ts), text, toolCalls));
				}
				return { turns: mergeAdjacentAssistantTurns(turns), truncated, dbPath };
			}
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
	session: TranscriptSessionInput,
	home: string,
	t3Home: string,
	limit: number,
	tailBytes: number,
): { harness: TranscriptHarness; turns: TranscriptTurn[]; truncated: boolean; statTargets: string[] } | null {
	for (const candidate of candidateHarnessOrder(session)) {
		if (candidate === "omp") {
			const found = findOmpTranscript(home, session.id);
			if (!found) continue;
			const { lines, truncated } = readTailLines(found.path, found.root, tailBytes);
			return { harness: "omp", turns: parseOmpOrClaudeLines(lines), truncated, statTargets: [found.path] };
		}
		if (candidate === "claude") {
			const found = findClaudeTranscript(home, session.id);
			if (!found) continue;
			const { lines, truncated } = readTailLines(found.path, found.root, tailBytes);
			return { harness: "claude", turns: parseOmpOrClaudeLines(lines), truncated, statTargets: [found.path] };
		}
		if (candidate === "agy") {
			const found = findAgyTranscript(home, session.id);
			if (!found) continue;
			const { lines, truncated } = readTailLines(found.path, found.root, tailBytes);
			return { harness: "agy", turns: parseAgyLines(lines), truncated, statTargets: [found.path] };
		}
		if (candidate === "codex") {
			const found = findCodexTranscript(home, session.id);
			if (!found) continue;
			const { lines, truncated } = readTailLines(found.path, found.root, tailBytes);
			return { harness: "codex", turns: parseCodexLines(lines), truncated, statTargets: [found.path] };
		}
		if (candidate === "opencode") {
			const loc = findOpenCodeStorageDir(home, session);
			if (loc) {
				const res = readOpenCodeStorageTurns(loc, Math.max(limit * 3, 24));
				return { harness: "opencode", turns: res.turns, truncated: res.truncated, statTargets: res.statTargets };
			}
			const sqlRes = readOpenCodeSqliteTurns(home, session, Math.max(limit * 2, 24));
			if (sqlRes) {
				return {
					harness: "opencode",
					turns: sqlRes.turns,
					truncated: sqlRes.truncated,
					statTargets: [sqlRes.dbPath, `${sqlRes.dbPath}-wal`],
				};
			}
		}
		if (candidate === "t3-code") {
			const t3Res = readT3CodeSqliteTurns(t3Home, session, Math.max(limit * 2, 24));
			if (t3Res) {
				return {
					harness: "t3-code",
					turns: t3Res.turns,
					truncated: t3Res.truncated,
					statTargets: [t3Res.dbPath, `${t3Res.dbPath}-wal`],
				};
			}
		}
	}
	return null;
}

export function readLocalSessionTranscript(
	session: TranscriptSessionInput,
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
	statTargets: string[];
	sig: string;
	preview: TranscriptPreview | null;
}

const previewCache = new Map<string, PreviewCacheEntry>();

export function clearTranscriptPreviewCache(): void {
	previewCache.clear();
}

function computeTargetsSignature(targets: string[]): string | null {
	if (targets.length === 0) return null;
	const parts: string[] = [];
	let anyExists = false;
	for (const t of targets) {
		try {
			const st = statSync(t);
			anyExists = true;
			parts.push(`${st.mtimeMs}:${st.size}`);
		} catch {
			parts.push("missing");
		}
	}
	return anyExists ? parts.join("|") : null;
}

function buildPreviewFromLoaded(loaded: {
	harness: TranscriptHarness;
	turns: TranscriptTurn[];
}): TranscriptPreview | null {
	if (loaded.turns.length === 0) return null;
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
	sessions: TranscriptSessionInput[],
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
		const cacheKey = `${home}::${t3Home}::${s.id}`;
		const cached = previewCache.get(cacheKey);
		if (cached) {
			const sig = computeTargetsSignature(cached.statTargets);
			if (sig !== null && sig === cached.sig) {
				if (cached.preview) out[s.id] = cached.preview;
				continue;
			}
		}

		const loaded = readChronologicalTurnsForSession(s, home, t3Home, 8, PREVIEW_TAIL_BYTES);
		const preview = loaded ? buildPreviewFromLoaded(loaded) : null;
		if (loaded) {
			const sig = computeTargetsSignature(loaded.statTargets);
			if (sig !== null) {
				if (previewCache.size >= MAX_CACHE_ENTRIES) {
					const oldestKey = previewCache.keys().next().value;
					if (oldestKey !== undefined) previewCache.delete(oldestKey);
				}
				previewCache.set(cacheKey, { statTargets: loaded.statTargets, sig, preview });
			}
		}
		if (preview) out[s.id] = preview;
	}

	return out;
}
