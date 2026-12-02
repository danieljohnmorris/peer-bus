/**
 * Markdown file storage backend for peer-bus.
 *
 * Stores the bus as human-readable Markdown files:
 *   - `messages.md` (or the given `.md` file): append-only message log
 *   - `sessions.md`: live session registry
 *   - `cursors.md`: per-reader high-water marks
 *
 * Uses a lockfile around read-modify-write mutations and atomic rename writes
 * so multiple local agents/CLI processes can safely share the same files.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	KINDS,
	alive,
	pidAlive,
	sleep,
	type BusStats,
	type BusStore,
	type HeartbeatOptions,
	type Identity,
	type Kind,
	type MessageRow,
	type SendResult,
	type SessionRow,
} from "./types.ts";

interface StoredSession {
	id: string;
	name: string;
	host: string;
	agent: string | null;
	cwd: string | null;
	model: string | null;
	label: string | null;
	activity: string | null;
	status: string;
	pid: number | null;
	version: string | null;
	started_at: string;
	last_seen: string;
}

interface StoredCursor {
	reader: string;
	session_id: string;
	last_id: number;
	updated_at: string;
}

const MSG_META_RE = /^<!-- bus:(\{.*\}) -->$/;
const MSG_END = "<!-- /bus -->";
const ESC_END = "<!-- \\/bus -->";

function escapeBody(text: string): string {
	return text
		.split("\n")
		.map((line) => (line.trim() === MSG_END ? ESC_END : line))
		.join("\n");
}

function unescapeBody(lines: string[]): string {
	return lines.map((line) => (line.trim() === ESC_END ? MSG_END : line)).join("\n");
}

function atomicWrite(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, filePath);
}

/** Cooperative lockfile around read-modify-write operations on a file. */
async function withFileLock<T>(filePath: string, fn: () => Promise<T> | T): Promise<T> {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const lockPath = `${filePath}.lock`;
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Reclaim stale locks whose owner died or exceeded 10s.
			let stale = false;
			try {
				const owner = Number(readFileSync(lockPath, "utf8").trim());
				const mtime = statSync(lockPath).mtimeMs;
				if ((owner > 0 && !pidAlive(owner)) || Date.now() - mtime > 10_000) stale = true;
			} catch {
				stale = true;
			}
			if (stale) {
				rmSync(lockPath, { force: true });
				continue;
			}
			if (Date.now() >= deadline) throw new Error(`peer-bus: timed out waiting for lock ${lockPath}`);
			await sleep(15);
		}
	}
	try {
		return await fn();
	} finally {
		rmSync(lockPath, { force: true });
	}
}

function toSessionRow(raw: StoredSession, nowMs = Date.now()): SessionRow {
	const seenMs = Date.parse(raw.last_seen);
	const age_seconds = Number.isFinite(seenMs) ? Math.max(0, Math.floor((nowMs - seenMs) / 1000)) : 0;
	return { ...raw, agent: raw.agent ?? null, age_seconds };
}

function serializeSessions(sessions: StoredSession[]): string {
	const lines: string[] = ["# peer-bus sessions", ""];
	for (const s of sessions) {
		lines.push(`## ${s.name}`);
		lines.push(`<!-- bus:${JSON.stringify(s)} -->`);
		lines.push(`- **id**: \`${s.id}\``);
		if (s.agent) lines.push(`- **harness**: ${s.agent}`);
		lines.push(`- **host**: ${s.host}`);
		lines.push(`- **status**: ${s.status}`);
		if (s.model) lines.push(`- **model**: ${s.model}`);
		if (s.cwd) lines.push(`- **cwd**: \`${s.cwd}\``);
		if (s.label) lines.push(`- **label**: ${s.label}`);
		if (s.activity) lines.push(`- **activity**: ${s.activity}`);
		lines.push(`- **last_seen**: ${s.last_seen}`);
		lines.push("");
	}
	return lines.join("\n");
}

