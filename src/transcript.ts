/**
 * Bounded, read-only local transcript reader for `peer-bus ui`.
 *
 * Reads ONLY the tail (<= 512 KB) of local harness `.jsonl` files for sessions
 * running on the same host (`omp`, `agy`, `claude`), returning clean `user` and
 * `assistant` text turns without touching the database or leaking raw tool dumps.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type TranscriptRole = "user" | "assistant";

export interface TranscriptTurn {
	role: TranscriptRole;
	ts: string | null;
	text: string;
	tools?: string[];
}

export interface TranscriptResult {
	available: boolean;
	harness: string | null;
	reason?: "remote_host" | "invalid_id" | "not_found";
	turns: TranscriptTurn[];
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9:_-]{4,128}$/;
const MAX_TAIL_BYTES = 512 * 1024;
const MAX_TURN_CHARS = 2000;
const DEFAULT_LIMIT = 16;
const MAX_LIMIT = 40;

function readTailLines(filePath: string, maxBytes = MAX_TAIL_BYTES): string[] {
	let fd: number | null = null;
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0) return [];
		const start = Math.max(0, st.size - maxBytes);
		const len = st.size - start;
		const buf = Buffer.allocUnsafe(len);
		fd = openSync(filePath, "r");
		const bytesRead = readSync(fd, buf, 0, len, start);
		const chunk = buf.subarray(0, bytesRead).toString("utf8");
		const lines = chunk.split("\n");
		// If we started mid-file, drop the likely truncated first line.
		if (start > 0 && lines.length > 0) lines.shift();
		return lines;
	} catch {
		return [];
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

function clipText(raw: string): string {
	const cleaned = raw.trim();
	if (cleaned.length <= MAX_TURN_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_TURN_CHARS - 1)}…`;
}

function extractContentBlocks(content: unknown): { text: string; tools: string[] } {
	if (typeof content === "string") {
		return { text: content.trim(), tools: [] };
	}
	if (!Array.isArray(content)) return { text: "", tools: [] };
	const texts: string[] = [];
	const tools: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			texts.push(rec.text.trim());
		} else if ((rec.type === "toolCall" || rec.type === "tool_use") && typeof rec.name === "string" && rec.name.trim()) {
			tools.push(rec.name.trim());
		}
	}
	return { text: texts.join("\n\n").trim(), tools };
}

function parseOmpOrClaudeLine(raw: Record<string, unknown>): TranscriptTurn | null {
	// omp: { type: "message", timestamp, message: { role: "user"|"assistant", content } }
	// claude: { type: "user"|"assistant", timestamp, message: { role: "user"|"assistant", content } }
	const msg = raw.message && typeof raw.message === "object" ? (raw.message as Record<string, unknown>) : null;
	if (!msg) return null;
	const role = msg.role;
	if (role !== "user" && role !== "assistant") return null;
	const { text, tools } = extractContentBlocks(msg.content);
	if (!text && tools.length === 0) return null;
	const ts = typeof raw.timestamp === "string" ? raw.timestamp : typeof msg.timestamp === "string" ? msg.timestamp : null;
	const body = text ? clipText(text) : `Used tools: ${[...new Set(tools)].slice(0, 6).join(", ")}`;
	return {
		role,
		ts,
		text: body,
		...(tools.length > 0 ? { tools: [...new Set(tools)].slice(0, 8) } : {}),
	};
}

function parseAgyLine(raw: Record<string, unknown>): TranscriptTurn | null {
	const type = raw.type;
	const ts = typeof raw.created_at === "string" ? raw.created_at : null;
	if (type === "USER_INPUT") {
		const content = typeof raw.content === "string" ? raw.content.trim() : "";
		if (!content) return null;
		return { role: "user", ts, text: clipText(content) };
	}
	if (type === "PLANNER_RESPONSE") {
		const content = typeof raw.content === "string" ? raw.content.trim() : "";
		const tools: string[] = [];
		if (Array.isArray(raw.tool_calls)) {
			for (const tc of raw.tool_calls) {
				if (tc && typeof tc === "object" && typeof (tc as Record<string, unknown>).name === "string") {
					tools.push(String((tc as Record<string, unknown>).name));
				}
			}
		}
		if (!content && tools.length === 0) return null;
		const body = content ? clipText(content) : `Used tools: ${[...new Set(tools)].slice(0, 6).join(", ")}`;
		return {
			role: "assistant",
			ts,
			text: body,
			...(tools.length > 0 ? { tools: [...new Set(tools)].slice(0, 8) } : {}),
		};
	}
	return null;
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
	if (!/^[a-zA-Z0-9_-]{8,128}$/.test(convId)) return null;
	const p = join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
	return existsSync(p) ? p : null;
}

function findClaudeTranscript(home: string, sessionId: string): string | null {
	const cleanId = sessionId.startsWith("claude:") ? sessionId.slice(7) : sessionId;
	if (!/^[a-zA-Z0-9_-]{4,128}$/.test(cleanId)) return null;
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

export function readLocalSessionTranscript(
	session: { id: string; host: string; agent?: string | null },
	options: { localHost: string; limit?: number; homeDir?: string } = { localHost: "" },
): TranscriptResult {
	if (!SAFE_SESSION_ID_RE.test(session.id)) {
		return { available: false, harness: null, reason: "invalid_id", turns: [] };
	}
	if (options.localHost && session.host && session.host !== options.localHost) {
		return { available: false, harness: null, reason: "remote_host", turns: [] };
	}

	const home = options.homeDir ?? homedir();
	const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? DEFAULT_LIMIT)));
	const agent = (session.agent ?? "").toLowerCase();

	let filePath: string | null = null;
	let harness: "omp" | "agy" | "claude" | null = null;

	const tryOrder: Array<"omp" | "agy" | "claude"> =
		agent === "agy" || session.id.startsWith("agy:")
			? ["agy", "omp", "claude"]
			: agent === "claude" || agent === "claude-code" || session.id.startsWith("claude:")
				? ["claude", "omp", "agy"]
				: ["omp", "claude", "agy"];

	for (const candidate of tryOrder) {
		const found =
			candidate === "omp"
				? findOmpTranscript(home, session.id)
				: candidate === "agy"
					? findAgyTranscript(home, session.id)
					: findClaudeTranscript(home, session.id);
		if (found) {
			filePath = found;
			harness = candidate;
			break;
		}
	}

	if (!filePath || !harness) {
		return { available: false, harness: null, reason: "not_found", turns: [] };
	}

	const lines = readTailLines(filePath);
	const turns: TranscriptTurn[] = [];
	// Scan newest -> oldest so we always return the latest `limit` turns (newest first for immediate mobile/desktop skimming).
	for (let i = lines.length - 1; i >= 0 && turns.length < limit; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		let parsed: Record<string, unknown>;
		try {
			const obj = JSON.parse(line);
			if (!obj || typeof obj !== "object") continue;
			parsed = obj as Record<string, unknown>;
		} catch {
			continue;
		}
		const turn = harness === "agy" ? parseAgyLine(parsed) : parseOmpOrClaudeLine(parsed);
		if (!turn) continue;
		// Collapse consecutive identical tool-only assistant steps so tool loops don't drown out real text turns.
		const prev = turns[turns.length - 1];
		if (prev && prev.role === "assistant" && turn.role === "assistant" && !prev.text.startsWith("Used tools:") && turn.text.startsWith("Used tools:")) {
			continue;
		}
		turns.push(turn);
	}

	return { available: true, harness, turns };
}
