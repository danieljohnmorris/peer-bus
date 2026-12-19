/**
 * Postgres / Neon storage backend for peer-bus, using Bun's built-in `Bun.SQL`.
 * Schema: `schema.sql`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractAttachmentsFromMeta, validateAttachmentMetaList } from "../attachments.ts";
import { DB_QUERY_MS } from "../protocol.ts";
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
	type LivenessFields,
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
	row.reply_to = row.reply_to === null || row.reply_to === undefined ? null : Number(row.reply_to);
	row.channel = row.channel ?? null;
	row.thread_id = row.thread_id === null || row.thread_id === undefined ? null : Number(row.thread_id);
	row.labels = normalizePgLabels(row.labels);
	row.meta = normalizePgJsonObj(row.meta);
	return row;
}

function normalizePgSession(row: SessionRow & { meta?: unknown }): SessionRow {
	const metaObj = normalizePgJsonObj(row.meta);
	const profile = extractSessionProfile(metaObj);
	return {
		...row,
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

function normalizePgJsonObj(raw: unknown): Record<string, unknown> {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch {
			// ignore
		}
	}
	return {};
}

function normalizePgLabels(raw: unknown): Record<string, string> {
	const obj = normalizePgJsonObj(raw);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

function normalizePgNumbers(raw: unknown): number[] {
	if (Array.isArray(raw)) return raw.map(Number).filter((n) => Number.isInteger(n) && n > 0);
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) return parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0);
		} catch {
			// ignore
		}
	}
	return [];
}

function normalizePgTimestamp(raw: unknown): string {
	if (raw instanceof Date) return raw.toISOString();
	if (typeof raw === "string" && raw) {
		const ms = Date.parse(raw);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : raw;
	}
	return new Date().toISOString();
}

function normalizePgScheduledRow(raw: Record<string, unknown>): ScheduledMessageRow {
	return {
		id: Number(raw.id),
		created_at: normalizePgTimestamp(raw.created_at),
		deliver_at: normalizePgTimestamp(raw.deliver_at),
		from_id: String(raw.from_id ?? ""),
		from_name: String(raw.from_name ?? ""),
		to_ref: String(raw.to_ref ?? ""),
		kind: String(raw.kind ?? "note") as Kind,
		text: String(raw.text ?? ""),
		reply_to: raw.reply_to === null || raw.reply_to === undefined ? null : Number(raw.reply_to),
		channel: raw.channel === null || raw.channel === undefined ? null : String(raw.channel),
		labels: normalizePgLabels(raw.labels),
		meta: normalizePgJsonObj(raw.meta),
		status: String(raw.status ?? "pending") as ScheduledStatus,
		delivered_message_id:
			raw.delivered_message_id === null || raw.delivered_message_id === undefined
				? null
				: Number(raw.delivered_message_id),
		error: raw.error === null || raw.error === undefined ? null : String(raw.error),
	};
}

function normalizePgTaskRow(raw: Record<string, unknown>): TaskRow {
	const leaseRaw = raw.lease_expires_at;
	return {
		id: Number(raw.id),
		ts: normalizePgTimestamp(raw.ts),
		updated_at: normalizePgTimestamp(raw.updated_at ?? raw.ts),
		title: String(raw.title ?? ""),
		body: String(raw.body ?? ""),
		channel: raw.channel === null || raw.channel === undefined ? null : String(raw.channel),
		labels: normalizePgLabels(raw.labels),
		status: String(raw.status ?? "open") as TaskStatus,
		created_by_id: String(raw.created_by_id ?? ""),
		created_by_name: String(raw.created_by_name ?? ""),
		claimed_by_id: raw.claimed_by_id === null || raw.claimed_by_id === undefined ? null : String(raw.claimed_by_id),
		claimed_by_name:
			raw.claimed_by_name === null || raw.claimed_by_name === undefined ? null : String(raw.claimed_by_name),
		lease_expires_at: leaseRaw === null || leaseRaw === undefined ? null : normalizePgTimestamp(leaseRaw),
		epoch: Number(raw.epoch ?? 0),
		needs: normalizePgNumbers(raw.needs),
		result: raw.result === null || raw.result === undefined ? null : String(raw.result),
		meta: normalizePgJsonObj(raw.meta),
	};
}

function mapPgError(error: unknown): unknown {
	const code = (error as { code?: string; errno?: string })?.code ?? (error as { errno?: string })?.errno;
	const msg = error instanceof Error ? error.message : String(error);
	if (
		code === "42P01" ||
		code === "42703" ||
		/relation "bus\.(tasks|scheduled_messages|reactions|events)" does not exist/i.test(msg)
	) {
		return new Error(`peer-bus: Postgres schema outdated — run \`peer-bus migrate\` (${msg})`);
	}
	return error;
}

export class PostgresBusStore implements BusStore {
	readonly kind = "postgres" as const;
	private readonly explicitUrl?: string;
	private readonly explicitEnvFile?: string;
	private readonly injectedClient?: DbClient;
	private readonly maxConnections: number;
	private client: DbClient | undefined;

	constructor(
		explicitUrl?: string,
		explicitEnvFile?: string,
		injectedClient?: DbClient,
		options: { maxConnections?: number } = {},
	) {
		this.explicitUrl = explicitUrl;
		this.explicitEnvFile = explicitEnvFile;
		this.injectedClient = injectedClient;
		this.maxConnections = Math.max(1, Math.min(20, options.maxConnections ?? 2));
		if (injectedClient) this.client = injectedClient;
	}

	private db(): DbClient {
		if (this.client) return this.client;
		const Ctor = sqlConstructor();
		if (!Ctor) throw new Error("peer-bus: Bun.SQL is unavailable — Postgres backend needs the bun runtime");
		this.client = new Ctor(resolvePostgresUrl(this.explicitUrl, this.explicitEnvFile), {
			max: this.maxConnections,
			idleTimeout: 30,
		});
		return this.client;
	}

	private async withTimeout<T>(run: Promise<T>): Promise<T> {
		const giveUp = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			if (!this.injectedClient) void this.close();
			giveUp.reject(
				new Error(`peer-bus: no answer from Postgres within ${DB_QUERY_MS}ms — discarding the pool`),
			);
		}, DB_QUERY_MS);
		try {
			return await Promise.race([run, giveUp.promise]);
		} catch (error) {
			throw mapPgError(error);
		} finally {
			clearTimeout(timer);
		}
	}

	private async query<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
		return await this.withTimeout(this.db().unsafe<T>(text, params));
	}

	private async withTx<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
		const client = this.db();
		if (typeof client.begin === "function") {
			return await this.withTimeout(client.begin(fn));
		}
		return await this.withTimeout(fn(client));
	}

	async close(): Promise<void> {
		const current = this.client;
		this.client = undefined;
		if (!current || current === this.injectedClient) return;
		try {
			await current.close({ timeout: 1 });
		} catch {
			// closing a suspended Neon connection can throw
		}
	}

	async migrate(): Promise<void> {
		// Fast read-only schema check: if all required tables and evolved columns already exist,
		// skip executing schema.sql completely so concurrent sessions never contend on Postgres DDL locks.
		const requiredColumns: ReadonlyArray<readonly [string, string]> = [
			["sessions", "agent"],
			["messages", "channel"],
			["messages", "thread_id"],
			["messages", "labels"],
			["cursors", "last_id"],
			["tasks", "epoch"],
			["scheduled_messages", "deliver_at"],
			["reactions", "reaction"],
			["events", "seq"],
		];
		try {
			const cols = await this.query<{ table_name: string; column_name: string }>(
				`select table_name, column_name
				   from information_schema.columns
				  where table_schema = 'bus'`,
			);
			const present = new Set(cols.map((c) => `${String(c.table_name)}.${String(c.column_name)}`));
			if (requiredColumns.every(([t, c]) => present.has(`${t}.${c}`))) {
				return;
			}
		} catch {
			// Fall through to full DDL apply on fresh DBs or mock DbClients
		}
		const candidates = [
			fileURLToPath(new URL("../../schema.sql", import.meta.url)),
			fileURLToPath(new URL("../schema.sql", import.meta.url)),
		];
		const file = candidates.find((candidate) => existsSync(candidate));
		if (!file) throw new Error(`peer-bus: could not locate schema.sql (checked ${candidates.join(", ")})`);
		const ddl = readFileSync(file, "utf8");
		await this.withTimeout(this.db().unsafe(ddl));
	}

	private async emitEventTx(
		tx: DbClient,
		ev: {
			ts?: string;
			type: EventType;
			entityId: string | number;
			channel?: string | null;
			actor?: { id: string; name: string } | null;
			visFromId?: string | null;
			visToId?: string | null;
			payload: Record<string, unknown>;
		},
	): Promise<void> {
		await tx.unsafe("select pg_advisory_xact_lock(hashtext('bus.events'))");
		await tx.unsafe(
			`insert into bus.events (ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload)
			 values (coalesce($1::timestamptz, now()), $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb)`,
			[
				ev.ts ?? null,
				ev.type,
				String(ev.entityId),
				ev.channel ?? null,
				ev.actor?.id ?? null,
				ev.actor?.name ?? null,
				ev.visFromId ?? null,
				ev.visToId ?? null,
				JSON.stringify(ev.payload),
			],
		);
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		// Single-CTE upsert + conditional status_changed event (0 extra Neon round-trips on steady beats)
		const metaPatchJson = options.meta && Object.keys(options.meta).length > 0 ? JSON.stringify(options.meta) : null;
		await this.query(
			`with prev as (
			   select status from bus.sessions where id = $1
			 ),
			 up as (
			   insert into bus.sessions (id, name, host, agent, cwd, model, pid, label, activity, status, version, last_seen, meta)
			   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::text, 'idle'), $11, now(), coalesce($12::text::jsonb, '{}'::jsonb))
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
			     meta      = coalesce(bus.sessions.meta, '{}'::jsonb) || coalesce($12::text::jsonb, '{}'::jsonb),
			     last_seen = now()
			   returning id, name, status, agent
			 ),
			 changed as (
			   select up.id, up.name, up.status, up.agent, (select status from prev) as prev_status
			     from up
			    where (select status from prev) is distinct from up.status
			 ),
			 locked as (
			   select 1 as ok from changed, lateral pg_advisory_xact_lock(hashtext('bus.events'))
			 )
			 insert into bus.events (type, entity_id, actor_id, actor_name, payload)
			 select 'session.status_changed',
			        c.id,
			        c.id,
			        c.name,
			        jsonb_build_object('previous_status', c.prev_status, 'status', c.status, 'agent', c.agent)
			   from changed c
			   join locked on true`,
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
				metaPatchJson,
			],
		);
	}

	async setStatus(id: string, status: string): Promise<void> {
		await this.query(
			`with prev as (
			   select status, name from bus.sessions where id = $1
			 ),
			 up as (
			   update bus.sessions set status = $2, last_seen = now() where id = $1
			   returning id, name, status
			 ),
			 changed as (
			   select up.id, up.name, up.status, prev.status as prev_status
			     from up
			     join prev on true
			    where prev.status is distinct from up.status
			 ),
			 locked as (
			   select 1 as ok from changed, lateral pg_advisory_xact_lock(hashtext('bus.events'))
			 )
			 insert into bus.events (type, entity_id, actor_id, actor_name, payload)
			 select 'session.status_changed',
			        c.id,
			        c.id,
			        c.name,
			        jsonb_build_object('previous_status', c.prev_status, 'status', c.status)
			   from changed c
			   join locked on true`,
			[id, status],
		);
	}

	async setSessionChannels(sessionId: string, channels: string[] | null): Promise<void> {
		const norm = normalizeChannelList(channels);
		if (norm === null) {
			await this.query("update bus.sessions set meta = meta - 'channels', last_seen = now() where id = $1", [sessionId]);
		} else {
			await this.query(
				"update bus.sessions set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{channels}', $2::text::jsonb, true), last_seen = now() where id = $1",
				[sessionId, JSON.stringify(norm)],
			);
		}
	}

	async setSessionProfile(sessionId: string, patch: SessionProfilePatch): Promise<SessionRow | null> {
		const seatToClaim = patch.seat !== undefined ? normalizeSeat(patch.seat) : undefined;
		return await this.withTx(async (tx) => {
			const existingRows = await tx.unsafe<SessionRow & { meta?: unknown }>(
				`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
				        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
				   from bus.sessions where id = $1 for update`,
				[sessionId],
			);
			const existing = existingRows[0];
			if (!existing) return null;
			const nextMeta = applySessionProfilePatch(normalizePgJsonObj(existing.meta), patch);

			if (seatToClaim) {
				const prevHolders = await tx.unsafe<{ id: string; meta?: unknown }>(
					`select id, meta from bus.sessions
					  where id <> $1 and lower(coalesce(meta->>'seat', '')) = $2
					  for update`,
					[sessionId, seatToClaim],
				);
				for (const holder of prevHolders) {
					const hm = normalizePgJsonObj(holder.meta);
					if (nextMeta.channels === undefined && Array.isArray(hm.channels) && hm.channels.length > 0) {
						nextMeta.channels = hm.channels;
					}
					await tx.unsafe("update bus.sessions set meta = meta - 'seat' where id = $1", [holder.id]);
				}
			}

			const updated = await tx.unsafe<SessionRow & { meta?: unknown }>(
				`update bus.sessions set meta = $2::text::jsonb, last_seen = now()
				  where id = $1
				  returning id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
				            started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds`,
				[sessionId, JSON.stringify(nextMeta)],
			);
			return updated[0] ? normalizePgSession(updated[0]) : null;
		});
	}

	private async getSessionChannels(sessionId: string): Promise<string[] | null> {
		const rows = await this.query<{ meta?: unknown }>("select meta from bus.sessions where id = $1", [sessionId]);
		return rows[0] ? extractSessionChannels(normalizePgJsonObj(rows[0].meta)) : null;
	}

	async listSessions(limit = 40): Promise<SessionRow[]> {
		const rows = await this.query<SessionRow & { meta?: unknown }>(
			`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
			        started_at, last_seen,
			        extract(epoch from (now() - last_seen))::int as age_seconds
			   from bus.sessions
			  order by last_seen desc
			  limit $1`,
			[limit],
		);
		return rows.map(normalizePgSession).filter(alive);
	}

	async findSessions(reference: string): Promise<SessionRow[]> {
		const ref = reference.trim();
		if (!ref) return [];
		const hostRef = /^host:(.+)$/i.exec(ref);
		const roleRef = /^role:(.+)$/i.exec(ref);
		const seatRef = /^seat:(.+)$/i.exec(ref);
		if (roleRef || seatRef) {
			const rows = await this.query<SessionRow & { meta?: unknown }>(
				`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
				        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
				   from bus.sessions order by last_seen desc`,
			);
			const live = rows.map(normalizePgSession).filter(alive);
			if (roleRef) {
				return sortSessionsForAnycast(
					live.filter((row) => sessionMatchesRole(row, roleRef[1]!)),
					roleRef[1]!,
				);
			}
			return live.filter((row) => sessionMatchesSeat(row, seatRef![1]!));
		}
		const rows = hostRef
			? await this.query<SessionRow & { meta?: unknown }>(
					`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
					        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
					   from bus.sessions where lower(host) = lower($1) order by last_seen desc`,
					[hostRef[1]],
				)
			: await this.query<SessionRow & { meta?: unknown }>(
					`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
					        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
					   from bus.sessions
					  where id = $1 or lower(name) = lower($1) or lower(name) like lower($1) || '%'
					  order by (id = $1) desc, (lower(name) = lower($1)) desc, last_seen desc
					  limit 5`,
					[ref],
				);
		return rows.map(normalizePgSession).filter(alive);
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
			const peers = await this.query<LivenessFields & { id: string; name: string; host: string; meta?: unknown }>(
				`select id, name, host, status, pid, meta,
				        extract(epoch from (now() - last_seen))::int as age_seconds
				   from bus.sessions where id <> $1`,
				[me.id],
			);
			recipients = peers
				.filter((row) => alive(row) && channelMatchesSubscription(channel, extractSessionChannels(normalizePgJsonObj(row.meta))))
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

		const meta: Record<string, unknown> = { ...(options.meta ?? {}) };
		const cleanData = validateMessageData(options.data !== undefined ? options.data : meta.data);
		if (cleanData !== undefined) meta.data = cleanData;
		else delete meta.data;
		if (options.attachments && options.attachments.length > 0) {
			meta.attachments = validateAttachmentMetaList(options.attachments);
		} else if (meta.attachments !== undefined) {
			meta.attachments = validateAttachmentMetaList(meta.attachments);
		}

		const id = await this.withTx(async (tx) => {
			const rows = await tx.unsafe<{ id: string; ts?: unknown }>(
				`insert into bus.messages (from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta)
				 values ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::text::jsonb)
				 returning id, ts`,
				[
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
				],
			);
			const msgId = Number(rows[0]?.id ?? 0);
			const msgTs = rows[0]?.ts ? normalizePgTimestamp(rows[0].ts) : undefined;
			await this.emitEventTx(tx, {
				ts: msgTs,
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
		return await this.withTx(async (tx) => {
			const locked = await tx.unsafe<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   from bus.messages
				  where id = $1
				    for update`,
				[messageId],
			);
			if (!locked[0]) throw new BusError("not_found", `message #${messageId} not found`);
			const row = numeric(locked[0]);
			if (row.to_id !== null && row.from_id !== me.id && row.to_id !== me.id) {
				throw new BusError("not_found", `message #${messageId} not found`);
			}
			const prevLabels = { ...(row.labels ?? {}) };
			const nextLabels = applyLabelMutation(prevLabels, options, {
				authorId: row.from_id,
				actorId: me.id,
				actorTrust: options.actorTrust,
				force: options.force,
			});
			await tx.unsafe("update bus.messages set labels = $2::text::jsonb where id = $1", [
				messageId,
				JSON.stringify(nextLabels),
			]);
			await this.emitEventTx(tx, {
				type: "message.labels_updated",
				entityId: messageId,
				channel: row.channel ?? null,
				actor: me,
				visFromId: row.from_id,
				visToId: row.to_id,
				payload: { id: messageId, labels: nextLabels, previous_labels: prevLabels },
			});
			return { ...row, labels: nextLabels };
		});
	}

	async listEvents(options: ListEventsOptions = {}): Promise<BusEventRow[]> {
		let cursor = Math.max(0, Math.floor(options.sinceSeq ?? 0));
		const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
		const normChannel = normalizeChannel(options.channel);
		const out: BusEventRow[] = [];
		while (out.length < limit) {
			const rows = await this.query<Record<string, unknown>>(
				`select seq, ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload
				   from bus.events
				  where seq > $1
				  order by seq asc
				  limit 500`,
				[cursor],
			);
			if (rows.length === 0) break;
			for (const r of rows) {
				cursor = Number(r.seq);
				const ev: BusEventRow = {
					seq: cursor,
					ts: normalizePgTimestamp(r.ts),
					type: String(r.type) as EventType,
					entity_id: String(r.entity_id ?? ""),
					channel: r.channel === null || r.channel === undefined ? null : String(r.channel),
					actor_id: r.actor_id === null || r.actor_id === undefined ? null : String(r.actor_id),
					actor_name: r.actor_name === null || r.actor_name === undefined ? null : String(r.actor_name),
					vis_from_id: r.vis_from_id === null || r.vis_from_id === undefined ? null : String(r.vis_from_id),
					vis_to_id: r.vis_to_id === null || r.vis_to_id === undefined ? null : String(r.vis_to_id),
					payload: normalizePgJsonObj(r.payload),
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
		const rows = await this.query<{ m: string | number | null }>("select coalesce(max(seq), 0) as m from bus.events");
		return Number(rows[0]?.m ?? 0);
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
		const rows = await this.withTx(async (tx) => {
			await tx.unsafe(
				`insert into bus.cursors (reader, session_id, last_id, updated_at)
				 values ($1, $2, 0, now())
				 on conflict (reader, session_id) do nothing`,
				[reader, sessionId],
			);
			const cursor = await tx.unsafe<{ last_id: string }>(
				"select last_id from bus.cursors where reader = $1 and session_id = $2 for update",
				[reader, sessionId],
			);
			const last = Number(cursor[0]?.last_id ?? 0);
			const fetched = (
				await tx.unsafe<MessageRow>(
					`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
					   from bus.messages where id > $1 order by id asc limit $2`,
					[last, limit],
				)
			).map(numeric);
			const newest = fetched.length ? Number(fetched[fetched.length - 1]!.id) : last;
			if (newest > last) {
				await tx.unsafe(
					`insert into bus.cursors (reader, session_id, last_id, updated_at)
					 values ($1, $2, $3, now())
					 on conflict (reader, session_id) do update
					   set last_id = greatest(bus.cursors.last_id, excluded.last_id),
					       updated_at = now()`,
					[reader, sessionId, newest],
				);
			}
			return fetched;
		});
		if (options.all) return rows;
		const subs = await this.getSessionChannels(sessionId);
		return rows.filter(
			(row) =>
				row.from_id !== sessionId &&
				(row.to_id === sessionId || (row.to_id === null && channelMatchesSubscription(row.channel, subs))),
		);
	}

	async initCursor(reader: string, sessionId: string): Promise<void> {
		await this.query(
			`insert into bus.cursors (reader, session_id, last_id)
			 values ($1, $2, coalesce((select max(id) from bus.messages), 0))
			 on conflict (reader, session_id) do nothing`,
			[reader, sessionId],
		);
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
		const rows = (
			await this.query<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   from bus.messages
				  where from_id = $1 or to_id = $1 or to_id is null
				  order by id desc limit $2`,
				[sessionId, fetchLimit],
			)
		).map(numeric);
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
		const rows = (
			await this.query<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
				   from bus.messages
				  order by id desc limit $1`,
				[fetchLimit],
			)
		).map(numeric);
		if (!hasFilter) return rows;
		return rows.filter((row) => messageMatchesFilter(row, filter)).slice(0, limit);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		const rows = await this.query<MessageRow>(
			`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
			   from bus.messages where id = $1`,
			[id],
		);
		return rows[0] ? numeric(rows[0]) : null;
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
		const rows = await this.query<MessageRow>(
			`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
			   from bus.messages
			  where id = $1 or thread_id = $1
			  order by id asc`,
			[rootId],
		);
		return rows.map(numeric);
	}

	async listChannels(): Promise<ChannelSummary[]> {
		const rows = await this.query<{ channel: string; count: string; last_ts: unknown; last_id: string }>(
			`select channel, count(*) as count, max(ts) as last_ts, max(id) as last_id
			   from bus.messages
			  where channel is not null and channel <> ''
			  group by channel
			  order by max(id) desc`,
		);
		return rows.map((r) => ({
			channel: r.channel,
			count: Number(r.count),
			last_ts: normalizePgTimestamp(r.last_ts),
			last_id: Number(r.last_id),
		}));
	}

	async addReaction(messageId: number, me: { id: string; name: string }, reaction: string): Promise<ReactionRow> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		const exists = await this.query<{ id: string }>("select id from bus.messages where id = $1", [messageId]);
		if (exists.length === 0) {
			throw new BusError("validation_error", `message #${messageId} does not exist`);
		}
		const rows = await this.query<{
			message_id: string | number;
			session_id: string;
			session_name: string;
			reaction: string;
			ts: unknown;
		}>(
			`insert into bus.reactions (message_id, session_id, session_name, reaction, ts)
			 values ($1, $2, $3, $4, now())
			 on conflict (message_id, session_id, reaction) do update
			   set session_name = excluded.session_name, ts = excluded.ts
			 returning message_id, session_id, session_name, reaction, ts`,
			[messageId, me.id, me.name, clean],
		);
		const row = rows[0];
		return {
			message_id: Number(row?.message_id ?? messageId),
			session_id: row?.session_id ?? me.id,
			session_name: row?.session_name ?? me.name,
			reaction: row?.reaction ?? clean,
			ts: row ? normalizePgTimestamp(row.ts) : canonicalIso(),
		};
	}

	async removeReaction(messageId: number, sessionId: string, reaction: string): Promise<boolean> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		const rows = await this.query<{ message_id: string | number }>(
			`delete from bus.reactions
			  where message_id = $1 and session_id = $2 and reaction = $3
			  returning message_id`,
			[messageId, sessionId, clean],
		);
		return rows.length > 0;
	}

	async listReactions(messageIds: number[]): Promise<Record<number, ReactionRow[]>> {
		const ids = [...new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0))];
		const out: Record<number, ReactionRow[]> = {};
		if (ids.length === 0) return out;
		const rows = await this.query<{
			message_id: string | number;
			session_id: string;
			session_name: string;
			reaction: string;
			ts: unknown;
		}>(
			`select message_id, session_id, session_name, reaction, ts
			   from bus.reactions
			  where message_id = any(array(select (elem)::bigint from jsonb_array_elements_text($1::text::jsonb) as elem))
			  order by message_id asc, ts asc, session_id asc`,
			[JSON.stringify(ids.map(String))],
		);
		for (const row of rows) {
			const mid = Number(row.message_id);
			const bucket = out[mid] ?? [];
			bucket.push({
				message_id: mid,
				session_id: row.session_id,
				session_name: row.session_name,
				reaction: row.reaction,
				ts: normalizePgTimestamp(row.ts),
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
			const rows = await this.query<MessageRow>(
				`select id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta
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
		const nowIso = canonicalIso();
		const actor: ProvenanceActor = {
			id: me.id,
			name: me.name,
			trust: inferTrustZone(me, localHost(), options.trust),
			at: nowIso,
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

		return await this.withTx(async (tx) => {
			if (needs.length > 0) {
				const found = await tx.unsafe<{ id: string }>(
					`select id from bus.tasks where id = any(array(select (jsonb_array_elements_text($1::text::jsonb))::bigint))`,
					[JSON.stringify(needs)],
				);
				const foundIds = new Set(found.map((r) => Number(r.id)));
				for (const depId of needs) {
					if (!foundIds.has(depId)) {
						throw new BusError("invalid_dependency", `dependency task #${depId} does not exist`);
					}
				}
			}
			const rows = await tx.unsafe<Record<string, unknown>>(
				`insert into bus.tasks (title, body, channel, labels, status, created_by_id, created_by_name, epoch, needs, meta)
				 values ($1, $2, $3, $4::text::jsonb, 'open', $5, $6, 0, $7::text::jsonb, $8::text::jsonb)
				 returning *`,
				[title, body, channel, JSON.stringify(labels), me.id, me.name, JSON.stringify(needs), JSON.stringify(meta)],
			);
			const created = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: created.ts,
				type: "task.created",
				entityId: created.id,
				channel: created.channel,
				actor: me,
				payload: {
					id: created.id,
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

		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const task = locked[0];
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "waiting_human") {
				throw new BusError("invalid_state", `task #${id} cannot be edited while ${task.status}`);
			}
			const nextTitle =
				options.title !== undefined && options.title !== null ? validateTaskTitle(options.title) : task.title;
			const nextBody = options.body !== undefined && options.body !== null ? options.body.trim() : task.body;

			if (hasNeeds) {
				const allRows = (await tx.unsafe<Record<string, unknown>>("select * from bus.tasks")).map(normalizePgTaskRow);
				validateNeedsCycle(id, parsedNeeds!, allRows);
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
					const rows = await tx.unsafe<Record<string, unknown>>(
						`update bus.tasks
						    set status = 'waiting_human',
						        lease_expires_at = null,
						        epoch = epoch + 1,
						        meta = $2::text::jsonb,
						        updated_at = $3::timestamptz
						  where id = $1
						  returning *`,
						[id, JSON.stringify(nextMeta), nowIso],
					);
					const held = normalizePgTaskRow(rows[0]!);
					await this.emitEventTx(tx, {
						ts: nowIso,
						type: "task.held",
						entityId: held.id,
						channel: held.channel,
						actor: me,
						payload: { id: held.id, title: held.title, status: "waiting_human", epoch: held.epoch, prompt, reasons: evaluation.reasons },
					});
					return held;
				}
			}

			const nextNeeds = hasNeeds ? parsedNeeds! : task.needs;
			const nextMeta: Record<string, unknown> = { ...task.meta };
			const prevBrief = extractTaskBrief(task.meta);
			let nextRev = prevBrief?.rev ?? 1;
			if (hasTitleOrBody) {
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

			const rows = await tx.unsafe<Record<string, unknown>>(
				`update bus.tasks
				    set title = $2, body = $3, needs = $4::text::jsonb, meta = $5::text::jsonb, updated_at = $6::timestamptz
				  where id = $1
				  returning *`,
				[id, nextTitle, nextBody, JSON.stringify(nextNeeds), JSON.stringify(nextMeta), nowIso],
			);
			const updated = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.updated",
				entityId: updated.id,
				channel: updated.channel,
				actor: me,
				payload: {
					id: updated.id,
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

		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const task = locked[0];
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
				const rows = await tx.unsafe<Record<string, unknown>>(
					`update bus.tasks
					    set status = 'open',
					        claimed_by_id = null,
					        claimed_by_name = null,
					        lease_expires_at = null,
					        epoch = epoch + 1,
					        meta = $2::text::jsonb,
					        updated_at = $3::timestamptz
					  where id = $1
					  returning *`,
					[id, JSON.stringify(nextMeta), nowIso],
				);
				const updated = normalizePgTaskRow(rows[0]!);
				await this.emitEventTx(tx, {
					ts: nowIso,
					type: "task.released",
					entityId: updated.id,
					channel: updated.channel,
					actor: me,
					payload: {
						id: updated.id,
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
			const rows = await tx.unsafe<Record<string, unknown>>(
				`update bus.tasks
				    set meta = $2::text::jsonb, updated_at = $3::timestamptz
				  where id = $1
				  returning *`,
				[id, JSON.stringify(nextMeta), nowIso],
			);
			const updated = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.updated",
				entityId: updated.id,
				channel: updated.channel,
				actor: me,
				payload: {
					id: updated.id,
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

		return await this.withTx(async (tx) => {
			await tx.unsafe("select pg_advisory_xact_lock(hashtext($1))", [`bus.tasks.reserve:${reservation.repo}`]);
			const activeRows = (
				await tx.unsafe<Record<string, unknown>>(
					`select * from bus.tasks
					  where status in ('claimed', 'waiting_human')`,
				)
			).map(normalizePgTaskRow);
			const conflicts = findReservationConflicts(activeRows, reservation, me.id, nowMs);
			if (conflicts.length > 0) {
				throw new BusError("conflict", formatReservationConflictError(conflicts));
			}
			const rows = await tx.unsafe<Record<string, unknown>>(
				`insert into bus.tasks (title, body, channel, labels, status, created_by_id, created_by_name,
				                        claimed_by_id, claimed_by_name, lease_expires_at, epoch, needs, meta)
				 values ($1, $2, $3, $4::text::jsonb, 'claimed', $5, $6, $5, $6, $7::timestamptz, 1, '[]'::jsonb, $8::text::jsonb)
				 returning *`,
				[title, body, channel, JSON.stringify(labels), me.id, me.name, expiresIso, JSON.stringify(meta)],
			);
			const created = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.claimed",
				entityId: created.id,
				channel: created.channel,
				actor: me,
				payload: { id: created.id, title: created.title, status: created.status, epoch: created.epoch, reservation },
			});
			return created;
		});
	}

	async getTask(id: number): Promise<TaskRow | null> {
		if (!Number.isInteger(id) || id <= 0) return null;
		const rows = await this.query<Record<string, unknown>>("select * from bus.tasks where id = $1", [id]);
		return rows[0] ? normalizePgTaskRow(rows[0]) : null;
	}

	async listTasks(options: ListTasksOptions = {}): Promise<TaskRow[]> {
		const nowMs = options.nowMs ?? Date.now();
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		const rows = (await this.query<Record<string, unknown>>("select * from bus.tasks order by id asc")).map(
			normalizePgTaskRow,
		);
		const byId = new Map(rows.map((t) => [t.id, t]));
		return rows.filter((t) => taskMatchesFilter(t, byId, options, nowMs)).slice(0, limit);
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

		return await this.withTx(async (tx) => {
			// Read completed prerequisite ids without FOR UPDATE so concurrent claimers never hide completed deps
			const completedRows = await tx.unsafe<{ id: number | string; status: string }>(
				"select id, status from bus.tasks where status = 'completed'",
			);
			const depMap = new Map<number, TaskRow>();
			for (const row of completedRows) {
				const id = Number(row.id);
				depMap.set(id, { id, status: "completed" } as TaskRow);
			}

			let candidate: TaskRow | undefined;
			if (options.id !== undefined && options.id !== null) {
				const locked = (
					await tx.unsafe<Record<string, unknown>>(
						"select * from bus.tasks where id = $1 for update skip locked",
						[options.id],
					)
				).map(normalizePgTaskRow);
				candidate = locked[0];
				if (!candidate) {
					const check = await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1", [options.id]);
					if (!check[0]) throw new BusError("task_not_found", `task #${options.id} not found`);
					throw new BusError("task_already_claimed", `task #${options.id} is locked by another claimer`);
				}
				depMap.set(candidate.id, candidate);
				const eff = taskEffectiveState(candidate, depMap, nowMs);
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
				// Lock ONLY claimable candidate rows (open or lease-expired claimed)
				const candidates = (
					await tx.unsafe<Record<string, unknown>>(
						`select * from bus.tasks
						  where status = 'open'
						     or (status = 'claimed' and (lease_expires_at is null or lease_expires_at <= $1::timestamptz))
						  order by id asc
						  for update skip locked`,
						[nowIso],
					)
				).map(normalizePgTaskRow);
				for (const row of candidates) depMap.set(row.id, row);
				candidate = candidates.find(
					(t) =>
						taskEffectiveState(t, depMap, nowMs) === "ready" &&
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
				await tx.unsafe("select pg_advisory_xact_lock(hashtext($1))", [`bus.tasks.reserve:${effectiveReservation.repo}`]);
				const activeRows = (
					await tx.unsafe<Record<string, unknown>>(
						"select * from bus.tasks where status in ('claimed', 'waiting_human')",
					)
				).map(normalizePgTaskRow);
				const conflicts = findReservationConflicts(activeRows, effectiveReservation, me.id, nowMs, candidate.id);
				if (conflicts.length > 0) {
					throw new BusError("conflict", formatReservationConflictError(conflicts));
				}
			}

			const updated = explicitReservation
				? await tx.unsafe<Record<string, unknown>>(
						`update bus.tasks
						    set status = 'claimed',
						        claimed_by_id = $2,
						        claimed_by_name = $3,
						        lease_expires_at = $4::timestamptz,
						        epoch = epoch + 1,
						        updated_at = $5::timestamptz,
						        meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{reservation}', $6::text::jsonb, true)
						  where id = $1
						    and (status = 'open' or (status = 'claimed' and (lease_expires_at is null or lease_expires_at <= $5::timestamptz)))
						  returning *`,
						[candidate.id, me.id, me.name, expiresIso, nowIso, JSON.stringify(explicitReservation)],
					)
				: await tx.unsafe<Record<string, unknown>>(
						`update bus.tasks
						    set status = 'claimed',
						        claimed_by_id = $2,
						        claimed_by_name = $3,
						        lease_expires_at = $4::timestamptz,
						        epoch = epoch + 1,
						        updated_at = $5::timestamptz
						  where id = $1
						    and (status = 'open' or (status = 'claimed' and (lease_expires_at is null or lease_expires_at <= $5::timestamptz)))
						  returning *`,
						[candidate.id, me.id, me.name, expiresIso, nowIso],
					);
			if (!updated[0]) {
				if (options.id !== undefined && options.id !== null) {
					throw new BusError("task_already_claimed", `task #${candidate.id} was claimed concurrently`);
				}
				return null;
			}
			const claimed = normalizePgTaskRow(updated[0]);
			await this.emitEventTx(tx, {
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

	private async fencedTaskUpdate(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		nowMs: number,
		sql: string,
		params: unknown[],
		buildEvent?: (updated: TaskRow) => {
			ts?: string;
			type: EventType;
			payload: Record<string, unknown>;
		},
	): Promise<TaskRow> {
		const updatedRow = await this.withTx(async (tx) => {
			const updated = await tx.unsafe<Record<string, unknown>>(sql, params);
			if (!updated[0]) return null;
			const row = normalizePgTaskRow(updated[0]);
			if (buildEvent) {
				const ev = buildEvent(row);
				await this.emitEventTx(tx, {
					ts: ev.ts ?? row.updated_at,
					type: ev.type,
					entityId: row.id,
					channel: row.channel,
					actor: me,
					payload: ev.payload,
				});
			}
			return row;
		});
		if (updatedRow) return updatedRow;
		const existing = await this.getTask(id);
		if (!existing) throw new BusError("task_not_found", `task #${id} not found`);
		if (existing.status === "waiting_human") {
			throw new BusError("invalid_state", `task #${id} is waiting_human and cannot be updated until decided`);
		}
		throw new BusError(
			"claim_lost",
			`claim lost on task #${id} (expected epoch=${epoch} by ${me.id}; current status=${existing.status}, owner=${existing.claimed_by_id ?? "none"}, epoch=${existing.epoch})`,
		);
	}

	async renewTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		leaseSeconds?: number | null,
		nowMs = Date.now(),
	): Promise<TaskRow> {
		const leaseSec = clampLeaseSeconds(leaseSeconds);
		const nowIso = canonicalIso(nowMs);
		const expiresIso = canonicalIso(nowMs + leaseSec * 1000);
		return await this.fencedTaskUpdate(
			id,
			epoch,
			me,
			nowMs,
			`update bus.tasks
			    set lease_expires_at = $5::timestamptz, updated_at = $4::timestamptz
			  where id = $1 and status = 'claimed' and claimed_by_id = $2 and epoch = $3 and lease_expires_at > $4::timestamptz
			  returning *`,
			[id, me.id, epoch, nowIso, expiresIso],
		);
	}

	async completeTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs = Date.now(),
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow> {
		const nowIso = canonicalIso(nowMs);
		const cleanResult = validateTaskResult(result);
		const patchJson = metaPatch && Object.keys(metaPatch).length > 0 ? JSON.stringify(metaPatch) : null;
		return await this.fencedTaskUpdate(
			id,
			epoch,
			me,
			nowMs,
			`update bus.tasks
			    set status = 'completed',
			        lease_expires_at = null,
			        result = $5,
			        updated_at = $4::timestamptz,
			        meta = case when $6::text is null then meta else coalesce(meta, '{}'::jsonb) || $6::text::jsonb end
			  where id = $1 and status = 'claimed' and claimed_by_id = $2 and epoch = $3 and lease_expires_at > $4::timestamptz
			  returning *`,
			[id, me.id, epoch, nowIso, cleanResult, patchJson],
			(row) => ({
				ts: nowIso,
				type: "task.completed",
				payload: { id: row.id, title: row.title, status: "completed", epoch: row.epoch, result: cleanResult },
			}),
		);
	}

	async failTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs = Date.now(),
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow> {
		const nowIso = canonicalIso(nowMs);
		const cleanResult = validateTaskResult(result);
		const patchJson = metaPatch && Object.keys(metaPatch).length > 0 ? JSON.stringify(metaPatch) : null;
		return await this.fencedTaskUpdate(
			id,
			epoch,
			me,
			nowMs,
			`update bus.tasks
			    set status = 'failed',
			        lease_expires_at = null,
			        result = $5,
			        updated_at = $4::timestamptz,
			        meta = case when $6::text is null then meta else coalesce(meta, '{}'::jsonb) || $6::text::jsonb end
			  where id = $1 and status = 'claimed' and claimed_by_id = $2 and epoch = $3 and lease_expires_at > $4::timestamptz
			  returning *`,
			[id, me.id, epoch, nowIso, cleanResult, patchJson],
			(row) => ({
				ts: nowIso,
				type: "task.failed",
				payload: { id: row.id, title: row.title, status: "failed", epoch: row.epoch, result: cleanResult },
			}),
		);
	}

	async releaseTask(
		id: number,
		epoch: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		nowMs = Date.now(),
	): Promise<TaskRow> {
		const nowIso = canonicalIso(nowMs);
		const actor: ProvenanceActor = {
			id: me.id,
			name: me.name,
			trust: inferTrustZone(me, localHost()),
			at: nowIso,
		};
		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const task = locked[0];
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
			const provenance = buildReleasedTaskProvenance(task, actor);
			const nextMeta = { ...task.meta, provenance };
			const rows = await tx.unsafe<Record<string, unknown>>(
				`update bus.tasks
				    set status = 'open', claimed_by_id = null, claimed_by_name = null,
				        lease_expires_at = null, meta = $2::text::jsonb, updated_at = $3::timestamptz
				  where id = $1
				  returning *`,
				[id, JSON.stringify(nextMeta), nowIso],
			);
			const row = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.released",
				entityId: row.id,
				channel: row.channel,
				actor: me,
				payload: {
					id: row.id,
					title: row.title,
					status: "open",
					epoch: row.epoch,
					for: null,
					assigned_by: actor,
					released_by: actor,
				},
			});
			return row;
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
		const nowIso = canonicalIso(nowMs);
		const approval: TaskApprovalMeta = {
			prompt,
			requested_at: nowIso,
			requested_by_id: me.id,
			requested_by_name: me.name,
		};
		return await this.fencedTaskUpdate(
			id,
			epoch,
			me,
			nowMs,
			`update bus.tasks
			    set status = 'waiting_human',
			        lease_expires_at = null,
			        epoch = epoch + 1,
			        meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{approval}', $5::text::jsonb, true),
			        updated_at = $4::timestamptz
			  where id = $1 and status = 'claimed' and claimed_by_id = $2 and epoch = $3 and lease_expires_at > $4::timestamptz
			  returning *`,
			[id, me.id, epoch, nowIso, JSON.stringify(approval)],
			(row) => ({
				ts: nowIso,
				type: "task.held",
				payload: { id: row.id, title: row.title, status: "waiting_human", epoch: row.epoch, prompt },
			}),
		);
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
		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const task = locked[0];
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
			const envPol = (process.env.PEER_BUS_APPROVAL_POLICY ?? process.env.OMP_PEER_BUS_APPROVAL_POLICY ?? "")
				.trim()
				.toLowerCase();
			const allTasks =
				envPol === "no_collusion" || envPol === "no-collusion" || envPol === "anti_collusion"
					? (await tx.unsafe<Record<string, unknown>>("select * from bus.tasks")).map(normalizePgTaskRow)
					: [];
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
			const updated = await tx.unsafe<Record<string, unknown>>(
				`update bus.tasks
				    set title = $2,
				        body = $3,
				        status = $4,
				        claimed_by_id = $5,
				        claimed_by_name = $6,
				        lease_expires_at = $7::timestamptz,
				        epoch = epoch + 1,
				        meta = $8::text::jsonb,
				        updated_at = $9::timestamptz
				  where id = $1 and status = 'waiting_human'
				  returning *`,
				[id, nextTitle, nextBody, nextStatus, nextOwnerId, nextOwnerName, nextLease, JSON.stringify(nextMeta), nowIso],
			);
			if (!updated[0]) throw new BusError("invalid_state", `task #${id} was decided concurrently`);
			const row = normalizePgTaskRow(updated[0]);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.approved",
				entityId: row.id,
				channel: row.channel,
				actor: me,
				payload: { id: row.id, title: row.title, status: row.status, epoch: row.epoch, note },
			});
			return row;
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
		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const task = locked[0];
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
			}
			const updated = restoreOpen
				? await tx.unsafe<Record<string, unknown>>(
						`update bus.tasks
						    set status = 'open',
						        claimed_by_id = null,
						        claimed_by_name = null,
						        lease_expires_at = null,
						        epoch = epoch + 1,
						        meta = $2::text::jsonb,
						        updated_at = $3::timestamptz
						  where id = $1 and status = 'waiting_human'
						  returning *`,
						[id, JSON.stringify(nextMeta), nowIso],
					)
				: await tx.unsafe<Record<string, unknown>>(
						`update bus.tasks
						    set status = 'failed',
						        lease_expires_at = null,
						        result = $2,
						        epoch = epoch + 1,
						        meta = $3::text::jsonb,
						        updated_at = $4::timestamptz
						  where id = $1 and status = 'waiting_human'
						  returning *`,
						[id, validateTaskResult(note ?? "rejected by human"), JSON.stringify(nextMeta), nowIso],
					);
			if (!updated[0]) throw new BusError("invalid_state", `task #${id} was decided concurrently`);
			const row = normalizePgTaskRow(updated[0]);
			await this.emitEventTx(tx, {
				ts: nowIso,
				type: "task.rejected",
				entityId: row.id,
				channel: row.channel,
				actor: me,
				payload: { id: row.id, title: row.title, status: row.status, epoch: row.epoch, note, reopen },
			});
			return row;
		});
	}

	async cancelTask(id: number, me: { id: string; name: string }): Promise<TaskRow> {
		return await this.withTx(async (tx) => {
			const locked = (
				await tx.unsafe<Record<string, unknown>>("select * from bus.tasks where id = $1 for update", [id])
			).map(normalizePgTaskRow);
			const existing = locked[0];
			if (!existing) throw new BusError("task_not_found", `task #${id} not found`);
			if (existing.status === "completed" || existing.status === "failed") {
				throw new BusError("validation_error", `cannot cancel task #${id}: already ${existing.status}`);
			}
			if (existing.status === "cancelled") return existing;
			const rows = await tx.unsafe<Record<string, unknown>>(
				`update bus.tasks
				    set status = 'cancelled', claimed_by_id = null, claimed_by_name = null,
				        lease_expires_at = null, updated_at = now()
				  where id = $1
				  returning *`,
				[id],
			);
			const row = normalizePgTaskRow(rows[0]!);
			await this.emitEventTx(tx, {
				ts: row.updated_at,
				type: "task.cancelled",
				entityId: row.id,
				channel: row.channel,
				actor: me,
				payload: { id: row.id, title: row.title, status: "cancelled", epoch: row.epoch },
			});
			return row;
		});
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
				const participant = await this.findParticipant(ref);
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

		const rows = await this.query<Record<string, unknown>>(
			`insert into bus.scheduled_messages (deliver_at, from_id, from_name, to_ref, kind, text, reply_to, channel, labels, meta, status)
			 values ($1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::text::jsonb, 'pending')
			 returning *`,
			[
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
			],
		);
		return normalizePgScheduledRow(rows[0]!);
	}

	async listScheduled(options: ListScheduledOptions = {}): Promise<ScheduledMessageRow[]> {
		const status = options.status ?? "pending";
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		const rows = (
			await this.query<Record<string, unknown>>(
				"select * from bus.scheduled_messages order by deliver_at asc, id asc",
			)
		).map(normalizePgScheduledRow);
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
		const existing = await this.query<Record<string, unknown>>(
			"select * from bus.scheduled_messages where id = $1",
			[id],
		);
		if (!existing[0]) throw new BusError("validation_error", `scheduled message #${id} not found`);
		const row = normalizePgScheduledRow(existing[0]);
		if (!options.force && row.from_id !== me.id) {
			throw new BusError("validation_error", `scheduled message #${id} not found`);
		}
		if (row.status === "cancelled") return row;
		if (row.status !== "pending") {
			throw new BusError("validation_error", `cannot cancel scheduled message #${id}: already ${row.status}`);
		}
		const updated = await this.query<Record<string, unknown>>(
			"update bus.scheduled_messages set status = 'cancelled' where id = $1 returning *",
			[id],
		);
		return normalizePgScheduledRow(updated[0]!);
	}

	async materializeDue(nowMs = Date.now()): Promise<MessageRow[]> {
		const nowIso = canonicalIso(nowMs);
		return await this.withTx(async (tx) => {
			const due = (
				await tx.unsafe<Record<string, unknown>>(
					`select * from bus.scheduled_messages
					  where status = 'pending' and deliver_at <= $1::timestamptz
					  order by deliver_at asc, id asc
					  for update skip locked`,
					[nowIso],
				)
			).map(normalizePgScheduledRow);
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
					const hostRows = (
						await tx.unsafe<SessionRow & { meta?: unknown }>(
							`select id, name, host, agent, cwd, model, label, activity, status, pid, version, meta,
							        started_at, last_seen, extract(epoch from (now() - last_seen))::int as age_seconds
							   from bus.sessions where lower(host) = lower($1) order by last_seen desc`,
							[hostName],
						)
					)
						.map(normalizePgSession)
						.filter(alive);
					if (hostRows.length === 0) failureError = `no live session on host '${hostName}'`;
					else targetId = hostRows[0]!.id;
				} else {
					targetId = item.to_ref;
				}

				if (failureError) {
					await tx.unsafe(
						"update bus.scheduled_messages set status = 'failed', error = $2 where id = $1 and status = 'pending'",
						[item.id, failureError],
					);
					continue;
				}

				let threadId: number | null = null;
				if (item.reply_to !== null) {
					const p = await tx.unsafe<{ id: string; thread_id: string | null }>(
						"select id, thread_id from bus.messages where id = $1",
						[item.reply_to],
					);
					threadId = p[0] ? (p[0].thread_id !== null ? Number(p[0].thread_id) : Number(p[0].id)) : item.reply_to;
				}

				const ins = await tx.unsafe<MessageRow>(
					`insert into bus.messages (from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta)
					 values ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::text::jsonb)
					 returning id, ts, from_id, from_name, to_id, kind, text, reply_to, channel, thread_id, labels, meta`,
					[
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
					],
				);
				const msg = numeric(ins[0]!);
				await tx.unsafe(
					"update bus.scheduled_messages set status = 'delivered', delivered_message_id = $2 where id = $1 and status = 'pending'",
					[item.id, msg.id],
				);
				await this.emitEventTx(tx, {
					ts: normalizePgTimestamp(msg.ts),
					type: "message.created",
					entityId: msg.id,
					channel: msg.channel ?? null,
					actor: { id: msg.from_id, name: msg.from_name },
					visFromId: msg.from_id,
					visToId: msg.to_id,
					payload: {
						id: msg.id,
						kind: msg.kind,
						to_id: msg.to_id,
						reply_to: msg.reply_to,
						thread_id: msg.thread_id ?? msg.id,
						labels: msg.labels ?? {},
						text: msg.text,
						meta: sanitizeMetaForEvent(msg.meta),
					},
				});
				delivered.push(msg);
			}
			return delivered;
		});
	}

	async pruneAll(days = 14): Promise<PruneReport> {
		const msgReactRows = await this.query<{ messages: string | number; reactions: string | number }>(
			`with doomed as (
			   select id from bus.messages
			    where ts < now() - ($1 || ' days')::interval
			      and coalesce(nullif(lower(labels->>'pin'), ''), 'false') = 'false'
			 ),
			 del_r as (
			   delete from bus.reactions where message_id in (select id from doomed) returning 1
			 ),
			 del_m as (
			   delete from bus.messages where id in (select id from doomed) returning id
			 )
			 select (select count(*) from del_m)::int as messages,
			        (select count(*) from del_r)::int as reactions`,
			[String(days)],
		);
		const removedMessages = Number(msgReactRows[0]?.messages ?? 0);
		const removedReactions = Number(msgReactRows[0]?.reactions ?? 0);
		const taskRows = await this.query<{ id: string }>(
			`delete from bus.tasks
			  where status in ('completed', 'failed', 'cancelled')
			    and updated_at < now() - ($1 || ' days')::interval
			    and id not in (
			      select (elem)::bigint
			        from bus.tasks, jsonb_array_elements_text(needs) as elem
			    )
			  returning id`,
			[String(days)],
		);
		const schedRows = await this.query<{ id: string }>(
			`delete from bus.scheduled_messages
			  where status in ('delivered', 'cancelled', 'failed')
			    and deliver_at < now() - ($1 || ' days')::interval
			  returning id`,
			[String(days)],
		);
		const evRows = await this.query<{ seq: string }>(
			`delete from bus.events where ts < now() - ($1 || ' days')::interval returning seq`,
			[String(days)],
		);
		return {
			messages: removedMessages,
			tasks: taskRows.length,
			scheduled: schedRows.length,
			reactions: removedReactions,
			blobs: 0,
			events: evRows.length,
		};
	}

	async prune(days = 14): Promise<number> {
		const report = await this.pruneAll(days);
		return report.messages;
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
		const rows = await this.query<{
			sessions: string;
			messages: string;
			tasks?: string;
			waiting_human_tasks?: string;
			pending_scheduled?: string;
		}>(
			`select (select count(*) from bus.sessions) as sessions,
			        (select count(*) from bus.messages) as messages,
			        (select count(*) from bus.tasks) as tasks,
			        (select count(*) from bus.tasks where status = 'waiting_human') as waiting_human_tasks,
			        (select count(*) from bus.scheduled_messages where status = 'pending') as pending_scheduled`,
		);
		const row = rows[0];
		const live = (await this.listSessions(500)).length;
		return {
			sessions: Number(row?.sessions ?? 0),
			live,
			messages: Number(row?.messages ?? 0),
			tasks: row?.tasks !== undefined ? Number(row.tasks) : undefined,
			waiting_human_tasks:
				row?.waiting_human_tasks !== undefined ? Number(row.waiting_human_tasks) : undefined,
			pending_scheduled: row?.pending_scheduled !== undefined ? Number(row.pending_scheduled) : undefined,
		};
	}
}