function parseSessions(content: string): StoredSession[] {
	const sessions: StoredSession[] = [];
	for (const line of content.split("\n")) {
		const match = MSG_META_RE.exec(line.trim());
		if (!match) continue;
		try {
			const parsed = JSON.parse(match[1]!) as StoredSession;
			if (parsed && typeof parsed.id === "string") {
				sessions.push({ ...parsed, agent: parsed.agent ?? null });
			}
		} catch {
			// skip malformed metadata line
		}
	}
	return sessions;
}

function serializeMessage(msg: MessageRow): string {
	const meta = {
		id: msg.id,
		ts: msg.ts,
		from_id: msg.from_id,
		from_name: msg.from_name,
		to_id: msg.to_id,
		kind: msg.kind,
		reply_to: msg.reply_to,
		meta: msg.meta,
	};
	const target = msg.to_id ?? "all";
	const reply = msg.reply_to ? ` (reply to #${msg.reply_to})` : "";
	return [
		`## #${msg.id} | ${msg.ts} | ${msg.kind} | ${msg.from_name} -> ${target}${reply}`,
		`<!-- bus:${JSON.stringify(meta)} -->`,
		"",
		escapeBody(msg.text),
		"",
		MSG_END,
		"",
	].join("\n");
}

function serializeMessages(messages: MessageRow[]): string {
	const header = "# peer-bus messages\n\n";
	return header + messages.map(serializeMessage).join("\n");
}

function parseMessages(content: string): MessageRow[] {
	const messages: MessageRow[] = [];
	const lines = content.split("\n");
	let i = 0;
	while (i < lines.length) {
		const match = MSG_META_RE.exec(lines[i]!.trim());
		if (!match) {
			i++;
			continue;
		}
		let header: Omit<MessageRow, "text"> | null = null;
		try {
			header = JSON.parse(match[1]!) as Omit<MessageRow, "text">;
		} catch {
			i++;
			continue;
		}
		i++;
		if (i < lines.length && lines[i] === "") i++;
		const bodyLines: string[] = [];
		while (i < lines.length && lines[i]!.trim() !== MSG_END) {
			bodyLines.push(lines[i]!);
			i++;
		}
		if (i < lines.length && lines[i]!.trim() === MSG_END) i++;
		while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
			bodyLines.pop();
		}
		if (header && typeof header.id === "number") {
			messages.push({
				id: Number(header.id),
				ts: header.ts,
				from_id: header.from_id,
				from_name: header.from_name,
				to_id: header.to_id ?? null,
				kind: header.kind as Kind,
				reply_to: header.reply_to === null || header.reply_to === undefined ? null : Number(header.reply_to),
				meta: header.meta && typeof header.meta === "object" ? header.meta : {},
				text: unescapeBody(bodyLines),
			});
		}
	}
	return messages;
}

function serializeCursors(cursors: StoredCursor[]): string {
	const lines: string[] = ["# peer-bus cursors", ""];
	for (const c of cursors) {
		lines.push(
			`- \`${c.reader}\` / \`${c.session_id}\`: **${c.last_id}** (${c.updated_at}) <!-- bus:${JSON.stringify(c)} -->`,
		);
	}
	lines.push("");
	return lines.join("\n");
}

function parseCursors(content: string): StoredCursor[] {
	const cursors: StoredCursor[] = [];
	const inlineRe = /<!-- bus:(\{.*\}) -->/;
	for (const line of content.split("\n")) {
		const match = inlineRe.exec(line);
		if (!match) continue;
		try {
			const parsed = JSON.parse(match[1]!) as StoredCursor;
			if (parsed && typeof parsed.reader === "string" && typeof parsed.session_id === "string") {
				cursors.push(parsed);
			}
		} catch {
			// skip malformed line
		}
	}
	return cursors;
}

export class MarkdownBusStore implements BusStore {
	readonly kind = "md" as const;
	readonly messagesFile: string;
	readonly sessionsFile: string;
	readonly cursorsFile: string;

