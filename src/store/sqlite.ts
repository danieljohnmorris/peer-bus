/**
 * SQLite storage backend for peer-bus.
 * Uses `bun:sqlite` under Bun and built-in `node:sqlite` under Node (e.g. Vitest).
 * Zero external dependencies, WAL mode enabled for concurrent daemon + CLI access.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
	extractAttachmentsFromMeta,
	validateAttachmentMetaList,
} from "../attachments.ts";
import {
	extractTaskReservation,
	findReservationConflicts,
	formatReservationConflictError,
	normalizeRepoKey,
	normalizeReservationPaths,
	type TaskReservationMeta,
} from "../reservations.ts";
import {
	computeBriefHash,
	enforceTaskApprovalGuards,
	evaluateBriefEdit,
	extractPendingBriefEdit,
	extractTaskBrief,
	inferTrustZone,
	type PendingBriefEdit,
	type TaskBriefMeta,
} from "../security.ts";
import {
	BusError,
	KINDS,
	alive,
	applyLabelMutation,
	applySessionProfilePatch,
	buildCreatedTaskProvenance,
	buildReleasedTaskProvenance,
	buildUpdatedTaskProvenance,
	canonicalIso,
	channelMatchesPrefix,
	channelMatchesSubscription,
	clampLeaseSeconds,
	eventMatchesTypes,
	eventVisibleTo,
	extractSessionChannels,
	extractSessionProfile,
	extractTaskApproval,
	extractTaskProvenance,
	isLeaseActive,
	labelsMatch,
	localHost,
	messageMatchesFilter,
	normalizeAssignee,
	normalizeChannel,
	normalizeChannelList,
	normalizeLabels,
	normalizeReaction,
	normalizeSeat,
	parseChannelRef,
	resolveDeliverAtIso,
	sanitizeMetaForEvent,
	sessionMatchesRole,
	sessionMatchesSeat,
	sleep,
	sortSessionsForAnycast,
	taskEffectiveState,
	taskMatchesClaimTarget,
	taskMatchesFilter,
	validateApprovalReason,
	validateMessageData,
	validateNeedsCycle,
	validateNeedsInput,
	validateTaskResult,
	validateTaskTitle,
	type ApproveTaskOptions,
	type AssignTaskOptions,
	type AttachmentData,
	type BusEventRow,
	type BusStats,
	type BusStore,
	type ChannelSummary,
	type ClaimTaskOptions,
	type CreateTaskOptions,
	type EventType,
	type HeartbeatOptions,
	type Identity,
	type Kind,
	type ListEventsOptions,
	type ListScheduledOptions,
	type ListTasksOptions,
	type MessageFilter,
	type MessageRow,
	type PollOptions,
	type ProvenanceActor,
	type PruneReport,
	type ReactionRow,
	type RejectTaskOptions,
	type ReserveTaskOptions,
	type ScheduleMessageOptions,
	type ScheduledMessageRow,
	type ScheduledStatus,
	type SendOptions,
	type SendResult,
	type SessionProfilePatch,
	type SessionRow,
	type TaskApprovalMeta,
	type TaskRow,
	type TaskStatus,
	type UpdateMessageLabelsOptions,
	type UpdateTaskOptions,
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
  channel    TEXT,
  thread_id  INTEGER,
  labels     TEXT NOT NULL DEFAULT '{}',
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

CREATE TABLE IF NOT EXISTS tasks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ts               TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  channel          TEXT,
  labels           TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'open',
  created_by_id    TEXT NOT NULL,
  created_by_name  TEXT NOT NULL,
  claimed_by_id    TEXT,
  claimed_by_name  TEXT,
  lease_expires_at TEXT,
  epoch            INTEGER NOT NULL DEFAULT 0,
  needs            TEXT NOT NULL DEFAULT '[]',
  result           TEXT,
  meta             TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS tasks_status_lease_idx ON tasks (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS tasks_channel_idx ON tasks (channel, id);

CREATE TABLE IF NOT EXISTS scheduled_messages (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at           TEXT NOT NULL,
  deliver_at           TEXT NOT NULL,
  from_id              TEXT NOT NULL,
  from_name            TEXT NOT NULL,
  to_ref               TEXT NOT NULL,
  kind                 TEXT NOT NULL,
  text                 TEXT NOT NULL,
  reply_to             INTEGER,
  channel              TEXT,
  labels               TEXT NOT NULL DEFAULT '{}',
  meta                 TEXT NOT NULL DEFAULT '{}',
  status               TEXT NOT NULL DEFAULT 'pending',
  delivered_message_id INTEGER,
  error                TEXT
);

CREATE INDEX IF NOT EXISTS scheduled_status_deliver_idx ON scheduled_messages (status, deliver_at);

CREATE TABLE IF NOT EXISTS reactions (
  message_id   INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  session_id   TEXT NOT NULL,
  session_name TEXT NOT NULL,
  reaction     TEXT NOT NULL,
  ts           TEXT NOT NULL,
  PRIMARY KEY (message_id, session_id, reaction)
);

CREATE INDEX IF NOT EXISTS reactions_message_idx ON reactions (message_id);

CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  type        TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  channel     TEXT,
  actor_id    TEXT,
  actor_name  TEXT,
  vis_from_id TEXT,
  vis_to_id   TEXT,
  payload     TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS events_ts_idx ON events (ts DESC);
CREATE INDEX IF NOT EXISTS events_type_seq_idx ON events (type, seq);
`;

interface RawEventRow {
	seq: number;
	ts: string;
	type: string;
	entity_id: string;
	channel: string | null;
	actor_id: string | null;
	actor_name: string | null;
	vis_from_id: string | null;
	vis_to_id: string | null;
	payload: string;
}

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
	meta?: string | null;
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
	channel?: string | null;
	thread_id?: number | null;
	labels?: string | null;
	meta: string;
}

interface RawTaskRow {
	id: number;
	ts: string;
	updated_at: string;
	title: string;
	body: string;
	channel: string | null;
	labels: string;
	status: string;
	created_by_id: string;
	created_by_name: string;
	claimed_by_id: string | null;
	claimed_by_name: string | null;
	lease_expires_at: string | null;
	epoch: number;
	needs: string;
	result: string | null;
	meta: string;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through
	}
	return {};
}

function parseJsonLabels(raw: string | null | undefined): Record<string, string> {
	const obj = parseJsonObject(raw);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

function parseJsonNumbers(raw: string | null | undefined): number[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			return parsed.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
		}
	} catch {
		// fall through
	}
	return [];
}

interface RawScheduledRow {
	id: number;
	created_at: string;
	deliver_at: string;
	from_id: string;
	from_name: string;
	to_ref: string;
	kind: string;
	text: string;
	reply_to: number | null;
	channel: string | null;
	labels: string;
	meta: string;
	status: string;
	delivered_message_id: number | null;
	error: string | null;
}

function toScheduledRow(raw: RawScheduledRow): ScheduledMessageRow {
	return {
		id: Number(raw.id),
		created_at: raw.created_at,
		deliver_at: raw.deliver_at,
		from_id: raw.from_id,
		from_name: raw.from_name,
		to_ref: raw.to_ref,
		kind: raw.kind as Kind,
		text: raw.text,
		reply_to: raw.reply_to === null || raw.reply_to === undefined ? null : Number(raw.reply_to),
		channel: raw.channel ?? null,
		labels: parseJsonLabels(raw.labels),
		meta: parseJsonObject(raw.meta),
		status: raw.status as ScheduledStatus,
		delivered_message_id:
			raw.delivered_message_id === null || raw.delivered_message_id === undefined
				? null
				: Number(raw.delivered_message_id),
		error: raw.error ?? null,
	};
}

function toTaskRow(raw: RawTaskRow): TaskRow {
	return {
		id: Number(raw.id),
		ts: raw.ts,
		updated_at: raw.updated_at,
		title: raw.title,
		body: raw.body ?? "",
		channel: raw.channel ?? null,
		labels: parseJsonLabels(raw.labels),
		status: raw.status as TaskStatus,
		created_by_id: raw.created_by_id,
		created_by_name: raw.created_by_name,
		claimed_by_id: raw.claimed_by_id ?? null,
		claimed_by_name: raw.claimed_by_name ?? null,
		lease_expires_at: raw.lease_expires_at ?? null,
		epoch: Number(raw.epoch ?? 0),
		needs: parseJsonNumbers(raw.needs),
		result: raw.result ?? null,
		meta: parseJsonObject(raw.meta),
	};
}

function normalizeSqliteTimestamp(raw: unknown): string {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return new Date(raw).toISOString();
	}
	if (typeof raw === "string") {
		if (/^\d{10,16}(?:\.\d+)?$/.test(raw.trim())) {
			const n = Number(raw.trim());
			if (Number.isFinite(n)) return new Date(n).toISOString();
		}
		return raw;
	}
	return new Date().toISOString();
}

function toSessionRow(raw: RawSessionRow, nowMs = Date.now()): SessionRow {
	const startedAt = normalizeSqliteTimestamp(raw.started_at);
	const lastSeen = normalizeSqliteTimestamp(raw.last_seen);
	const seenMs = Date.parse(lastSeen);
	const age_seconds = Number.isFinite(seenMs) ? Math.max(0, Math.floor((nowMs - seenMs) / 1000)) : 0;
	const metaObj = parseJsonObject(raw.meta);
	const profile = extractSessionProfile(metaObj);
	return {
		id: raw.id,
		name: raw.name,
		host: raw.host,
		agent: raw.agent ?? null,
		cwd: raw.cwd ?? null,
		model: raw.model ?? null,
		label: raw.label ?? null,
		activity: raw.activity ?? null,
		status: raw.status,
		pid: raw.pid ?? null,
		version: raw.version ?? null,
		started_at: startedAt,
		last_seen: lastSeen,
		age_seconds,
		channels: extractSessionChannels(metaObj),
		role: profile.role,
		capabilities: profile.capabilities,
		seat: profile.seat,
		repo: profile.repo,
		branch: profile.branch,
		rex_block: profile.rex_block,
		meta: metaObj,
	};
}

function toMessageRow(raw: RawMessageRow): MessageRow {
	return {
		id: Number(raw.id),
		ts: normalizeSqliteTimestamp(raw.ts),
		from_id: raw.from_id,
		from_name: raw.from_name,
		to_id: raw.to_id,
		kind: raw.kind as Kind,
		text: raw.text,
		reply_to: raw.reply_to === null ? null : Number(raw.reply_to),
		channel: raw.channel ?? null,
		thread_id: raw.thread_id === null || raw.thread_id === undefined ? null : Number(raw.thread_id),
		labels: parseJsonLabels(raw.labels),
		meta: parseJsonObject(raw.meta),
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
		// Strict order: (1) CREATE TABLE IF NOT EXISTS, (2) PRAGMA table_info + ALTER TABLE, (3) CREATE INDEX on new cols
		this.db.exec(SQLITE_SCHEMA);
		const sessionCols = new Set(
			this.db.prepare<{ name: string }>("PRAGMA table_info(sessions)").all().map((c) => c.name),
		);
		if (!sessionCols.has("agent")) {
			this.db.exec("ALTER TABLE sessions ADD COLUMN agent TEXT;");
		}
		const msgCols = new Set(
			this.db.prepare<{ name: string }>("PRAGMA table_info(messages)").all().map((c) => c.name),
		);
		if (!msgCols.has("channel")) {
			this.db.exec("ALTER TABLE messages ADD COLUMN channel TEXT;");
		}
		if (!msgCols.has("thread_id")) {
			this.db.exec("ALTER TABLE messages ADD COLUMN thread_id INTEGER;");
		}
		if (!msgCols.has("labels")) {
			this.db.exec("ALTER TABLE messages ADD COLUMN labels TEXT NOT NULL DEFAULT '{}';");
		}
		this.db.exec("CREATE INDEX IF NOT EXISTS messages_channel_idx ON messages (channel, id);");
		this.db.exec("CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages (thread_id, id);");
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

	private emitEventSync(ev: {
		ts?: string;
		type: EventType;
		entityId: string | number;
		channel?: string | null;
		actor?: { id: string; name: string } | null;
		visFromId?: string | null;
		visToId?: string | null;
		payload: Record<string, unknown>;
	}): void {
		this.db
			.prepare(
				`INSERT INTO events (ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
			)
			.run(
				ev.ts ?? canonicalIso(),
				ev.type,
				String(ev.entityId),
				ev.channel ?? null,
				ev.actor?.id ?? null,
				ev.actor?.name ?? null,
				ev.visFromId ?? null,
				ev.visToId ?? null,
				JSON.stringify(ev.payload),
			);
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		this.runImmediateSync(() => {
			const now = new Date().toISOString();
			const prev = this.db
				.prepare<{ status: string; meta: string }>("SELECT status, meta FROM sessions WHERE id = ?1")
				.get(me.id);
			const nextStatus = options.status ?? prev?.status ?? "idle";
			const mergedMeta =
				options.meta && Object.keys(options.meta).length > 0
					? JSON.stringify({ ...parseJsonObject(prev?.meta), ...options.meta })
					: (prev?.meta ?? "{}");
			this.db
				.prepare(
					`INSERT INTO sessions (id, name, host, agent, cwd, model, pid, label, activity, status, version, started_at, last_seen, meta)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, COALESCE(?10, 'idle'), ?11, ?12, ?12, ?13)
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
					   last_seen = ?12,
					   meta      = ?13`,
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
					mergedMeta,
				);
			if (!prev || prev.status !== nextStatus) {
				this.emitEventSync({
					ts: now,
					type: "session.status_changed",
					entityId: me.id,
					actor: { id: me.id, name: me.name },
					payload: { previous_status: prev?.status ?? null, status: nextStatus, agent: me.agent ?? null },
				});
			}
		});
	}

	async setStatus(id: string, status: string): Promise<void> {
		this.runImmediateSync(() => {
			const now = new Date().toISOString();
			const prev = this.db.prepare<{ status: string; name: string }>("SELECT status, name FROM sessions WHERE id = ?1").get(id);
			this.db
				.prepare("UPDATE sessions SET status = ?2, last_seen = ?3 WHERE id = ?1")
				.run(id, status, now);
			if (prev && prev.status !== status) {
				this.emitEventSync({
					ts: now,
					type: "session.status_changed",
					entityId: id,
					actor: { id, name: prev.name },
					payload: { previous_status: prev.status, status },
				});
			}
		});
	}

	async setSessionChannels(sessionId: string, channels: string[] | null): Promise<void> {
		const norm = normalizeChannelList(channels);
		this.runImmediateSync(() => {
			const existing = this.db.prepare<{ meta: string }>("SELECT meta FROM sessions WHERE id = ?1").get(sessionId);
			if (!existing) return;
			const meta = parseJsonObject(existing.meta);
			if (norm === null) delete meta.channels;
			else meta.channels = norm;
			this.db
				.prepare("UPDATE sessions SET meta = ?2, last_seen = ?3 WHERE id = ?1")
				.run(sessionId, JSON.stringify(meta), canonicalIso());
		});
	}

	async setSessionProfile(sessionId: string, patch: SessionProfilePatch): Promise<SessionRow | null> {
		const seatToClaim = patch.seat !== undefined ? normalizeSeat(patch.seat) : undefined;
		return this.runImmediateSync(() => {
			const existing = this.db
				.prepare<RawSessionRow>(
					`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
					   FROM sessions WHERE id = ?1`,
				)
				.get(sessionId);
			if (!existing) return null;
			const meta = applySessionProfilePatch(parseJsonObject(existing.meta), patch);

			if (seatToClaim) {
				const allRows = this.db
					.prepare<{ id: string; meta: string }>("SELECT id, meta FROM sessions WHERE id <> ?1")
					.all(sessionId);
				for (const other of allRows) {
					const otherMeta = parseJsonObject(other.meta);
					if (typeof otherMeta.seat === "string" && otherMeta.seat.toLowerCase() === seatToClaim) {
						if (meta.channels === undefined && Array.isArray(otherMeta.channels) && otherMeta.channels.length > 0) {
							meta.channels = otherMeta.channels;
						}
						delete otherMeta.seat;
						this.db
							.prepare("UPDATE sessions SET meta = ?2 WHERE id = ?1")
							.run(other.id, JSON.stringify(otherMeta));
					}
				}
			}

			const now = canonicalIso();
			this.db
				.prepare("UPDATE sessions SET meta = ?2, last_seen = ?3 WHERE id = ?1")
				.run(sessionId, JSON.stringify(meta), now);
			return toSessionRow({ ...existing, meta: JSON.stringify(meta), last_seen: now });
		});
	}

	private getSessionChannelsSync(sessionId: string): string[] | null {
		const row = this.db.prepare<{ meta: string }>("SELECT meta FROM sessions WHERE id = ?1").get(sessionId);
		return row ? extractSessionChannels(parseJsonObject(row.meta)) : null;
	}

	async listSessions(limit = 40): Promise<SessionRow[]> {
		const rows = this.db
			.prepare<RawSessionRow>(
				`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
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
		const now = Date.now();
		const hostRef = /^host:(.+)$/i.exec(ref);
		const roleRef = /^role:(.+)$/i.exec(ref);
		const seatRef = /^seat:(.+)$/i.exec(ref);
		if (roleRef || seatRef) {
			const all = this.db
				.prepare<RawSessionRow>(
					`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
					   FROM sessions ORDER BY last_seen DESC`,
				)
				.all()
				.map((row) => toSessionRow(row, now))
				.filter(alive);
			if (roleRef) {
				return sortSessionsForAnycast(
					all.filter((row) => sessionMatchesRole(row, roleRef[1]!)),
					roleRef[1]!,
				);
			}
			return all.filter((row) => sessionMatchesSeat(row, seatRef![1]!));
		}
		const rows = hostRef
			? this.db
					.prepare<RawSessionRow>(
						`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
						   FROM sessions WHERE lower(host) = lower(?1) ORDER BY last_seen DESC`,
					)
					.all(hostRef[1]!)
			: this.db
					.prepare<RawSessionRow>(
						`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
						   FROM sessions
						  WHERE id = ?1 OR lower(name) = lower(?1) OR lower(name) LIKE lower(?1) || '%'
						  ORDER BY (id = ?1) DESC, (lower(name) = lower(?1)) DESC, last_seen DESC
						  LIMIT 5`,
					)
					.all(ref);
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
		options: SendOptions = {},
	): Promise<SendResult> {
		if (!KINDS.includes(kind)) throw new Error(`peer-bus: unknown kind '${kind}' (use ${KINDS.join(", ")})`);
		const body = (text ?? "").trim();
		const hasData = Boolean(
			options.data && typeof options.data === "object" && !Array.isArray(options.data) && Object.keys(options.data).length > 0,
		);
		if (!body && !hasData) throw new Error("peer-bus: empty message");

		const ref = (to ?? "").trim();
		if (!ref) {
			throw new Error("peer-bus: send needs a recipient — a session name or id, '#channel', 'host:<host>', or 'all'");
		}

		const channelFromTo = parseChannelRef(ref);
		const channelFromOpt = normalizeChannel(options.channel);
		if (channelFromTo && channelFromOpt && channelFromTo !== channelFromOpt) {
			throw new BusError(
				"validation_error",
				`conflicting channels: target '#${channelFromTo}' vs channel '${channelFromOpt}'`,
			);
		}
		let channel: string | null = channelFromTo ?? channelFromOpt;
		const labels = normalizeLabels(options.labels);

		let threadId: number | null = null;
		const replyTo = options.replyTo ?? null;
		if (replyTo !== null) {
			const parent = await this.getMessage(replyTo);
			if (!parent) {
				throw new BusError("validation_error", `reply_to message #${replyTo} does not exist`);
			}
			threadId = parent.thread_id ?? parent.id;
			if (channel === null && parent.channel) channel = parent.channel;
		}

		let target: string | null = null;
		let recipients: { id: string; name: string; host: string }[] = [];

		if (channelFromTo !== null || /^(all|broadcast|\*)$/i.test(ref)) {
			const now = Date.now();
			const peers = this.db
				.prepare<RawSessionRow>(
					`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
					   FROM sessions WHERE id <> ?1`,
				)
				.all(me.id);
			recipients = peers
				.map((row) => toSessionRow(row, now))
				.filter((row) => alive(row) && channelMatchesSubscription(channel, row.channels))
				.map((row) => ({ id: row.id, name: row.name, host: row.host }));
		} else if (/^last$/i.test(ref)) {
			const other = await this.lastCounterpart(me.id);
			if (!other) throw new Error("peer-bus: no previous counterpart to reply to");
			target = other.id;
			recipients = [{ id: other.id, name: other.name, host: "" }];
		} else if (/^role:(.+)$/i.test(ref)) {
			const roleQuery = ref.slice("role:".length).trim();
			const candidates = (await this.findSessions(ref)).filter((s) => s.id !== me.id);
			const chosen = candidates[0];
			if (!chosen) {
				const roster = await this.listSessions(10);
				throw new Error(
					`peer-bus: no live peer matches role '${roleQuery}'. Roster: ${roster.map((s) => s.name).join(", ") || "(empty)"}`,
				);
			}
			target = chosen.id;
			recipients = [{ id: chosen.id, name: chosen.name, host: chosen.host }];
		} else if (/^seat:(.+)$/i.test(ref)) {
			const seatQuery = ref.slice("seat:".length).trim();
			const candidates = await this.findSessions(ref);
			const chosen = candidates[0];
			if (!chosen) {
				const roster = await this.listSessions(10);
				throw new Error(
					`peer-bus: no live peer holds seat '${seatQuery}'. Roster: ${roster.map((s) => s.name).join(", ") || "(empty)"}`,
				);
			}
			target = chosen.id;
			recipients = [{ id: chosen.id, name: chosen.name, host: chosen.host }];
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

		const meta: Record<string, unknown> = { ...(options.meta ?? {}) };
		const cleanData = validateMessageData(options.data !== undefined ? options.data : meta.data);
		if (cleanData !== undefined) meta.data = cleanData;
		else delete meta.data;
		if (options.attachments && options.attachments.length > 0) {
			meta.attachments = validateAttachmentMetaList(options.attachments);
		} else if (meta.attachments !== undefined) {
			meta.attachments = validateAttachmentMetaList(meta.attachments);
		}

		const ts = canonicalIso();
		const id = this.runImmediateSync(() => {
			const result = this.db
				.prepare(
					`INSERT INTO messages (ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
				)
				.run(
					ts,
					me.id,
					me.name,
					target,
					kind,
					body,
					replyTo,
					channel,
					threadId,
					JSON.stringify(labels),
					JSON.stringify(meta),
				);
			const msgId = Number(result.lastInsertRowid);
			this.emitEventSync({
				ts,
				type: "message.created",
				entityId: msgId,
				channel,
				actor: me,
				visFromId: me.id,
				visToId: target,
				payload: {
					id: msgId,
					kind,
					to_id: target,
					reply_to: replyTo,
					thread_id: threadId ?? msgId,
					labels,
					text: body,
					meta: sanitizeMetaForEvent(meta),
				},
			});
			return msgId;
		});

		return { id, broadcast: target === null, recipients };
	}

	async updateMessageLabels(
		messageId: number,
		me: { id: string; name: string },
		options: UpdateMessageLabelsOptions,
	): Promise<MessageRow> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("not_found", `message #${messageId} not found`);
		}
		return this.runImmediateSync(() => {
			const raw = this.db
				.prepare<RawMessageRow>(
					`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
					   FROM messages WHERE id = ?1`,
				)
				.get(messageId);
			if (!raw) throw new BusError("not_found", `message #${messageId} not found`);
			const row = toMessageRow(raw);
			if (row.to_id !== null && row.from_id !== me.id && row.to_id !== me.id) {
				throw new BusError("not_found", `message #${messageId} not found`);
			}
			const nextLabels = applyLabelMutation(row.labels, options, {
				authorId: row.from_id,
				actorId: me.id,
				actorTrust: options.actorTrust,
				force: options.force,
			});
			this.db
				.prepare("UPDATE messages SET labels = ?2 WHERE id = ?1")
				.run(messageId, JSON.stringify(nextLabels));
			this.emitEventSync({
				type: "message.labels_updated",
				entityId: messageId,
				channel: row.channel ?? null,
				actor: me,
				visFromId: row.from_id,
				visToId: row.to_id,
				payload: { id: messageId, labels: nextLabels, previous_labels: row.labels ?? {} },
			});
			return { ...row, labels: nextLabels };
		});
	}

	async listEvents(options: ListEventsOptions = {}): Promise<BusEventRow[]> {
		let cursor = Math.max(0, Math.floor(options.sinceSeq ?? 0));
		const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
		const normChannel = normalizeChannel(options.channel);
		const stmt = this.db.prepare<RawEventRow>(
			`SELECT seq, ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload
			   FROM events
			  WHERE seq > ?1
			  ORDER BY seq ASC
			  LIMIT 500`,
		);
		const out: BusEventRow[] = [];
		while (out.length < limit) {
			const rows = stmt.all(cursor);
			if (rows.length === 0) break;
			for (const r of rows) {
				cursor = Number(r.seq);
				const ev: BusEventRow = {
					seq: cursor,
					ts: r.ts,
					type: r.type as EventType,
					entity_id: r.entity_id,
					channel: r.channel ?? null,
					actor_id: r.actor_id ?? null,
					actor_name: r.actor_name ?? null,
					vis_from_id: r.vis_from_id ?? null,
					vis_to_id: r.vis_to_id ?? null,
					payload: parseJsonObject(r.payload),
				};
				if (!eventVisibleTo(ev, options.visibleToId)) continue;
				if (!eventMatchesTypes(ev.type, options.types)) continue;
				if (normChannel && !channelMatchesPrefix(ev.channel, normChannel)) continue;
				out.push(ev);
				if (out.length >= limit) break;
			}
			if (rows.length < 500) break;
		}
		return out;
	}

	async latestEventSeq(): Promise<number> {
		const row = this.db.prepare<{ m: number | null }>("SELECT MAX(seq) AS m FROM events").get();
		return Number(row?.m ?? 0);
	}

	async poll(
		reader: string,
		sessionId: string,
		limit = 25,
		options: PollOptions = {},
	): Promise<MessageRow[]> {
		if (options.materialize !== false) {
			await this.materializeDue(options.nowMs);
		}
		const { rows, subs } = this.runImmediateSync(() => {
			const cursor = this.db
				.prepare<{ last_id: number }>("SELECT last_id FROM cursors WHERE reader = ?1 AND session_id = ?2")
				.get(reader, sessionId);
			const last = Number(cursor?.last_id ?? 0);
			const fetched = this.db
				.prepare<RawMessageRow>(
					`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
					   FROM messages WHERE id > ?1 ORDER BY id ASC LIMIT ?2`,
				)
				.all(last, limit)
				.map(toMessageRow);
			const newest = fetched.length ? fetched[fetched.length - 1]!.id : last;
			if (newest > last) {
				this.db
					.prepare(
						`INSERT INTO cursors (reader, session_id, last_id, updated_at)
						 VALUES (?1, ?2, ?3, ?4)
						 ON CONFLICT (reader, session_id) DO UPDATE
						   SET last_id = MAX(cursors.last_id, excluded.last_id),
						       updated_at = excluded.updated_at`,
					)
					.run(reader, sessionId, newest, canonicalIso());
			}
			return {
				rows: fetched,
				subs: options.all ? null : this.getSessionChannelsSync(sessionId),
			};
		});
		if (options.all) return rows;
		return rows.filter(
			(row) =>
				row.from_id !== sessionId &&
				(row.to_id === sessionId || (row.to_id === null && channelMatchesSubscription(row.channel, subs))),
		);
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
			.run(reader, sessionId, maxId, canonicalIso());
	}

	async recent(sessionId: string, limit = 20, filter?: MessageFilter): Promise<MessageRow[]> {
		await this.materializeDue();
		const hasFilter = Boolean(
			filter &&
				(filter.channel ||
					filter.threadId !== undefined ||
					filter.pinnedOnly ||
					(filter.labels && Object.keys(filter.labels).length > 0) ||
					filter.search?.trim()),
		);
		const fetchLimit = hasFilter ? Math.max(limit * 20, 500) : limit;
		const rows = this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   FROM messages
				  WHERE from_id = ?1 OR to_id = ?1 OR to_id IS NULL
				  ORDER BY id DESC LIMIT ?2`,
			)
			.all(sessionId, fetchLimit)
			.map(toMessageRow);
		if (!hasFilter) return rows;
		return rows.filter((row) => messageMatchesFilter(row, filter)).slice(0, limit);
	}

	async listMessages(limit = 100, filter?: MessageFilter): Promise<MessageRow[]> {
		const hasFilter = Boolean(
			filter &&
				(filter.channel ||
					filter.threadId !== undefined ||
					filter.pinnedOnly ||
					(filter.labels && Object.keys(filter.labels).length > 0) ||
					filter.search?.trim()),
		);
		const fetchLimit = hasFilter ? Math.max(limit * 20, 500) : limit;
		const rows = this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   FROM messages
				  ORDER BY id DESC LIMIT ?1`,
			)
			.all(fetchLimit)
			.map(toMessageRow);
		if (!hasFilter) return rows;
		return rows.filter((row) => messageMatchesFilter(row, filter)).slice(0, limit);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		const row = this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   FROM messages WHERE id = ?1`,
			)
			.get(id);
		return row ? toMessageRow(row) : null;
	}

	async getAttachmentData(messageId: number, index: number): Promise<AttachmentData | null> {
		if (!Number.isInteger(messageId) || messageId <= 0 || !Number.isInteger(index) || index < 0) return null;
		const msg = await this.getMessage(messageId);
		if (!msg) return null;
		const list = extractAttachmentsFromMeta(msg.meta);
		const att = list[index];
		if (!att) return null;
		if (typeof att.data_base64 !== "string") {
			throw new BusError("validation_error", `attachment #${index} on message #${messageId} has no inline payload`);
		}
		const data = Buffer.from(att.data_base64, "base64");
		const actualHash = createHash("sha256").update(data).digest("hex");
		if (actualHash !== att.sha256) {
			throw new BusError("validation_error", `attachment #${index} on message #${messageId} failed sha256 verification`);
		}
		return { meta: att, data };
	}

	async getThread(messageId: number): Promise<MessageRow[]> {
		if (!Number.isInteger(messageId) || messageId <= 0) return [];
		const target = await this.getMessage(messageId);
		const rootId = target ? (target.thread_id ?? target.id) : messageId;
		return this.db
			.prepare<RawMessageRow>(
				`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   FROM messages
				  WHERE id = ?1 OR thread_id = ?1
				  ORDER BY id ASC`,
			)
			.all(rootId)
			.map(toMessageRow);
	}

	async listChannels(): Promise<ChannelSummary[]> {
		return this.db
			.prepare<{ channel: string; count: number; last_ts: string; last_id: number }>(
				`SELECT channel, COUNT(*) AS count, MAX(ts) AS last_ts, MAX(id) AS last_id
				   FROM messages
				  WHERE channel IS NOT NULL AND channel <> ''
				  GROUP BY channel
				  ORDER BY last_id DESC`,
			)
			.all()
			.map((r) => ({
				channel: r.channel,
				count: Number(r.count),
				last_ts: r.last_ts,
				last_id: Number(r.last_id),
			}));
	}

	async addReaction(messageId: number, me: { id: string; name: string }, reaction: string): Promise<ReactionRow> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		const nowIso = canonicalIso();
		return this.runImmediateSync(() => {
			const exists = this.db.prepare<{ id: number }>("SELECT id FROM messages WHERE id = ?1").get(messageId);
			if (!exists) {
				throw new BusError("validation_error", `message #${messageId} does not exist`);
			}
			this.db
				.prepare(
					`INSERT INTO reactions (message_id, session_id, session_name, reaction, ts)
					 VALUES (?1, ?2, ?3, ?4, ?5)
					 ON CONFLICT (message_id, session_id, reaction) DO UPDATE
					   SET session_name = excluded.session_name, ts = excluded.ts`,
				)
				.run(messageId, me.id, me.name, clean, nowIso);
			return {
				message_id: messageId,
				session_id: me.id,
				session_name: me.name,
				reaction: clean,
				ts: nowIso,
			};
		});
	}

	async removeReaction(messageId: number, sessionId: string, reaction: string): Promise<boolean> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		const res = this.db
			.prepare("DELETE FROM reactions WHERE message_id = ?1 AND session_id = ?2 AND reaction = ?3")
			.run(messageId, sessionId, clean);
		return Number(res.changes ?? 0) > 0;
	}

	async listReactions(messageIds: number[]): Promise<Record<number, ReactionRow[]>> {
		const ids = [...new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0))];
		const out: Record<number, ReactionRow[]> = {};
		if (ids.length === 0) return out;
		const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
		const rows = this.db
			.prepare<ReactionRow>(
				`SELECT message_id, session_id, session_name, reaction, ts
				   FROM reactions
				  WHERE message_id IN (${placeholders})
				  ORDER BY message_id ASC, ts ASC, session_id ASC`,
			)
			.all(...ids);
		for (const row of rows) {
			const mid = Number(row.message_id);
			const bucket = out[mid] ?? [];
			bucket.push({
				message_id: mid,
				session_id: row.session_id,
				session_name: row.session_name,
				reaction: row.reaction,
				ts: row.ts,
			});
			out[mid] = bucket;
		}
		return out;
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
					`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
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

	/**
	 * Execute a 100% synchronous SQLite `BEGIN IMMEDIATE` transaction.
	 * Zero `await`s inside `fn` prevents `cannot start a transaction within a transaction`
	 * when concurrent promises call this store in the same process.
	 */
	private runImmediateSync<T>(fn: () => T): T {
		for (let attempt = 0; attempt < 10; attempt++) {
			try {
				this.db.exec("BEGIN IMMEDIATE");
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (/SQLITE_BUSY|database is locked/i.test(msg) && attempt < 9) {
					continue;
				}
				throw error;
			}
			try {
				const result = fn();
				this.db.exec("COMMIT");
				return result;
			} catch (error) {
				try {
					this.db.exec("ROLLBACK");
				} catch {
					// ignore rollback errors
				}
				throw error;
			}
		}
		throw new Error("peer-bus: SQLite database remained locked after retries");
	}

	private loadAllTasksSync(): TaskRow[] {
		return this.db
			.prepare<RawTaskRow>(
				`SELECT id, ts, updated_at, title, body, channel, labels, status,
				        created_by_id, created_by_name, claimed_by_id, claimed_by_name,
				        lease_expires_at, epoch, needs, result, meta
				   FROM tasks ORDER BY id ASC`,
			)
			.all()
			.map(toTaskRow);
	}

	private getTaskSync(id: number): TaskRow | null {
		const row = this.db
			.prepare<RawTaskRow>(
				`SELECT id, ts, updated_at, title, body, channel, labels, status,
				        created_by_id, created_by_name, claimed_by_id, claimed_by_name,
				        lease_expires_at, epoch, needs, result, meta
				   FROM tasks WHERE id = ?1`,
			)
			.get(id);
		return row ? toTaskRow(row) : null;
	}

	async createTask(
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: CreateTaskOptions,
	): Promise<TaskRow> {
		const title = validateTaskTitle(options.title);
		const body = (options.body ?? "").trim();
		const channel = normalizeChannel(options.channel);
		const labels = normalizeLabels(options.labels);
		const needs = validateNeedsInput(options.needs);
		const targetFor = normalizeAssignee(options.for);
		const now = canonicalIso();
		const actor: ProvenanceActor = {
			id: me.id,
			name: me.name,
			trust: inferTrustZone(me, localHost(), options.trust),
			at: now,
		};
		const meta: Record<string, unknown> =
			options.meta && typeof options.meta === "object" && !Array.isArray(options.meta) ? { ...options.meta } : {};
		meta.brief = {
			sha256: computeBriefHash(title, body),
			rev: 1,
			original_author_id: me.id,
		} satisfies TaskBriefMeta;
		meta.provenance = buildCreatedTaskProvenance(actor, targetFor, needs);
		if (options.paths && options.paths.length > 0) {
			meta.reservation = {
				repo: normalizeRepoKey(options.repo),
				paths: normalizeReservationPaths(options.paths),
				exclusive: options.exclusive !== false,
			} satisfies TaskReservationMeta;
		}

		return this.runImmediateSync(() => {
			if (needs.length > 0) {
				const check = this.db.prepare<{ id: number }>("SELECT id FROM tasks WHERE id = ?1");
				for (const depId of needs) {
					if (!check.get(depId)) {
						throw new BusError("invalid_dependency", `dependency task #${depId} does not exist`);
					}
				}
			}
			const res = this.db
				.prepare(
					`INSERT INTO tasks (ts, updated_at, title, body, channel, labels, status,
					                    created_by_id, created_by_name, claimed_by_id, claimed_by_name,
					                    lease_expires_at, epoch, needs, result, meta)
					 VALUES (?1, ?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, NULL, NULL, NULL, 0, ?8, NULL, ?9)`,
				)
				.run(
					now,
					title,
					body,
					channel,
					JSON.stringify(labels),
					me.id,
					me.name,
					JSON.stringify(needs),
					JSON.stringify(meta),
				);
			const id = Number(res.lastInsertRowid);
			const created = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: now,
				type: "task.created",
				entityId: id,
				channel: created.channel,
				actor: me,
				payload: {
					id,
					title: created.title,
					status: created.status,
					epoch: created.epoch,
					needs: created.needs,
					for: targetFor,
					assigned_by: actor,
				},
			});
			return created;
		});
	}

	async updateTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: UpdateTaskOptions,
	): Promise<TaskRow> {
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const trust = inferTrustZone(me, localHost(), options.trust);
		const hasTitleOrBody =
			(options.title !== undefined && options.title !== null) ||
			(options.body !== undefined && options.body !== null);
		const hasNeeds = options.needs !== undefined;
		const hasFor = options.for !== undefined;
		if ((hasNeeds || hasFor) && (trust === "external_bridge" || trust === "untrusted")) {
			throw new BusError("permission_denied", `trust zone '${trust}' cannot modify task assignment or dependencies`);
		}
		const parsedNeeds = hasNeeds ? validateNeedsInput(options.needs) : null;
		const parsedFor = hasFor ? normalizeAssignee(options.for) : null;
		const actor: ProvenanceActor = { id: me.id, name: me.name, trust, at: nowIso };

		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "waiting_human") {
				throw new BusError("invalid_state", `task #${id} cannot be edited while ${task.status}`);
			}
			const nextTitle =
				options.title !== undefined && options.title !== null ? validateTaskTitle(options.title) : task.title;
			const nextBody = options.body !== undefined && options.body !== null ? options.body.trim() : task.body;

			if (hasNeeds) {
				validateNeedsCycle(id, parsedNeeds!, this.loadAllTasksSync());
			}

			if (hasTitleOrBody) {
				const evaluation = evaluateBriefEdit(task, me, nextTitle, nextBody, trust);
				if (evaluation.mustHold) {
					const pending: PendingBriefEdit = {
						title: nextTitle,
						body: nextBody,
						sha256: computeBriefHash(nextTitle, nextBody),
						editor_id: me.id,
						editor_name: me.name,
						editor_trust: trust,
						edited_at: nowIso,
						prev_status: task.status === "claimed" ? "claimed" : "open",
						reasons: evaluation.reasons,
						...(evaluation.injectionFindings.length > 0 ? { injection_findings: evaluation.injectionFindings } : {}),
					};
					const prompt = `Brief edit by ${me.name} auto-blocked (${evaluation.reasons.join("; ")}) — approve to apply or reject to keep original brief`;
					const approval: TaskApprovalMeta = {
						prompt,
						requested_at: nowIso,
						requested_by_id: me.id,
						requested_by_name: me.name,
						required_policy: "human_only",
					};
					const nextMeta = { ...task.meta, pending_brief_edit: pending, approval };
					this.db
						.prepare(
							`UPDATE tasks
							    SET status = 'waiting_human', lease_expires_at = NULL,
							        epoch = epoch + 1, meta = ?2, updated_at = ?3
							  WHERE id = ?1`,
						)
						.run(id, JSON.stringify(nextMeta), nowIso);
					const held = this.getTaskSync(id)!;
					this.emitEventSync({
						ts: nowIso,
						type: "task.held",
						entityId: id,
						channel: held.channel,
						actor: me,
						payload: { id, title: held.title, status: "waiting_human", epoch: held.epoch, prompt, reasons: evaluation.reasons },
					});
					return held;
				}
			}

			const nextNeeds = hasNeeds ? parsedNeeds! : task.needs;
			const nextMeta: Record<string, unknown> = { ...task.meta };
			let nextRev = extractTaskBrief(task.meta)?.rev ?? 1;
			if (hasTitleOrBody) {
				const prevBrief = extractTaskBrief(task.meta);
				nextRev = (prevBrief?.rev ?? 1) + 1;
				nextMeta.brief = {
					sha256: computeBriefHash(nextTitle, nextBody),
					rev: nextRev,
					original_author_id: prevBrief?.original_author_id || task.created_by_id,
				} satisfies TaskBriefMeta;
			}
			const nextProv = buildUpdatedTaskProvenance(task, actor, {
				hasFor,
				nextFor: parsedFor,
				hasNeeds,
				nextNeeds,
			});
			if (nextProv) nextMeta.provenance = nextProv;

			this.db
				.prepare(
					`UPDATE tasks
					    SET title = ?2, body = ?3, needs = ?4, meta = ?5, updated_at = ?6
					  WHERE id = ?1`,
				)
				.run(id, nextTitle, nextBody, JSON.stringify(nextNeeds), JSON.stringify(nextMeta), nowIso);
			const updated = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.updated",
				entityId: id,
				channel: updated.channel,
				actor: me,
				payload: {
					id,
					title: updated.title,
					status: updated.status,
					rev: nextRev,
					needs: updated.needs,
					...(nextProv
						? {
								for: nextProv.for,
								assigned_by: nextProv.assigned_by,
								released_by: nextProv.released_by,
								needs_by: nextProv.needs_by,
							}
						: {}),
				},
			});
			return updated;
		});
	}

	async assignTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: AssignTaskOptions,
	): Promise<TaskRow> {
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const trust = inferTrustZone(me, localHost(), options.trust);
		if (trust === "external_bridge" || trust === "untrusted") {
			throw new BusError("permission_denied", `trust zone '${trust}' cannot assign tasks`);
		}
		const nextFor = normalizeAssignee(options.for);
		const actor: ProvenanceActor = { id: me.id, name: me.name, trust, at: nowIso };

		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "waiting_human") {
				throw new BusError("invalid_state", `task #${id} cannot be assigned while ${task.status}`);
			}
			if (task.status === "claimed" && nextFor === null) {
				if (task.claimed_by_id !== me.id && trust !== "human_supervisor") {
					throw new BusError(
						"permission_denied",
						`task #${id} is claimed by ${task.claimed_by_name ?? task.claimed_by_id}; only owner or human_supervisor can return it to the pool`,
					);
				}
				const provenance = buildReleasedTaskProvenance(task, actor);
				const nextMeta = { ...task.meta, provenance };
				this.db
					.prepare(
						`UPDATE tasks
						    SET status = 'open', claimed_by_id = NULL, claimed_by_name = NULL,
						        lease_expires_at = NULL, epoch = epoch + 1, meta = ?2, updated_at = ?3
						  WHERE id = ?1`,
					)
					.run(id, JSON.stringify(nextMeta), nowIso);
				const updated = this.getTaskSync(id)!;
				this.emitEventSync({
					ts: nowIso,
					type: "task.released",
					entityId: id,
					channel: updated.channel,
					actor: me,
					payload: {
						id,
						title: updated.title,
						status: "open",
						epoch: updated.epoch,
						for: null,
						assigned_by: actor,
						released_by: actor,
					},
				});
				return updated;
			}

			const nextProv = buildUpdatedTaskProvenance(task, actor, {
				hasFor: true,
				nextFor,
				hasNeeds: false,
				nextNeeds: task.needs,
			});
			const nextMeta = nextProv ? { ...task.meta, provenance: nextProv } : task.meta;
			this.db
				.prepare("UPDATE tasks SET meta = ?2, updated_at = ?3 WHERE id = ?1")
				.run(id, JSON.stringify(nextMeta), nowIso);
			const updated = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.updated",
				entityId: id,
				channel: updated.channel,
				actor: me,
				payload: {
					id,
					title: updated.title,
					status: updated.status,
					for: nextProv?.for ?? nextFor,
					assigned_by: nextProv?.assigned_by ?? null,
					released_by: nextProv?.released_by ?? null,
				},
			});
			return updated;
		});
	}

	async reserveTask(me: { id: string; name: string }, options: ReserveTaskOptions): Promise<TaskRow> {
		const paths = normalizeReservationPaths(options.paths);
		if (paths.length === 0) {
			throw new BusError("validation_error", "reserve requires at least one repo-relative path");
		}
		const reservation: TaskReservationMeta = {
			repo: normalizeRepoKey(options.repo),
			paths,
			exclusive: options.exclusive !== false,
		};
		const title = validateTaskTitle(options.title?.trim() || `Reserve ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` (+${paths.length - 3})` : ""}`);
		const body = (options.body ?? "").trim();
		const channel = normalizeChannel(options.channel);
		const labels = normalizeLabels(options.labels);
		const leaseSec = clampLeaseSeconds(options.leaseSeconds);
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const expiresIso = canonicalIso(nowMs + leaseSec * 1000);
		const meta: Record<string, unknown> = { reservation };

		return this.runImmediateSync(() => {
			const all = this.loadAllTasksSync();
			const conflicts = findReservationConflicts(all, reservation, me.id, nowMs);
			if (conflicts.length > 0) {
				throw new BusError("conflict", formatReservationConflictError(conflicts));
			}
			const res = this.db
				.prepare(
					`INSERT INTO tasks (ts, updated_at, title, body, channel, labels, status,
					                    created_by_id, created_by_name, claimed_by_id, claimed_by_name,
					                    lease_expires_at, epoch, needs, result, meta)
					 VALUES (?1, ?1, ?2, ?3, ?4, ?5, 'claimed', ?6, ?7, ?6, ?7, ?8, 1, '[]', NULL, ?9)`,
				)
				.run(nowIso, title, body, channel, JSON.stringify(labels), me.id, me.name, expiresIso, JSON.stringify(meta));
			const id = Number(res.lastInsertRowid);
			const created = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.claimed",
				entityId: id,
				channel: created.channel,
				actor: me,
				payload: { id, title: created.title, status: created.status, epoch: created.epoch, reservation },
			});
			return created;
		});
	}

	async getTask(id: number): Promise<TaskRow | null> {
		if (!Number.isInteger(id) || id <= 0) return null;
		return this.getTaskSync(id);
	}

	async listTasks(options: ListTasksOptions = {}): Promise<TaskRow[]> {
		const nowMs = options.nowMs ?? Date.now();
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		const all = this.loadAllTasksSync();
		const byId = new Map(all.map((t) => [t.id, t]));
		return all.filter((t) => taskMatchesFilter(t, byId, options, nowMs)).slice(0, limit);
	}

	async claimTask(
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: ClaimTaskOptions = {},
	): Promise<TaskRow | null> {
		const leaseSec = clampLeaseSeconds(options.leaseSeconds);
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const expiresIso = canonicalIso(nowMs + leaseSec * 1000);
		const channelFilter = normalizeChannel(options.channel);
		const labelsFilter = options.labels ? normalizeLabels(options.labels) : null;
		const claimTrust = inferTrustZone(me, localHost(), options.trust);

		return this.runImmediateSync(() => {
			const all = this.loadAllTasksSync();
			const byId = new Map(all.map((t) => [t.id, t]));

			let candidate: TaskRow | undefined;
			if (options.id !== undefined && options.id !== null) {
				candidate = byId.get(options.id);
				if (!candidate) {
					throw new BusError("task_not_found", `task #${options.id} not found`);
				}
				const eff = taskEffectiveState(candidate, byId, nowMs);
				if (eff === "waiting_human") {
					throw new BusError("invalid_state", `task #${candidate.id} is waiting_human for approval`);
				}
				if (eff === "completed" || eff === "failed" || eff === "cancelled") {
					throw new BusError("validation_error", `task #${candidate.id} is already ${eff}`);
				}
				if (eff === "claimed") {
					throw new BusError(
						"task_already_claimed",
						`task #${candidate.id} is claimed by ${candidate.claimed_by_name ?? candidate.claimed_by_id} until ${candidate.lease_expires_at}`,
					);
				}
				if (eff === "blocked") {
					throw new BusError("task_not_ready", `task #${candidate.id} is blocked by incomplete dependencies`);
				}
				if (eff !== "ready") {
					throw new BusError("invalid_state", `task #${candidate.id} cannot be claimed in state ${eff}`);
				}
				if (!taskMatchesClaimTarget(candidate, me, { for: options.for })) {
					if (!(options.force && claimTrust === "human_supervisor")) {
						const assignedTo = extractTaskProvenance(candidate.meta)?.for ?? "another peer";
						throw new BusError("permission_denied", `task #${candidate.id} is assigned to '${assignedTo}'`);
					}
				}
			} else {
				candidate = all.find(
					(t) =>
						taskEffectiveState(t, byId, nowMs) === "ready" &&
						channelMatchesPrefix(t.channel, channelFilter) &&
						labelsMatch(t.labels, labelsFilter) &&
						taskMatchesClaimTarget(t, me, { for: options.for }),
				);
				if (!candidate) return null;
			}

			const explicitReservation: TaskReservationMeta | null =
				options.paths && options.paths.length > 0
					? {
							repo: normalizeRepoKey(options.repo),
							paths: normalizeReservationPaths(options.paths),
							exclusive: options.exclusive !== false,
						}
					: null;
			const effectiveReservation = explicitReservation ?? extractTaskReservation(candidate.meta);
			if (effectiveReservation) {
				const conflicts = findReservationConflicts(all, effectiveReservation, me.id, nowMs, candidate.id);
				if (conflicts.length > 0) {
					throw new BusError("conflict", formatReservationConflictError(conflicts));
				}
			}
			const nextMetaJson = explicitReservation
				? JSON.stringify({ ...candidate.meta, reservation: explicitReservation })
				: JSON.stringify(candidate.meta);

			const res = this.db
				.prepare(
					`UPDATE tasks
					    SET status = 'claimed',
					        claimed_by_id = ?2,
					        claimed_by_name = ?3,
					        lease_expires_at = ?4,
					        epoch = epoch + 1,
					        updated_at = ?5,
					        meta = ?6
					  WHERE id = ?1
					    AND (status = 'open' OR (status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at <= ?5)))`,
				)
				.run(candidate.id, me.id, me.name, expiresIso, nowIso, nextMetaJson);
			if (Number(res.changes ?? 0) !== 1) {
				if (options.id !== undefined && options.id !== null) {
					throw new BusError("task_already_claimed", `task #${candidate.id} was claimed concurrently`);
				}
				return null;
			}
			const claimed = this.getTaskSync(candidate.id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.claimed",
				entityId: claimed.id,
				channel: claimed.channel,
				actor: me,
				payload: { id: claimed.id, title: claimed.title, status: claimed.status, epoch: claimed.epoch },
			});
			return claimed;
		});
	}

	private updateClaimedTaskSync(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		nowMs: number,
		updater: (task: TaskRow, nowIso: string) => void,
	): TaskRow {
		const nowIso = canonicalIso(nowMs);
		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "waiting_human") {
				throw new BusError("invalid_state", `task #${id} is waiting_human and cannot be updated until decided`);
			}
			if (
				task.status !== "claimed" ||
				task.claimed_by_id !== me.id ||
				task.epoch !== epoch ||
				!isLeaseActive(task, nowMs)
			) {
				throw new BusError(
					"claim_lost",
					`claim lost on task #${id} (expected epoch=${epoch} by ${me.id}; current status=${task.status}, owner=${task.claimed_by_id ?? "none"}, epoch=${task.epoch})`,
				);
			}
			updater(task, nowIso);
			return this.getTaskSync(id)!;
		});
	}

	async renewTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		leaseSeconds?: number | null,
		nowMs = Date.now(),
	): Promise<TaskRow> {
		const leaseSec = clampLeaseSeconds(leaseSeconds);
		const expiresIso = canonicalIso(nowMs + leaseSec * 1000);
		return this.updateClaimedTaskSync(id, epoch, me, nowMs, (_task, nowIso) => {
			this.db
				.prepare("UPDATE tasks SET lease_expires_at = ?2, updated_at = ?3 WHERE id = ?1")
				.run(id, expiresIso, nowIso);
		});
	}

	async completeTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs = Date.now(),
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow> {
		const cleanResult = validateTaskResult(result);
		return this.updateClaimedTaskSync(id, epoch, me, nowMs, (task, nowIso) => {
			const nextMeta =
				metaPatch && Object.keys(metaPatch).length > 0 ? { ...task.meta, ...metaPatch } : task.meta;
			this.db
				.prepare(
					"UPDATE tasks SET status = 'completed', lease_expires_at = NULL, result = ?2, updated_at = ?3, meta = ?4 WHERE id = ?1",
				)
				.run(id, cleanResult, nowIso, JSON.stringify(nextMeta));
			this.emitEventSync({
				ts: nowIso,
				type: "task.completed",
				entityId: id,
				channel: task.channel,
				actor: me,
				payload: { id, title: task.title, status: "completed", epoch: task.epoch, result: cleanResult },
			});
		});
	}

	async failTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs = Date.now(),
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow> {
		const cleanResult = validateTaskResult(result);
		return this.updateClaimedTaskSync(id, epoch, me, nowMs, (task, nowIso) => {
			const nextMeta =
				metaPatch && Object.keys(metaPatch).length > 0 ? { ...task.meta, ...metaPatch } : task.meta;
			this.db
				.prepare(
					"UPDATE tasks SET status = 'failed', lease_expires_at = NULL, result = ?2, updated_at = ?3, meta = ?4 WHERE id = ?1",
				)
				.run(id, cleanResult, nowIso, JSON.stringify(nextMeta));
			this.emitEventSync({
				ts: nowIso,
				type: "task.failed",
				entityId: id,
				channel: task.channel,
				actor: me,
				payload: { id, title: task.title, status: "failed", epoch: task.epoch, result: cleanResult },
			});
		});
	}

	async releaseTask(
		id: number,
		epoch: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		nowMs = Date.now(),
	): Promise<TaskRow> {
		return this.updateClaimedTaskSync(id, epoch, me, nowMs, (task, nowIso) => {
			const actor: ProvenanceActor = {
				id: me.id,
				name: me.name,
				trust: inferTrustZone(me, localHost()),
				at: nowIso,
			};
			const provenance = buildReleasedTaskProvenance(task, actor);
			const nextMeta = { ...task.meta, provenance };
			this.db
				.prepare(
					`UPDATE tasks
					    SET status = 'open', claimed_by_id = NULL, claimed_by_name = NULL,
					        lease_expires_at = NULL, meta = ?2, updated_at = ?3
					  WHERE id = ?1`,
				)
				.run(id, JSON.stringify(nextMeta), nowIso);
			this.emitEventSync({
				ts: nowIso,
				type: "task.released",
				entityId: id,
				channel: task.channel,
				actor: me,
				payload: {
					id,
					title: task.title,
					status: "open",
					epoch: task.epoch,
					for: null,
					assigned_by: actor,
					released_by: actor,
				},
			});
		});
	}

	async holdTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		reason: string,
		nowMs = Date.now(),
	): Promise<TaskRow> {
		const prompt = validateApprovalReason(reason);
		return this.updateClaimedTaskSync(id, epoch, me, nowMs, (task, nowIso) => {
			const approval: TaskApprovalMeta = {
				prompt,
				requested_at: nowIso,
				requested_by_id: me.id,
				requested_by_name: me.name,
			};
			const nextMeta = { ...task.meta, approval };
			this.db
				.prepare(
					`UPDATE tasks
					    SET status = 'waiting_human', lease_expires_at = NULL,
					        epoch = epoch + 1, meta = ?2, updated_at = ?3
					  WHERE id = ?1`,
				)
				.run(id, JSON.stringify(nextMeta), nowIso);
			this.emitEventSync({
				ts: nowIso,
				type: "task.held",
				entityId: id,
				channel: task.channel,
				actor: me,
				payload: { id, title: task.title, status: "waiting_human", epoch: task.epoch + 1, prompt },
			});
		});
	}

	async approveTask(
		id: number,
		me: { id: string; name: string; agent?: string | null },
		options: ApproveTaskOptions = {},
	): Promise<TaskRow> {
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const leaseSec = clampLeaseSeconds(options.leaseSeconds);
		const expiresIso = canonicalIso(nowMs + leaseSec * 1000);
		const note = options.note?.trim() || null;
		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status !== "waiting_human") {
				throw new BusError("invalid_state", `task #${id} is ${task.status}, not waiting_human`);
			}
			const prev = extractTaskApproval(task.meta);
			const pendingEdit = extractPendingBriefEdit(task.meta);
			const ownerId = task.claimed_by_id ?? prev?.requested_by_id ?? null;
			const ownerName = task.claimed_by_name ?? prev?.requested_by_name ?? null;
			if (ownerId && me.id === ownerId && !options.force) {
				throw new BusError("permission_denied", `task #${id} cannot be self-approved by ${me.name}`);
			}
			const allTasks = this.db
				.prepare<RawTaskRow>(
					`SELECT id, ts, updated_at, title, body, channel, labels, status,
					        created_by_id, created_by_name, claimed_by_id, claimed_by_name,
					        lease_expires_at, epoch, needs, result, meta
					   FROM tasks`,
				)
				.all()
				.map(toTaskRow);
			enforceTaskApprovalGuards({
				task,
				prevApproval: prev,
				actor: me,
				ownerId,
				allTasks,
				force: options.force,
				nowMs,
				action: "approve",
			});
			const approval: TaskApprovalMeta = {
				prompt: prev?.prompt ?? "",
				requested_at: prev?.requested_at ?? task.updated_at,
				requested_by_id: prev?.requested_by_id ?? ownerId ?? "",
				requested_by_name: prev?.requested_by_name ?? ownerName ?? "",
				...(prev?.required_policy ? { required_policy: prev.required_policy } : {}),
				decision: "approved",
				decided_at: nowIso,
				decided_by_id: me.id,
				decided_by_name: me.name,
				decided_by_agent: me.agent ?? null,
				note,
			};
			const nextMeta: Record<string, unknown> = { ...task.meta, approval };
			let nextTitle = task.title;
			let nextBody = task.body;
			let nextStatus: TaskStatus = "claimed";
			let nextOwnerId = ownerId;
			let nextOwnerName = ownerName;
			let nextLease: string | null = expiresIso;
			if (pendingEdit) {
				const prevBrief = extractTaskBrief(task.meta);
				nextTitle = pendingEdit.title;
				nextBody = pendingEdit.body;
				nextMeta.brief = {
					sha256: pendingEdit.sha256,
					rev: (prevBrief?.rev ?? 1) + 1,
					original_author_id: prevBrief?.original_author_id || task.created_by_id,
				} satisfies TaskBriefMeta;
				delete nextMeta.pending_brief_edit;
				if (pendingEdit.prev_status === "open" && !task.claimed_by_id) {
					nextStatus = "open";
					nextOwnerId = null;
					nextOwnerName = null;
					nextLease = null;
				}
			}
			this.db
				.prepare(
					`UPDATE tasks
					    SET title = ?2, body = ?3, status = ?4, claimed_by_id = ?5, claimed_by_name = ?6,
					        lease_expires_at = ?7, epoch = epoch + 1, meta = ?8, updated_at = ?9
					  WHERE id = ?1 AND status = 'waiting_human'`,
				)
				.run(id, nextTitle, nextBody, nextStatus, nextOwnerId, nextOwnerName, nextLease, JSON.stringify(nextMeta), nowIso);
			const updated = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.approved",
				entityId: id,
				channel: updated.channel,
				actor: me,
				payload: { id, title: updated.title, status: updated.status, epoch: updated.epoch, note },
			});
			return updated;
		});
	}

	async rejectTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: RejectTaskOptions = {},
	): Promise<TaskRow> {
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = canonicalIso(nowMs);
		const note = options.note?.trim() || null;
		const reopen = Boolean(options.reopen);
		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status !== "waiting_human") {
				throw new BusError("invalid_state", `task #${id} is ${task.status}, not waiting_human`);
			}
			const prev = extractTaskApproval(task.meta);
			const pendingEdit = extractPendingBriefEdit(task.meta);
			const ownerId = task.claimed_by_id ?? prev?.requested_by_id ?? null;
			const ownerName = task.claimed_by_name ?? prev?.requested_by_name ?? null;
			if (ownerId && me.id === ownerId && !options.force) {
				throw new BusError("permission_denied", `task #${id} cannot be self-rejected by ${me.name}`);
			}
			enforceTaskApprovalGuards({
				task,
				prevApproval: prev,
				actor: me,
				ownerId,
				allTasks: [],
				force: options.force,
				nowMs,
				action: "reject",
			});
			const approval: TaskApprovalMeta = {
				prompt: prev?.prompt ?? "",
				requested_at: prev?.requested_at ?? task.updated_at,
				requested_by_id: prev?.requested_by_id ?? ownerId ?? "",
				requested_by_name: prev?.requested_by_name ?? ownerName ?? "",
				...(prev?.required_policy ? { required_policy: prev.required_policy } : {}),
				decision: "rejected",
				decided_at: nowIso,
				decided_by_id: me.id,
				decided_by_name: me.name,
				decided_by_agent: me.agent ?? null,
				note,
			};
			const nextMeta: Record<string, unknown> = { ...task.meta, approval };
			delete nextMeta.pending_brief_edit;
			const restoreOpen = reopen || Boolean(pendingEdit && pendingEdit.prev_status === "open" && !task.claimed_by_id);
			if (restoreOpen) {
				const actor: ProvenanceActor = {
					id: me.id,
					name: me.name,
					trust: inferTrustZone(me, localHost()),
					at: nowIso,
				};
				nextMeta.provenance = buildReleasedTaskProvenance(task, actor);
				this.db
					.prepare(
						`UPDATE tasks
						    SET status = 'open', claimed_by_id = NULL, claimed_by_name = NULL,
						        lease_expires_at = NULL, epoch = epoch + 1, meta = ?2, updated_at = ?3
						  WHERE id = ?1 AND status = 'waiting_human'`,
					)
					.run(id, JSON.stringify(nextMeta), nowIso);
			} else {
				const cleanResult = validateTaskResult(note ?? "rejected by human");
				this.db
					.prepare(
						`UPDATE tasks
						    SET status = 'failed', lease_expires_at = NULL, result = ?2,
						        epoch = epoch + 1, meta = ?3, updated_at = ?4
						  WHERE id = ?1 AND status = 'waiting_human'`,
					)
					.run(id, cleanResult, JSON.stringify(nextMeta), nowIso);
			}
			const updated = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.rejected",
				entityId: id,
				channel: updated.channel,
				actor: me,
				payload: { id, title: updated.title, status: updated.status, epoch: updated.epoch, note, reopen },
			});
			return updated;
		});
	}

	async cancelTask(id: number, me: { id: string; name: string }): Promise<TaskRow> {
		const nowIso = canonicalIso();
		return this.runImmediateSync(() => {
			const task = this.getTaskSync(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed") {
				throw new BusError("validation_error", `cannot cancel task #${id}: already ${task.status}`);
			}
			if (task.status === "cancelled") return task;
			this.db
				.prepare(
					`UPDATE tasks
					    SET status = 'cancelled', claimed_by_id = NULL, claimed_by_name = NULL,
					        lease_expires_at = NULL, updated_at = ?2
					  WHERE id = ?1`,
				)
				.run(id, nowIso);
			const updated = this.getTaskSync(id)!;
			this.emitEventSync({
				ts: nowIso,
				type: "task.cancelled",
				entityId: id,
				channel: updated.channel,
				actor: me,
				payload: { id, title: updated.title, status: "cancelled", epoch: updated.epoch },
			});
			return updated;
		});
	}

	private getScheduledSync(id: number): ScheduledMessageRow | null {
		const row = this.db
			.prepare<RawScheduledRow>(
				`SELECT id, created_at, deliver_at, from_id, from_name, to_ref, kind, text,
				        reply_to, channel, labels, meta, status, delivered_message_id, error
				   FROM scheduled_messages WHERE id = ?1`,
			)
			.get(id);
		return row ? toScheduledRow(row) : null;
	}

	async scheduleMessage(
		me: { id: string; name: string },
		options: ScheduleMessageOptions,
	): Promise<ScheduledMessageRow> {
		const kind = (options.kind ?? "note") as Kind;
		if (!KINDS.includes(kind)) throw new BusError("validation_error", `unknown kind '${kind}'`);
		const body = options.text?.trim();
		if (!body) throw new BusError("validation_error", "empty message");
		const ref = (options.to ?? "").trim();
		if (!ref) throw new BusError("validation_error", "schedule needs a recipient");

		const nowMs = options.nowMs ?? Date.now();
		const createdAt = canonicalIso(nowMs);
		const deliverAt = resolveDeliverAtIso({
			deliverInSeconds: options.deliverInSeconds,
			deliverAt: options.deliverAt,
			nowMs,
		});

		const channelFromTo = parseChannelRef(ref);
		const channelFromOpt = normalizeChannel(options.channel);
		if (channelFromTo && channelFromOpt && channelFromTo !== channelFromOpt) {
			throw new BusError(
				"validation_error",
				`conflicting channels: target '#${channelFromTo}' vs channel '${channelFromOpt}'`,
			);
		}
		let channel: string | null = channelFromTo ?? channelFromOpt;
		const labels = normalizeLabels(options.labels);

		const replyTo = options.replyTo ?? null;
		if (replyTo !== null) {
			const parent = await this.getMessage(replyTo);
			if (!parent) throw new BusError("validation_error", `reply_to message #${replyTo} does not exist`);
			if (channel === null && parent.channel) channel = parent.channel;
		}

		// Eager target resolution for direct recipients & 'last'
		let canonicalToRef: string;
		if (channelFromTo !== null) {
			canonicalToRef = `#${channelFromTo}`;
		} else if (/^(all|broadcast|\*)$/i.test(ref)) {
			canonicalToRef = channel ? `#${channel}` : "all";
		} else if (/^host:(.+)$/i.test(ref)) {
			canonicalToRef = ref;
		} else if (/^last$/i.test(ref)) {
			const other = await this.lastCounterpart(me.id);
			if (!other) throw new BusError("validation_error", "no previous counterpart to reply to");
			canonicalToRef = other.id;
		} else {
			const matches = await this.findSessions(ref);
			const exact = matches.filter((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase());
			if (exact.length !== 1 && matches.length > 1) {
				throw new BusError(
					"validation_error",
					`'${ref}' is ambiguous: ${matches.map((s) => `${s.name} (${s.id.slice(0, 8)})`).join(", ")}`,
				);
			}
			const chosen = exact[0] ?? matches[0];
			if (chosen) {
				canonicalToRef = chosen.id;
			} else {
				const participant = this.findParticipant(ref);
				if (!participant) {
					const roster = await this.listSessions(10);
					throw new BusError(
						"validation_error",
						`no session matches '${ref}'. Roster: ${roster.map((s) => s.name).join(", ") || "(empty)"}`,
					);
				}
				canonicalToRef = participant.id;
			}
		}

		const schedMeta: Record<string, unknown> = { ...(options.meta ?? {}) };
		const cleanData = validateMessageData(options.data !== undefined ? options.data : schedMeta.data);
		if (cleanData !== undefined) schedMeta.data = cleanData;
		else delete schedMeta.data;

		return this.runImmediateSync(() => {
			const res = this.db
				.prepare(
					`INSERT INTO scheduled_messages (created_at, deliver_at, from_id, from_name, to_ref, kind, text,
					                                 reply_to, channel, labels, meta, status, delivered_message_id, error)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', NULL, NULL)`,
				)
				.run(
					createdAt,
					deliverAt,
					me.id,
					me.name,
					canonicalToRef,
					kind,
					body,
					replyTo,
					channel,
					JSON.stringify(labels),
					JSON.stringify(schedMeta),
				);
			return this.getScheduledSync(Number(res.lastInsertRowid))!;
		});
	}

	async listScheduled(options: ListScheduledOptions = {}): Promise<ScheduledMessageRow[]> {
		const status = options.status ?? "pending";
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		const rows = this.db
			.prepare<RawScheduledRow>(
				`SELECT id, created_at, deliver_at, from_id, from_name, to_ref, kind, text,
				        reply_to, channel, labels, meta, status, delivered_message_id, error
				   FROM scheduled_messages
				  ORDER BY deliver_at ASC, id ASC`,
			)
			.all()
			.map(toScheduledRow);
		return rows
			.filter((r) => {
				if (status !== "all" && r.status !== status) return false;
				if (options.fromId && r.from_id !== options.fromId) return false;
				if (options.visibleToId && r.from_id !== options.visibleToId && r.to_ref !== options.visibleToId) {
					return false;
				}
				return true;
			})
			.slice(0, limit);
	}

	async cancelScheduled(
		id: number,
		me: { id: string; name: string },
		options: { force?: boolean } = {},
	): Promise<ScheduledMessageRow> {
		return this.runImmediateSync(() => {
			const row = this.getScheduledSync(id);
			if (!row) throw new BusError("validation_error", `scheduled message #${id} not found`);
			if (!options.force && row.from_id !== me.id) {
				throw new BusError("validation_error", `scheduled message #${id} not found`);
			}
			if (row.status === "cancelled") return row;
			if (row.status !== "pending") {
				throw new BusError("validation_error", `cannot cancel scheduled message #${id}: already ${row.status}`);
			}
			this.db.prepare("UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ?1").run(id);
			return this.getScheduledSync(id)!;
		});
	}

	async materializeDue(nowMs = Date.now()): Promise<MessageRow[]> {
		const nowIso = canonicalIso(nowMs);
		return this.runImmediateSync(() => {
			const due = this.db
				.prepare<RawScheduledRow>(
					`SELECT id, created_at, deliver_at, from_id, from_name, to_ref, kind, text,
					        reply_to, channel, labels, meta, status, delivered_message_id, error
					   FROM scheduled_messages
					  WHERE status = 'pending' AND deliver_at <= ?1
					  ORDER BY deliver_at ASC, id ASC`,
				)
				.all(nowIso)
				.map(toScheduledRow);
			if (due.length === 0) return [];

			const delivered: MessageRow[] = [];
			for (const item of due) {
				let targetId: string | null = null;
				let channel = item.channel;
				let failureError: string | null = null;

				if (/^(all|broadcast|\*)$/i.test(item.to_ref)) {
					targetId = null;
				} else if (item.to_ref.startsWith("#") || /^channel:/i.test(item.to_ref)) {
					targetId = null;
					channel = normalizeChannel(item.to_ref);
				} else if (/^host:(.+)$/i.test(item.to_ref)) {
					const hostName = /^host:(.+)$/i.exec(item.to_ref)![1]!;
					const hostRows = this.db
						.prepare<RawSessionRow>(
							`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
							   FROM sessions WHERE lower(host) = lower(?1) ORDER BY last_seen DESC`,
						)
						.all(hostName)
						.map((r) => toSessionRow(r, nowMs))
						.filter(alive);
					if (hostRows.length === 0) {
						failureError = `no live session on host '${hostName}'`;
					} else {
						targetId = hostRows[0]!.id;
					}
				} else {
					// Eagerly resolved canonical session_id — deliver even if currently offline
					targetId = item.to_ref;
				}

				if (failureError) {
					this.db
						.prepare("UPDATE scheduled_messages SET status = 'failed', error = ?2 WHERE id = ?1 AND status = 'pending'")
						.run(item.id, failureError);
					continue;
				}

				let threadId: number | null = null;
				if (item.reply_to !== null) {
					const parent = this.db
						.prepare<{ id: number; thread_id: number | null }>("SELECT id, thread_id FROM messages WHERE id = ?1")
						.get(item.reply_to);
					threadId = parent ? (parent.thread_id ?? parent.id) : item.reply_to;
				}

				const ins = this.db
					.prepare(
						`INSERT INTO messages (ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
					)
					.run(
						nowIso,
						item.from_id,
						item.from_name,
						targetId,
						item.kind,
						item.text,
						item.reply_to,
						channel,
						threadId,
						JSON.stringify(item.labels),
						JSON.stringify({ ...item.meta, scheduled_id: item.id }),
					);
				const newId = Number(ins.lastInsertRowid);
				this.db
					.prepare(
						"UPDATE scheduled_messages SET status = 'delivered', delivered_message_id = ?2 WHERE id = ?1 AND status = 'pending'",
					)
					.run(item.id, newId);
				const rawMsg = this.db
					.prepare<RawMessageRow>(
						`SELECT id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
						   FROM messages WHERE id = ?1`,
					)
					.get(newId);
				if (rawMsg) {
					const row = toMessageRow(rawMsg);
					this.emitEventSync({
						ts: nowIso,
						type: "message.created",
						entityId: row.id,
						channel: row.channel ?? null,
						actor: { id: row.from_id, name: row.from_name },
						visFromId: row.from_id,
						visToId: row.to_id,
						payload: {
							id: row.id,
							kind: row.kind,
							to_id: row.to_id,
							reply_to: row.reply_to,
							thread_id: row.thread_id ?? row.id,
							labels: row.labels ?? {},
							text: row.text,
							meta: sanitizeMetaForEvent(row.meta),
						},
					});
					delivered.push(row);
				}
			}
			return delivered;
		});
	}

	async pruneAll(days = 14): Promise<PruneReport> {
		const cutoff = canonicalIso(Date.now() - days * 86400 * 1000);
		return this.runImmediateSync(() => {
			const rxBefore = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM reactions").get()?.c ?? 0);
			// Protect pinned blackboard messages (`labels.pin` set) from routine age-based pruning
			const oldMsgs = this.db
				.prepare<{ id: number; labels: string }>("SELECT id, labels FROM messages WHERE ts < ?1")
				.all(cutoff);
			const delMsg = this.db.prepare("DELETE FROM messages WHERE id = ?1");
			let removedMessages = 0;
			for (const m of oldMsgs) {
				const lbls = parseJsonLabels(m.labels);
				if (lbls.pin && lbls.pin.toLowerCase() !== "false") continue;
				removedMessages += Number(delMsg.run(m.id).changes ?? 0);
			}
			const rxAfter = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM reactions").get()?.c ?? 0);
			const allTasks = this.loadAllTasksSync();
			const referenced = new Set<number>();
			for (const task of allTasks) {
				for (const depId of task.needs) referenced.add(depId);
			}
			const delTask = this.db.prepare("DELETE FROM tasks WHERE id = ?1");
			let removedTasks = 0;
			for (const task of allTasks) {
				if (
					(task.status === "completed" || task.status === "failed" || task.status === "cancelled") &&
					task.updated_at < cutoff &&
					!referenced.has(task.id)
				) {
					removedTasks += Number(delTask.run(task.id).changes ?? 0);
				}
			}
			const schedRes = this.db
				.prepare(
					`DELETE FROM scheduled_messages
					  WHERE status IN ('delivered', 'cancelled', 'failed') AND deliver_at < ?1`,
				)
				.run(cutoff);
			const evRes = this.db.prepare("DELETE FROM events WHERE ts < ?1").run(cutoff);
			return {
				messages: removedMessages,
				tasks: removedTasks,
				scheduled: Number(schedRes.changes ?? 0),
				reactions: Math.max(0, rxBefore - rxAfter),
				blobs: 0,
				events: Number(evRes.changes ?? 0),
			};
		});
	}

	async prune(days = 14): Promise<number> {
		const report = await this.pruneAll(days);
		return report.messages;
	}

	async sweepSessions(): Promise<number> {
		return this.runImmediateSync(() => {
			const rows = this.db
				.prepare<RawSessionRow>(
					`SELECT id, name, host, agent, cwd, model, label, activity, status, pid, version, started_at, last_seen, meta
					   FROM sessions`,
				)
				.all();
			const now = Date.now();
			const gone = rows.map((row) => toSessionRow(row, now)).filter((row) => !alive(row));
			if (gone.length === 0) return 0;
			const del = this.db.prepare("DELETE FROM sessions WHERE id = ?1");
			let removed = 0;
			for (const row of gone) {
				removed += Number(del.run(row.id).changes ?? 0);
			}
			return removed;
		});
	}

	async stats(): Promise<BusStats> {
		const sessions = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0);
		const messages = Number(this.db.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
		const live = (await this.listSessions(500)).length;
		const allTasks = this.loadAllTasksSync();
		const byId = new Map(allTasks.map((t) => [t.id, t]));
		const nowMs = Date.now();
		let openTasks = 0;
		let claimedTasks = 0;
		let waitingHumanTasks = 0;
		for (const t of allTasks) {
			const eff = taskEffectiveState(t, byId, nowMs);
			if (eff === "ready" || eff === "blocked") openTasks++;
			else if (eff === "claimed") claimedTasks++;
			else if (eff === "waiting_human") waitingHumanTasks++;
		}
		const pendingScheduled = Number(
			this.db
				.prepare<{ c: number }>("SELECT COUNT(*) AS c FROM scheduled_messages WHERE status = 'pending'")
				.get()?.c ?? 0,
		);
		return {
			sessions,
			live,
			messages,
			tasks: allTasks.length,
			open_tasks: openTasks,
			claimed_tasks: claimedTasks,
			waiting_human_tasks: waitingHumanTasks,
			pending_scheduled: pendingScheduled,
		};
	}
}
