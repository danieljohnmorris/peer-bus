/**
 * SQLite storage backend for peer-bus.
 * Uses `bun:sqlite` under Bun and built-in `node:sqlite` under Node (e.g. Vitest).
 * Zero external dependencies, WAL mode enabled for concurrent daemon + CLI access.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
	KINDS,
	alive,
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

interface SqliteStatement<T = Record<string, unknown>> {
	run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
	get(...params: unknown[]): T | null | undefined;
	all(...params: unknown[]): T[];
}

interface SqliteDbLike {
	exec(sql: string): void;
	prepare<T = Record<string, unknown>>(sql: string): SqliteStatement<T>;
	close(): void;
}

const require = createRequire(import.meta.url);

function openSqlite(filePath: string): SqliteDbLike {
	if ("Bun" in globalThis) {
		const { Database } = require("bun:sqlite") as {
			Database: new (path: string, opts?: { create?: boolean }) => SqliteDbLike;
		};
		return new Database(filePath, { create: true });
	}
	try {
		const { DatabaseSync } = require("node:sqlite") as {
			DatabaseSync: new (path: string) => SqliteDbLike;
		};
		return new DatabaseSync(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ERR_UNKNOWN_BUILTIN_MODULE" || code === "MODULE_NOT_FOUND") {
			throw new Error(
				`peer-bus: SQLite backend requires Bun or Node 22.13+ (running Node ${process.version}; Node 22.5–22.12 requires --experimental-sqlite). Upgrade Node, install Bun, or pass --backend md.`,
			);
		}
		throw error;
	}
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  host        TEXT NOT NULL,
  agent       TEXT,
  cwd         TEXT,
  model       TEXT,
  label       TEXT,
  activity    TEXT,
  status      TEXT NOT NULL DEFAULT 'idle',
  pid         INTEGER,
  version     TEXT,
  started_at  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  meta        TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS sessions_seen_idx ON sessions (last_seen DESC);
CREATE INDEX IF NOT EXISTS sessions_name_idx ON sessions (lower(name));

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  from_id    TEXT NOT NULL,
  from_name  TEXT NOT NULL,
  to_id      TEXT,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  reply_to   INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  meta       TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS messages_to_idx ON messages (to_id, id);
CREATE INDEX IF NOT EXISTS messages_ts_idx ON messages (ts DESC);

CREATE TABLE IF NOT EXISTS cursors (
  reader     TEXT NOT NULL,
  session_id TEXT NOT NULL,
  last_id    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (reader, session_id)
);
`;

interface RawSessionRow {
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

interface RawMessageRow {
	id: number;
	ts: string;
	from_id: string;
	from_name: string;
	to_id: string | null;
	kind: string;
	text: string;
	reply_to: number | null;
	meta: string;
}

function toSessionRow(raw: RawSessionRow, nowMs = Date.now()): SessionRow {
	const seenMs = Date.parse(raw.last_seen);
	const age_seconds = Number.isFinite(seenMs) ? Math.max(0, Math.floor((nowMs - seenMs) / 1000)) : 0;
	return { ...raw, agent: raw.agent ?? null, age_seconds };
}

function toMessageRow(raw: RawMessageRow): MessageRow {
	let meta: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(raw.meta);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			meta = parsed as Record<string, unknown>;
		}
	} catch {
		meta = {};
	}
	return {
		id: Number(raw.id),
		ts: raw.ts,
		from_id: raw.from_id,
		from_name: raw.from_name,
		to_id: raw.to_id,
		kind: raw.kind as Kind,
		text: raw.text,
		reply_to: raw.reply_to === null ? null : Number(raw.reply_to),
		meta,
	};
}

export class SqliteBusStore implements BusStore {
	readonly kind = "sqlite" as const;
	readonly filePath: string;
	private db: SqliteDbLike;

	constructor(filePath: string) {
		this.filePath = filePath;
		if (filePath !== ":memory:") {
			mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
		}
		this.db = openSqlite(filePath);
		this.db.exec("PRAGMA busy_timeout = 5000;");
		try {
			this.db.exec("PRAGMA journal_mode = WAL;");
		} catch {
			// Another process may be switching a brand-new DB to WAL concurrently.
		}
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.ensureSchema();
		if (filePath !== ":memory:") {
			try {
				chmodSync(filePath, 0o600);
			} catch {
				// best effort
			}
		}
	}

	private ensureSchema(): void {
		this.db.exec(SQLITE_SCHEMA);
		try {
			this.db.exec("ALTER TABLE sessions ADD COLUMN agent TEXT;");
		} catch {
			// column already exists
		}
	}

	async migrate(): Promise<void> {
		this.ensureSchema();
	}

	async close(): Promise<void> {
		try {
			this.db.close();
		} catch {
			// ignore double-close
		}
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO sessions (id, name, host, agent, cwd, model, pid, label, activity, status, version, started_at, last_seen)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, COALESCE(?10, 'idle'), ?11, ?12, ?12)
				 ON CONFLICT (id) DO UPDATE SET
				   name      = excluded.name,
				   host      = excluded.host,
				   agent     = COALESCE(?4, sessions.agent),
				   cwd       = excluded.cwd,
				   model     = excluded.model,
				   pid       = excluded.pid,
				   label     = COALESCE(?8, sessions.label),
				   activity  = COALESCE(?9, sessions.activity),
				   status    = COALESCE(?10, sessions.status),
				   version   = COALESCE(?11, sessions.version),
				   last_seen = ?12`,
			)
			.run(
				me.id,
				me.name,
				me.host,
				me.agent ?? null,
				me.cwd ?? null,
				me.model ?? null,
				me.pid ?? null,
				options.label ?? null,
				options.activity ?? null,
				options.status ?? null,
				options.version ?? null,
				now,
			);
	}

	async setStatus(id: string, status: string): Promise<void> {
		this.db
			.prepare("UPDATE sessions SET status = ?2, last_seen = ?3 WHERE id = ?1")
			.run(id, status, new Date().toISOString());
	}

	async listSessions(limit = 40): Promise<SessionRow[]> {
		const rows = this.db
			.prepare<RawSessionRow>(
				`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen
				   FROM sessions
				  ORDER BY last_seen DESC
				  LIMIT ?1`,
			)
			.all(limit);
		const now = Date.now();
		return rows.map((row) => toSessionRow(row, now)).filter(alive);
	}

	async findSessions(reference: string): Promise<SessionRow[]> {
		const ref = reference.trim();
		if (!ref) return [];
		const hostRef = /^host:(.+)$/i.exec(ref);
		const rows = hostRef
			? this.db
					.prepare<RawSessionRow>(
						`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen
						   FROM sessions WHERE lower(host) = lower(?1) ORDER BY last_seen DESC`,
					)
					.all(hostRef[1]!)
			: this.db
					.prepare<RawSessionRow>(
						`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen
						   FROM sessions
						  WHERE id = ?1 OR lower(name) = lower(?1) OR lower(name) LIKE lower(?1) || '%'
						  ORDER BY (id = ?1) DESC, (lower(name) = lower(?1)) DESC, last_seen DESC
						  LIMIT 5`,
					)
					.all(ref);
		const now = Date.now();
		return rows.map((row) => toSessionRow(row, now)).filter(alive);
	}

	async lastCounterpart(meId: string): Promise<{ id: string; name: string } | null> {
		const row = this.db
			.prepare<{ from_id: string; from_name: string }>(
				`SELECT from_id, from_name FROM messages
				  WHERE from_id <> ?1 AND (to_id IS NULL OR to_id = ?1)
				  ORDER BY id DESC LIMIT 1`,
			)
			.get(meId);
		return row ? { id: row.from_id, name: row.from_name } : null;
	}

	private findParticipant(ref: string): { id: string; name: string; host: string } | null {
		const row = this.db
			.prepare<{ from_id: string; from_name: string; host: string | null }>(
				`SELECT m.from_id, m.from_name, s.host
				   FROM messages m
				   LEFT JOIN sessions s ON s.id = m.from_id
				  WHERE m.from_id = ?1 OR lower(m.from_name) = lower(?1)
				  ORDER BY m.id DESC
				  LIMIT 1`,
			)
			.get(ref);
		return row ? { id: row.from_id, name: row.from_name, host: row.host ?? "" } : null;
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
			const peers = this.db
				.prepare<RawSessionRow>(
					`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen
					   FROM sessions WHERE id <> ?1`,
				)
				.all(me.id);
			recipients = peers
				.map((row) => toSessionRow(row, now))
				.filter(alive)
				.map((row) => ({ id: row.id, name: row.name, host: row.host }));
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

		const result = this.db
			.prepare(
				`INSERT INTO messages (ts, from_id, from_name, to_id, kind, text, reply_to, meta)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
			)
			.run(
				new Date().toISOString(),
				me.id,
				me.name,
				target,
				kind,
				body,
				options.replyTo ?? null,
				JSON.stringify(options.meta ?? {}),
			);

		return { id: Number(result.lastInsertRowid), broadcast: target === null, recipients };
	}

	async poll(
		reader: string,
		sessionId: string,
		limit = 25,
		options: { all?: boolean } = {},
	): Promise<MessageRow[]> {
		const cursor = this.db
			.prepare<{ last_id: number }>("SELECT last_id FROM cursors WHERE reader = ?1 AND session_id = ?2")
			.get(reader, sessionId);
		const last = Number(cursor?.last_id ?? 0);
		const rows = this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
				   FROM messages WHERE id > ?1 ORDER BY id ASC LIMIT ?2`,
			)
			.all(last, limit)
			.map(toMessageRow);
		const newest = rows.length ? rows[rows.length - 1]!.id : last;
		if (newest > last) {
			this.db
				.prepare(
					`INSERT INTO cursors (reader, session_id, last_id, updated_at)
					 VALUES (?1, ?2, ?3, ?4)
					 ON CONFLICT (reader, session_id) DO UPDATE SET last_id = ?3, updated_at = ?4`,
				)
				.run(reader, sessionId, newest, new Date().toISOString());
		}
		if (options.all) return rows;
		return rows.filter((row) => row.from_id !== sessionId && (row.to_id === null || row.to_id === sessionId));
	}

	async initCursor(reader: string, sessionId: string): Promise<void> {
		const maxRow = this.db.prepare<{ max_id: number | null }>("SELECT MAX(id) AS max_id FROM messages").get();
		const maxId = Number(maxRow?.max_id ?? 0);
		this.db
			.prepare(
				`INSERT INTO cursors (reader, session_id, last_id, updated_at)
				 VALUES (?1, ?2, ?3, ?4)
				 ON CONFLICT (reader, session_id) DO NOTHING`,
			)
			.run(reader, sessionId, maxId, new Date().toISOString());
	}

	async recent(sessionId: string, limit = 20): Promise<MessageRow[]> {
		return this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
				   FROM messages
				  WHERE from_id = ?1 OR to_id = ?1 OR to_id IS NULL
				  ORDER BY id DESC LIMIT ?2`,
			)
			.all(sessionId, limit)
			.map(toMessageRow);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		const row = this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
				   FROM messages WHERE id = ?1`,
			)
			.get(id);
		return row ? toMessageRow(row) : null;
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
			const cursor = this.db
				.prepare<{ last_id: number }>("SELECT last_id FROM cursors WHERE reader = ?1 AND session_id = ?2")
				.get(reader, sessionId);
			const last = Number(cursor?.last_id ?? 0);
			const hit = this.db
				.prepare<RawMessageRow>(
					`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
					   FROM messages
					  WHERE reply_to = ?1 AND id > ?2
					  ORDER BY id ASC LIMIT 1`,
				)
				.get(replyTo, last);
			if (hit) {
				await this.poll(reader, sessionId, 50);
				return toMessageRow(hit);
			}
			if (Date.now() >= deadline) return null;
			await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())));
		}
	}

	async prune(days = 14): Promise<number> {
		const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
		const res = this.db.prepare("DELETE FROM messages WHERE ts < ?1").run(cutoff);
		return Number(res.changes ?? 0);
	}

	async sweepSessions(): Promise<number> {
		const rows = this.db
			.prepare<RawSessionRow>(
				`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen
				   FROM sessions`,
			)
			.all();
		const now = Date.now();
		const gone = rows.map((row) => toSessionRow(row, now)).filter((row) => !alive(row));
		if (gone.length === 0) return 0;
		const del = this.db.prepare("DELETE FROM sessions WHERE id = ?1");
		this.db.exec("BEGIN");
		try {
			let removed = 0;
			for (const row of gone) {
				removed += Number(del.run(row.id).changes ?? 0);
			}
			this.db.exec("COMMIT");
			return removed;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	async stats(): Promise<BusStats> {
		const sessions = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0);
		const messages = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
		const live = (await this.listSessions(500)).length;
		return { sessions, live, messages };
	}
}