	constructor(targetPath: string) {
		if (targetPath.toLowerCase().endsWith(".md")) {
			const dir = dirname(targetPath);
			const stem = basename(targetPath, ".md");
			this.messagesFile = targetPath;
			this.sessionsFile = join(dir, `${stem}.sessions.md`);
			this.cursorsFile = join(dir, `${stem}.cursors.md`);
		} else {
			this.messagesFile = join(targetPath, "messages.md");
			this.sessionsFile = join(targetPath, "sessions.md");
			this.cursorsFile = join(targetPath, "cursors.md");
		}
	}

	async migrate(): Promise<void> {
		if (!existsSync(this.messagesFile)) {
			await withFileLock(this.messagesFile, () => {
				if (!existsSync(this.messagesFile)) atomicWrite(this.messagesFile, serializeMessages([]));
			});
		}
		if (!existsSync(this.sessionsFile)) {
			await withFileLock(this.sessionsFile, () => {
				if (!existsSync(this.sessionsFile)) atomicWrite(this.sessionsFile, serializeSessions([]));
			});
		}
		if (!existsSync(this.cursorsFile)) {
			await withFileLock(this.cursorsFile, () => {
				if (!existsSync(this.cursorsFile)) atomicWrite(this.cursorsFile, serializeCursors([]));
			});
		}
	}

	async close(): Promise<void> {
		// No persistent handles to close.
	}

	private readSessions(): StoredSession[] {
		if (!existsSync(this.sessionsFile)) return [];
		return parseSessions(readFileSync(this.sessionsFile, "utf8"));
	}

	private writeSessions(sessions: StoredSession[]): void {
		atomicWrite(this.sessionsFile, serializeSessions(sessions));
	}

	private readMessages(): MessageRow[] {
		if (!existsSync(this.messagesFile)) return [];
		return parseMessages(readFileSync(this.messagesFile, "utf8"));
	}

	private writeMessages(messages: MessageRow[]): void {
		atomicWrite(this.messagesFile, serializeMessages(messages));
	}

	private readCursors(): StoredCursor[] {
		if (!existsSync(this.cursorsFile)) return [];
		return parseCursors(readFileSync(this.cursorsFile, "utf8"));
	}

	private writeCursors(cursors: StoredCursor[]): void {
		atomicWrite(this.cursorsFile, serializeCursors(cursors));
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		await withFileLock(this.sessionsFile, () => {
			const now = new Date().toISOString();
			const sessions = this.readSessions();
			const idx = sessions.findIndex((s) => s.id === me.id);
			if (idx >= 0) {
				const prev = sessions[idx]!;
				sessions[idx] = {
					id: me.id,
					name: me.name,
					host: me.host,
					agent: me.agent ?? prev.agent ?? null,
					cwd: me.cwd ?? null,
					model: me.model ?? null,
					pid: me.pid ?? null,
					label: options.label ?? prev.label,
					activity: options.activity ?? prev.activity,
					status: options.status ?? prev.status,
					version: options.version ?? prev.version,
					started_at: prev.started_at,
					last_seen: now,
				};
			} else {
				sessions.push({
					id: me.id,
					name: me.name,
					host: me.host,
					agent: me.agent ?? null,
					cwd: me.cwd ?? null,
					model: me.model ?? null,
					pid: me.pid ?? null,
					label: options.label ?? null,
					activity: options.activity ?? null,
					status: options.status ?? "idle",
					version: options.version ?? null,
					started_at: now,
					last_seen: now,
				});
			}
			this.writeSessions(sessions);
		});
	}

	async setStatus(id: string, status: string): Promise<void> {
		await withFileLock(this.sessionsFile, () => {
			const sessions = this.readSessions();
			const target = sessions.find((s) => s.id === id);
			if (!target) return;
			target.status = status;
			target.last_seen = new Date().toISOString();
			this.writeSessions(sessions);
		});
	}

	async listSessions(limit = 40): Promise<SessionRow[]> {
		const now = Date.now();
		return this.readSessions()
			.sort((a, b) => b.last_seen.localeCompare(a.last_seen))
			.slice(0, limit)
			.map((row) => toSessionRow(row, now))
			.filter(alive);
	}

