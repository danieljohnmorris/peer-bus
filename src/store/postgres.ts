/**
 * Postgres / Neon storage backend for peer-bus, using Bun's built-in `Bun.SQL`.
 * Schema: `schema.sql`.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DB_QUERY_MS } from "../protocol.ts";
import {
	KINDS,
	alive,
	sleep,
	type BusStats,
	type BusStore,
	type HeartbeatOptions,
	type Identity,
	type Kind,
	type LivenessFields,
	type MessageRow,
	type SendResult,
	type SessionRow,
} from "./types.ts";

export interface DbClient {
	unsafe<T = Record<string, unknown>>(query: string, params?: unknown[]): Promise<T[]>;
	begin?<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
	close(options?: { timeout?: number }): Promise<void>;
}

type SqlCtor = new (url: string, options?: unknown) => DbClient;

function sqlConstructor(): SqlCtor | undefined {
	const scope: unknown = globalThis;
	if (typeof scope !== "object" || scope === null || !("Bun" in scope)) return undefined;
	const bun = scope.Bun;
	if (typeof bun !== "object" || bun === null || !("SQL" in bun)) return undefined;
	const candidate = bun.SQL;
	return typeof candidate === "function" ? (candidate as SqlCtor) : undefined;
}

function envFileCandidates(homeDir?: string, explicitEnvFile?: string): string[] {
	const direct = explicitEnvFile?.trim();
	if (direct) return [direct];
	const explicit = process.env.PEER_BUS_ENV?.trim() || process.env.OMP_BUS_ENV?.trim();
	if (explicit) return [explicit];
	return [join(homeDir ?? homedir(), ".config", "peer-bus", "postgres.env")];
}

function readEnvFileUrl(homeDir?: string, explicitEnvFile?: string): string | undefined {
	for (const file of envFileCandidates(homeDir, explicitEnvFile)) {
		if (!existsSync(file)) continue;
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const match = /^\s*(?:export\s+)?(?:PEER_BUS_URL|OMP_PEER_BUS_URL|DATABASE_URL|NEON_URL)\s*=\s*(.+)$/m.exec(
			content,
		);
		const url = match?.[1]?.trim().replace(/^["']|["']$/g, "").trim();
		if (url) return url;
	}
	return undefined;
}

export function hasEnvFileUrl(homeDir?: string, explicitEnvFile?: string): boolean {
	return Boolean(readEnvFileUrl(homeDir, explicitEnvFile));
}

export function resolvePostgresUrl(explicitUrl?: string, explicitEnvFile?: string): string {
	const direct = explicitUrl?.trim();
	if (direct) return direct;
	if (explicitEnvFile?.trim()) {
		const fromExplicitFile = readEnvFileUrl(undefined, explicitEnvFile);
		if (fromExplicitFile) return fromExplicitFile;
		throw new Error(`peer-bus: no Postgres URL found in ${explicitEnvFile}`);
	}
	const fromEnv =
		process.env.PEER_BUS_URL?.trim() ||
		process.env.OMP_PEER_BUS_URL?.trim() ||
		process.env.NEON_URL?.trim();
	if (fromEnv) return fromEnv;
	const fromFile = readEnvFileUrl();
	if (fromFile) return fromFile;
	throw new Error(
		`peer-bus: no Postgres URL. Set PEER_BUS_URL (or ~/.config/peer-bus/postgres.env), or use PEER_BUS_BACKEND=sqlite|md.`,
	);
}

function numeric(row: MessageRow): MessageRow {
	row.id = Number(row.id);
	row.reply_to = row.reply_to === null ? null : Number(row.reply_to);
	return row;
}

export class PostgresBusStore implements BusStore {
	readonly kind = "postgres" as const;
	private readonly explicitUrl?: string;
	private readonly explicitEnvFile?: string;
	private client: DbClient | undefined;

	constructor(explicitUrl?: string, explicitEnvFile?: string) {
		this.explicitUrl = explicitUrl;
		this.explicitEnvFile = explicitEnvFile;
	}

	private db(): DbClient {
		if (this.client) return this.client;
		const Ctor = sqlConstructor();
		if (!Ctor) throw new Error("peer-bus: Bun.SQL is unavailable — Postgres backend needs the bun runtime");
		this.client = new Ctor(resolvePostgresUrl(this.explicitUrl, this.explicitEnvFile), { max: 2, idleTimeout: 30 });
		return this.client;
	}

	private async query<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
		const run = this.db().unsafe<T>(text, params);
		const giveUp = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			void this.close();
			giveUp.reject(
				new Error(`peer-bus: no answer from Postgres within ${DB_QUERY_MS}ms — discarding the pool`),
			);
		}, DB_QUERY_MS);
		try {
			return await Promise.race([run, giveUp.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	async close(): Promise<void> {
		const current = this.client;
		this.client = undefined;
		if (!current) return;
		try {
			await current.close({ timeout: 1 });
		} catch {
			// closing a suspended Neon connection can throw
		}
	}

	async migrate(): Promise<void> {
		const candidates = [
			fileURLToPath(new URL("../../schema.sql", import.meta.url)),
			fileURLToPath(new URL("../schema.sql", import.meta.url)),
		];
		const file = candidates.find((candidate) => existsSync(candidate));
		if (!file) throw new Error(`peer-bus: could not locate schema.sql (checked ${candidates.join(", ")})`);
		const ddl = readFileSync(file, "utf8");
		await this.db().unsafe(ddl);
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		await this.query(
			`insert into bus.sessions (id, name, host, agent, cwd, model, pid, label, activity, status, version, last_seen)
			 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::text, 'idle'), $11, now())
			 on conflict (id) do update set
			   name      = excluded.name,
			   host      = excluded.host,
			   agent     = coalesce($4::text, bus.sessions.agent),
			   cwd       = excluded.cwd,
			   model     = excluded.model,
			   pid       = excluded.pid,
			   label     = coalesce($8::text, bus.sessions.label),
			   activity  = coalesce($9::text, bus.sessions.activity),
			   status    = coalesce($10::text, bus.sessions.status),
			   version   = coalesce($11::text, bus.sessions.version),
			   last_seen = now()`,
			[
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
			],
		);
	}

	async setStatus(id: string, status: string): Promise<void> {
		await this.query("update bus.sessions set status = $2, last_seen = now() where id = $1", [id, status]);
	}

	async listSessions(limit = 40): Promise<SessionRow[]> {
		const rows = await this.query<SessionRow>(
			`select id, name, host, agent, cwd, model, label, activity, status, pid, version,
			        started_at, last_seen,
			        extract(epoch from (now() - last_seen))::int as age_seconds
			   from bus.sessions
			  order by last_seen desc
			  limit $1`,
			[limit],
		);
		return rows.filter(alive);
	}

	async findSessions(reference: string): Promise<SessionRow[]> {
		const ref = reference.trim();
		if (!ref) return [];
		const hostRef = /^host:(.+)$/i.exec(ref);
		const rows = hostRef
			? await this.query<SessionRow>(
					`select id, name, host, agent, cwd, model, label, activity, status, pid, version,
					        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
					   from bus.sessions where lower(host) = lower($1) order by last_seen desc`,
					[hostRef[1]],
				)
			: await this.query<SessionRow>(
					`select id, name, host, agent, cwd, model, label, activity, status, pid, version,
					        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
					   from bus.sessions
					  where id = $1 or lower(name) = lower($1) or lower(name) like lower($1) || '%'
					  order by (id = $1) desc, (lower(name) = lower($1)) desc, last_seen desc
					  limit 5`,
					[ref],
				);
		return rows.filter(alive);
	}

	async lastCounterpart(meId: string): Promise<{ id: string; name: string } | null> {
		const rows = await this.query<{ from_id: string; from_name: string }>(
			`select from_id, from_name from bus.messages
			  where from_id <> $1 and (to_id is null or to_id = $1)
			  order by id desc limit 1`,
			[meId],
		);
		const row = rows[0];
		return row ? { id: row.from_id, name: row.from_name } : null;
	}

	private async findParticipant(ref: string): Promise<{ id: string; name: string; host: string } | null> {
		const rows = await this.query<{ from_id: string; from_name: string; host: string | null }>(
			`select m.from_id, m.from_name, s.host
			   from bus.messages m
			   left join bus.sessions s on s.id = m.from_id
			  where m.from_id = $1 or lower(m.from_name) = lower($1)
			  order by m.id desc
			  limit 1`,
			[ref],
		);
		const row = rows[0];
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
			const peers = await this.query<LivenessFields & { id: string; name: string; host: string }>(
				`select id, name, host, status, pid,
				        extract(epoch from (now() - last_seen))::int as age_seconds
				   from bus.sessions where id <> $1`,
				[me.id],
			);
			recipients = peers.filter(alive).map((row) => ({ id: row.id, name: row.name, host: row.host }));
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
				const participant = await this.findParticipant(ref);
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

		const rows = await this.query<{ id: string }>(
			`insert into bus.messages (from_id, from_name, to_id, kind, text, reply_to, meta)
			 values ($1, $2, $3, $4, $5, $6, $7::text::jsonb)
			 returning id`,
			[me.id, me.name, target, kind, body, options.replyTo ?? null, JSON.stringify(options.meta ?? {})],
		);
		return { id: Number(rows[0]?.id ?? 0), broadcast: target === null, recipients };
	}

	async poll(
		reader: string,
		sessionId: string,
		limit = 25,
		options: { all?: boolean } = {},
	): Promise<MessageRow[]> {
		const cursor = await this.query<{ last_id: string }>(
			"select last_id from bus.cursors where reader = $1 and session_id = $2",
			[reader, sessionId],
		);
		const last = Number(cursor[0]?.last_id ?? 0);
		const rows = (
			await this.query<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
				   from bus.messages where id > $1 order by id asc limit $2`,
				[last, limit],
			)
		).map(numeric);
		const newest = rows.length ? Number(rows[rows.length - 1]!.id) : last;
		if (newest > last) {
			await this.query(
				`insert into bus.cursors (reader, session_id, last_id, updated_at)
				 values ($1, $2, $3, now())
				 on conflict (reader, session_id) do update set last_id = $3, updated_at = now()`,
				[reader, sessionId, newest],
			);
		}
		if (options.all) return rows;
		return rows.filter((row) => row.from_id !== sessionId && (row.to_id === null || row.to_id === sessionId));
	}

	async initCursor(reader: string, sessionId: string): Promise<void> {
		await this.query(
			`insert into bus.cursors (reader, session_id, last_id)
			 values ($1, $2, coalesce((select max(id) from bus.messages), 0))
			 on conflict (reader, session_id) do nothing`,
			[reader, sessionId],
		);
	}

	async recent(sessionId: string, limit = 20): Promise<MessageRow[]> {
		const rows = await this.query<MessageRow>(
			`select id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
			   from bus.messages
			  where from_id = $1 or to_id = $1 or to_id is null
			  order by id desc limit $2`,
			[sessionId, limit],
		);
		return rows.map(numeric);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		const rows = await this.query<MessageRow>(
			`select id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
			   from bus.messages where id = $1`,
			[id],
		);
		return rows[0] ? numeric(rows[0]) : null;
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
			const rows = await this.query<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, meta
				   from bus.messages
				  where reply_to = $1 and id > coalesce((select last_id from bus.cursors where reader = $2 and session_id = $3), 0)
				  order by id asc limit 1`,
				[replyTo, reader, sessionId],
			);
			const hit = rows[0];
			if (hit) {
				await this.poll(reader, sessionId, 50);
				return numeric(hit);
			}
			if (Date.now() >= deadline) return null;
			await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())));
		}
	}

	async prune(days = 14): Promise<number> {
		const rows = await this.query<{ id: string }>(
			`delete from bus.messages where ts < now() - ($1 || ' days')::interval returning id`,
			[String(days)],
		);
		return rows.length;
	}

	async sweepSessions(): Promise<number> {
		const rows = await this.query<SessionRow>(
			`select id, name, host, cwd, model, label, activity, status, pid, version,
			        started_at, last_seen,
			        extract(epoch from (now() - last_seen))::int as age_seconds
			   from bus.sessions`,
		);
		const gone = rows.filter((row) => !alive(row));
		if (gone.length === 0) return 0;
		const removed = await this.query<{ id: string }>(
			`delete from bus.sessions
			  where id = any(array(select jsonb_array_elements_text($1::text::jsonb)))
			  returning id`,
			[JSON.stringify(gone.map((row) => row.id))],
		);
		return removed.length;
	}

	async stats(): Promise<BusStats> {
		const rows = await this.query<{ sessions: string; messages: string }>(
			`select (select count(*) from bus.sessions) as sessions,
			        (select count(*) from bus.messages) as messages`,
		);
		const row = rows[0];
		const live = (await this.listSessions(500)).length;
		return { sessions: Number(row?.sessions ?? 0), live, messages: Number(row?.messages ?? 0) };
	}
}