	async findSessions(reference: string): Promise<SessionRow[]> {
		const ref = reference.trim();
		if (!ref) return [];
		const now = Date.now();
		const lower = ref.toLowerCase();
		const hostRef = /^host:(.+)$/i.exec(ref);
		const sessions = this.readSessions();
		let matched: StoredSession[];
		if (hostRef) {
			const h = hostRef[1]!.toLowerCase();
			matched = sessions
				.filter((s) => s.host.toLowerCase() === h)
				.sort((a, b) => b.last_seen.localeCompare(a.last_seen));
		} else {
			matched = sessions
				.filter((s) => s.id === ref || s.name.toLowerCase() === lower || s.name.toLowerCase().startsWith(lower))
				.sort((a, b) => {
					const aId = a.id === ref ? 1 : 0;
					const bId = b.id === ref ? 1 : 0;
					if (aId !== bId) return bId - aId;
					const aName = a.name.toLowerCase() === lower ? 1 : 0;
					const bName = b.name.toLowerCase() === lower ? 1 : 0;
					if (aName !== bName) return bName - aName;
					return b.last_seen.localeCompare(a.last_seen);
				})
				.slice(0, 5);
		}
		return matched.map((row) => toSessionRow(row, now)).filter(alive);
	}

	async lastCounterpart(meId: string): Promise<{ id: string; name: string } | null> {
		const messages = this.readMessages();
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			if (m.from_id !== meId && (m.to_id === null || m.to_id === meId)) {
				return { id: m.from_id, name: m.from_name };
			}
		}
		return null;
	}

	private findParticipant(ref: string): { id: string; name: string; host: string } | null {
		const lower = ref.toLowerCase();
		const messages = this.readMessages();
		const sessions = this.readSessions();
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			if (m.from_id === ref || m.from_name.toLowerCase() === lower) {
				const s = sessions.find((row) => row.id === m.from_id);
				return { id: m.from_id, name: m.from_name, host: s?.host ?? "" };
			}
		}
		return null;
	}

	async send(
		me: { id: string; name: string },
		to: string,
		kind: Kind,
		text: string,
		options: { replyTo?: number | null; meta?: Record<string, unknown> } = {},
	): Promise<SendResult> {
		if (!KINDS.includes(kind)) throw new Error(`peer-bus: unknown kind '${kind}' (use ${KINDS.join(", ")})`);
		const body = text?.trim();
		if (!body) throw new Error("peer-bus: empty message");

		let target: string | null = null;
		let recipients: { id: string; name: string; host: string }[] = [];
		const ref = (to ?? "").trim();

		if (!ref) {
			throw new Error("peer-bus: send needs a recipient — a session name or id, 'host:<host>', or 'all' to broadcast");
		}
		if (/^(all|broadcast|\*)$/i.test(ref)) {
			const now = Date.now();
			recipients = this.readSessions()
				.filter((s) => s.id !== me.id)
				.map((s) => toSessionRow(s, now))
				.filter(alive)
				.map((s) => ({ id: s.id, name: s.name, host: s.host }));
		} else if (/^last$/i.test(ref)) {
			const other = await this.lastCounterpart(me.id);
			if (!other) throw new Error("peer-bus: no previous counterpart to reply to");
			target = other.id;
			recipients = [{ id: other.id, name: other.name, host: "" }];
		} else {
			const matches = await this.findSessions(ref);
			const exact = matches.filter((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase());
			if (exact.length !== 1 && matches.length > 1) {
				throw new Error(
					`peer-bus: '${ref}' is ambiguous: ${matches.map((s) => `${s.name} (${s.id.slice(0, 8)})`).join(", ")}`,
				);
			}
			const chosen = exact[0] ?? matches[0];
			if (chosen) {
				target = chosen.id;
				recipients = [{ id: chosen.id, name: chosen.name, host: chosen.host }];
			} else {
				const participant = this.findParticipant(ref);
				if (!participant) {
					const roster = await this.listSessions(10);
					throw new Error(
						`peer-bus: no session matches '${ref}'. Roster: ${roster.map((s) => s.name).join(", ") || "(empty)"}`,
					);
				}
				target = participant.id;
				recipients = [participant];
			}
		}

		return await withFileLock(this.messagesFile, () => {
			const messages = this.readMessages();
			const nextId = messages.reduce((max, m) => Math.max(max, m.id), 0) + 1;
			const row: MessageRow = {
				id: nextId,
				ts: new Date().toISOString(),
				from_id: me.id,
				from_name: me.name,
				to_id: target,
				kind,
				text: body,
				reply_to: options.replyTo ?? null,
				meta: options.meta ?? {},
			};
			messages.push(row);
			this.writeMessages(messages);
			return { id: nextId, broadcast: target === null, recipients };
		});
	}

	async poll(
		reader: string,
		sessionId: string,
		limit = 25,
		options: { all?: boolean } = {},
	): Promise<MessageRow[]> {
		return await withFileLock(this.cursorsFile, () => {
			const cursors = this.readCursors();
			const cursor = cursors.find((c) => c.reader === reader && c.session_id === sessionId);
			const last = cursor?.last_id ?? 0;
			const rows = this.readMessages()
				.filter((m) => m.id > last)
				.sort((a, b) => a.id - b.id)
				.slice(0, limit);
			const newest = rows.length ? rows[rows.length - 1]!.id : last;
			if (newest > last) {
				const now = new Date().toISOString();
				if (cursor) {
					cursor.last_id = newest;
					cursor.updated_at = now;
				} else {
					cursors.push({ reader, session_id: sessionId, last_id: newest, updated_at: now });
				}
				this.writeCursors(cursors);
			}
			if (options.all) return rows;
			return rows.filter((row) => row.from_id !== sessionId && (row.to_id === null || row.to_id === sessionId));
		});
	}

	async initCursor(reader: string, sessionId: string): Promise<void> {
		await withFileLock(this.cursorsFile, () => {
			const cursors = this.readCursors();
			if (cursors.some((c) => c.reader === reader && c.session_id === sessionId)) return;
			const maxId = this.readMessages().reduce((max, m) => Math.max(max, m.id), 0);
			cursors.push({ reader, session_id: sessionId, last_id: maxId, updated_at: new Date().toISOString() });
			this.writeCursors(cursors);
		});
	}

	async recent(sessionId: string, limit = 20): Promise<MessageRow[]> {
		return this.readMessages()
			.filter((m) => m.from_id === sessionId || m.to_id === sessionId || m.to_id === null)
			.sort((a, b) => b.id - a.id)
			.slice(0, limit);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		return this.readMessages().find((m) => m.id === id) ?? null;
	}

	async awaitReply(
		reader: string,
		sessionId: string,
		replyTo: number,
		timeoutMs: number,
		intervalMs = 2000,
	): Promise<MessageRow | null> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const cursor = this.readCursors().find((c) => c.reader === reader && c.session_id === sessionId);
			const last = cursor?.last_id ?? 0;
			const hit = this.readMessages()
				.filter((m) => m.reply_to === replyTo && m.id > last)
				.sort((a, b) => a.id - b.id)[0];
			if (hit) {
				await this.poll(reader, sessionId, 50);
				return hit;
			}
			if (Date.now() >= deadline) return null;
			await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())));
		}
	}

	async prune(days = 14): Promise<number> {
		return await withFileLock(this.messagesFile, () => {
			const cutoff = Date.now() - days * 86400 * 1000;
			const messages = this.readMessages();
			const kept = messages.filter((m) => Date.parse(m.ts) >= cutoff);
			const removed = messages.length - kept.length;
			if (removed > 0) this.writeMessages(kept);
			return removed;
		});
	}

	async sweepSessions(): Promise<number> {
		return await withFileLock(this.sessionsFile, () => {
			const now = Date.now();
			const sessions = this.readSessions();
			const kept = sessions.filter((s) => alive(toSessionRow(s, now)));
			const removed = sessions.length - kept.length;
			if (removed > 0) this.writeSessions(kept);
			return removed;
		});
	}

	async stats(): Promise<BusStats> {
		const sessions = this.readSessions().length;
		const messages = this.readMessages().length;
		const live = (await this.listSessions(500)).length;
		return { sessions, live, messages };
	}
}
