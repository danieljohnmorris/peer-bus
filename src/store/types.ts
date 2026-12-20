/**
 * Shared types, validators, and liveness rules for peer-bus storage backends
 * (SQLite, Markdown, and Postgres).
 */
import { hostname } from "node:os";

export type Kind = "note" | "ask" | "reply" | "steer";
export const KINDS: readonly Kind[] = ["note", "ask", "reply", "steer"];

export type BackendKind = "sqlite" | "md" | "postgres";

export type BusErrorCode =
	| "claim_lost"
	| "task_not_found"
	| "task_not_ready"
	| "task_already_claimed"
	| "invalid_dependency"
	| "invalid_state"
	| "permission_denied"
	| "conflict"
	| "not_found"
	| "sensitive_attachment_blocked"
	| "validation_error";

export type ApprovalPolicy = "any_peer" | "human_only" | "no_collusion";
export type ClaudeSteerMode = "context" | "deny";
export type TrustZone =
	| "human_supervisor"
	| "local_verified_peer"
	| "remote_peer"
	| "external_bridge"
	| "untrusted";

export class BusError extends Error {
	readonly code: BusErrorCode;

	constructor(code: BusErrorCode, message: string) {
		super(message);
		this.name = "BusError";
		this.code = code;
	}
}

export interface Identity {
	id: string;
	name: string;
	host: string;
	agent?: string | null;
	cwd?: string | null;
	model?: string | null;
	pid?: number | null;
}

export interface HeartbeatOptions {
	status?: string | null;
	label?: string | null;
	activity?: string | null;
	version?: string | null;
	meta?: Record<string, unknown> | null;
}

export interface SessionProfilePatch {
	role?: string | null;
	capabilities?: string[] | null;
	seat?: string | null;
	repo?: string | null;
	branch?: string | null;
	rex_block?: string | null;
	rex_session?: string | null;
	pubkey?: string | null;
	interrupted_hold_until?: string | null;
}

export interface SessionRow {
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
	age_seconds: number;
	channels?: string[] | null;
	role?: string | null;
	capabilities?: string[] | null;
	seat?: string | null;
	repo?: string | null;
	branch?: string | null;
	rex_block?: string | null;
	meta?: Record<string, unknown>;
}

export interface MessageRow {
	id: number;
	ts: string;
	from_id: string;
	from_name: string;
	to_id: string | null;
	kind: Kind;
	text: string;
	reply_to: number | null;
	channel?: string | null;
	thread_id?: number | null;
	labels?: Record<string, string>;
	meta: Record<string, unknown>;
}

export interface AttachmentMeta {
	name: string;
	mime: string;
	size: number;
	sha256: string;
	inline: true;
	data_base64?: string;
	blob_ref?: string;
}

export interface AttachmentData {
	meta: AttachmentMeta;
	data: Buffer;
}

export interface SendOptions {
	replyTo?: number | null;
	channel?: string | null;
	labels?: Record<string, string> | null;
	data?: Record<string, unknown> | null;
	attachments?: AttachmentMeta[];
	meta?: Record<string, unknown>;
}

export interface UpdateMessageLabelsOptions {
	set?: Record<string, string> | null;
	unset?: readonly string[] | null;
	ifMatch?: Record<string, string | null | undefined> | null;
	force?: boolean;
	actorTrust?: TrustZone;
}

export interface LabelAuthContext {
	authorId: string;
	actorId: string;
	actorTrust?: TrustZone;
	force?: boolean;
}

export type EventType =
	| "message.created"
	| "message.labels_updated"
	| "task.created"
	| "task.updated"
	| "task.claimed"
	| "task.held"
	| "task.approved"
	| "task.rejected"
	| "task.completed"
	| "task.failed"
	| "task.released"
	| "task.cancelled"
	| "session.status_changed";

export interface BusEventRow {
	seq: number;
	ts: string;
	type: EventType;
	entity_id: string;
	channel: string | null;
	actor_id: string | null;
	actor_name: string | null;
	vis_from_id?: string | null;
	vis_to_id?: string | null;
	payload: Record<string, unknown>;
}

export interface ListEventsOptions {
	sinceSeq?: number;
	types?: readonly string[] | null;
	channel?: string | null;
	visibleToId?: string | null;
	limit?: number;
}

export interface MessageFilter {
	channel?: string | null;
	threadId?: number | null;
	labels?: Record<string, string> | null;
	search?: string | null;
	pinnedOnly?: boolean;
}

export interface ChannelSummary {
	channel: string;
	count: number;
	last_ts: string;
	last_id: number;
}

export type ScheduledStatus = "pending" | "delivered" | "cancelled" | "failed";
export const SCHEDULED_STATUSES: readonly ScheduledStatus[] = ["pending", "delivered", "cancelled", "failed"];

export interface ScheduledMessageRow {
	id: number;
	created_at: string;
	deliver_at: string;
	from_id: string;
	from_name: string;
	to_ref: string;
	kind: Kind;
	text: string;
	reply_to: number | null;
	channel: string | null;
	labels: Record<string, string>;
	meta: Record<string, unknown>;
	status: ScheduledStatus;
	delivered_message_id: number | null;
	error: string | null;
}

export interface ScheduleMessageOptions {
	to: string;
	kind?: Kind;
	text: string;
	deliverInSeconds?: number | null;
	deliverAt?: string | null;
	replyTo?: number | null;
	channel?: string | null;
	labels?: Record<string, string> | null;
	data?: Record<string, unknown> | null;
	meta?: Record<string, unknown>;
	nowMs?: number;
}

export interface ListScheduledOptions {
	status?: ScheduledStatus | "all";
	fromId?: string | null;
	visibleToId?: string | null;
	limit?: number;
}

export interface PollOptions {
	all?: boolean;
	materialize?: boolean;
	nowMs?: number;
}

export interface SendResult {
	id: number;
	broadcast: boolean;
	recipients: { id: string; name: string; host: string }[];
}

export type TaskStatus = "open" | "claimed" | "waiting_human" | "completed" | "failed" | "cancelled";
export const TASK_STATUSES: readonly TaskStatus[] = [
	"open",
	"claimed",
	"waiting_human",
	"completed",
	"failed",
	"cancelled",
];
export type TaskFilterStatus = TaskStatus | "ready" | "blocked" | "all";
export const TASK_FILTER_STATUSES: readonly TaskFilterStatus[] = [
	"open",
	"claimed",
	"waiting_human",
	"ready",
	"blocked",
	"completed",
	"failed",
	"cancelled",
	"all",
];

export interface TaskApprovalMeta {
	prompt: string;
	requested_at: string;
	requested_by_id: string;
	requested_by_name: string;
	required_policy?: "human_only" | "any_peer";
	decision?: "approved" | "rejected";
	decided_at?: string;
	decided_by_id?: string;
	decided_by_name?: string;
	decided_by_agent?: string | null;
	note?: string | null;
}

export interface ProvenanceActor {
	id: string;
	name: string;
	trust: TrustZone;
	at: string;
}

export interface TaskProvenanceMeta {
	created_by: ProvenanceActor;
	for: string | null;
	assigned_by: ProvenanceActor | null;
	released_by: ProvenanceActor | null;
	needs_by: ProvenanceActor | null;
}

export interface TaskProvenanceView {
	for: string | null;
	assigned_by: ProvenanceActor | null;
	released_by: ProvenanceActor | null;
	needs_by: ProvenanceActor | null;
}

export interface UpdateTaskOptions {
	title?: string | null;
	body?: string | null;
	needs?: number[] | null;
	for?: string | null;
	trust?: TrustZone;
	nowMs?: number;
}

export interface AssignTaskOptions {
	for: string | null;
	trust?: TrustZone;
	nowMs?: number;
}

export interface ApproveTaskOptions {
	note?: string | null;
	leaseSeconds?: number | null;
	force?: boolean;
	nowMs?: number;
}

export interface RejectTaskOptions {
	note?: string | null;
	reopen?: boolean;
	force?: boolean;
	nowMs?: number;
}

export interface TaskRow {
	id: number;
	ts: string;
	updated_at: string;
	title: string;
	body: string;
	channel: string | null;
	labels: Record<string, string>;
	status: TaskStatus;
	created_by_id: string;
	created_by_name: string;
	claimed_by_id: string | null;
	claimed_by_name: string | null;
	lease_expires_at: string | null;
	epoch: number;
	needs: number[];
	result: string | null;
	meta: Record<string, unknown>;
}

export interface CreateTaskOptions {
	title: string;
	body?: string | null;
	channel?: string | null;
	labels?: Record<string, string> | null;
	needs?: number[] | null;
	for?: string | null;
	trust?: TrustZone;
	meta?: Record<string, unknown> | null;
	paths?: string[] | null;
	repo?: string | null;
	exclusive?: boolean;
}

export interface ListTasksOptions {
	status?: TaskFilterStatus;
	channel?: string | null;
	labels?: Record<string, string> | null;
	limit?: number;
	nowMs?: number;
}

export interface ClaimTaskOptions {
	id?: number | null;
	channel?: string | null;
	labels?: Record<string, string> | null;
	leaseSeconds?: number | null;
	nowMs?: number;
	paths?: string[] | null;
	repo?: string | null;
	exclusive?: boolean;
	for?: string | null;
	force?: boolean;
	trust?: TrustZone;
}

export interface ReserveTaskOptions {
	paths: string[];
	repo?: string | null;
	title?: string | null;
	body?: string | null;
	channel?: string | null;
	labels?: Record<string, string> | null;
	exclusive?: boolean;
	leaseSeconds?: number | null;
	nowMs?: number;
}

export interface PruneReport {
	messages: number;
	tasks: number;
	scheduled: number;
	reactions: number;
	blobs: number;
	events?: number;
}

export interface BusStats {
	sessions: number;
	live: number;
	messages: number;
	tasks?: number;
	open_tasks?: number;
	claimed_tasks?: number;
	waiting_human_tasks?: number;
	pending_scheduled?: number;
}

export interface ReactionRow {
	message_id: number;
	session_id: string;
	session_name: string;
	reaction: string;
	ts: string;
}

export interface BusStore {
	readonly kind: BackendKind;
	migrate(): Promise<void>;
	close(): Promise<void>;
	heartbeat(me: Identity, options?: HeartbeatOptions): Promise<void>;
	setStatus(id: string, status: string): Promise<void>;
	setSessionChannels(sessionId: string, channels: string[] | null): Promise<void>;
	setSessionProfile(sessionId: string, patch: SessionProfilePatch): Promise<SessionRow | null>;
	listSessions(limit?: number): Promise<SessionRow[]>;
	findSessions(reference: string): Promise<SessionRow[]>;
	lastCounterpart(meId: string): Promise<{ id: string; name: string } | null>;
	send(
		me: { id: string; name: string },
		to: string,
		kind: Kind,
		text: string,
		options?: SendOptions,
	): Promise<SendResult>;
	poll(reader: string, sessionId: string, limit?: number, options?: PollOptions): Promise<MessageRow[]>;
	initCursor(reader: string, sessionId: string): Promise<void>;
	recent(sessionId: string, limit?: number, filter?: MessageFilter): Promise<MessageRow[]>;
	listMessages(limit?: number, filter?: MessageFilter): Promise<MessageRow[]>;
	getMessage(id: number): Promise<MessageRow | null>;
	updateMessageLabels(
		messageId: number,
		me: { id: string; name: string },
		options: UpdateMessageLabelsOptions,
	): Promise<MessageRow>;
	listEvents(options?: ListEventsOptions): Promise<BusEventRow[]>;
	latestEventSeq(): Promise<number>;
	getAttachmentData(messageId: number, index: number): Promise<AttachmentData | null>;
	getThread(messageId: number): Promise<MessageRow[]>;
	listChannels(): Promise<ChannelSummary[]>;
	addReaction(messageId: number, me: { id: string; name: string }, reaction: string): Promise<ReactionRow>;
	removeReaction(messageId: number, sessionId: string, reaction: string): Promise<boolean>;
	listReactions(messageIds: number[]): Promise<Record<number, ReactionRow[]>>;
	scheduleMessage(me: { id: string; name: string }, options: ScheduleMessageOptions): Promise<ScheduledMessageRow>;
	listScheduled(options?: ListScheduledOptions): Promise<ScheduledMessageRow[]>;
	cancelScheduled(
		id: number,
		me: { id: string; name: string },
		options?: { force?: boolean },
	): Promise<ScheduledMessageRow>;
	materializeDue(nowMs?: number): Promise<MessageRow[]>;
	awaitReply(
		reader: string,
		sessionId: string,
		replyTo: number,
		timeoutMs: number,
		intervalMs?: number,
	): Promise<MessageRow | null>;
	createTask(
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: CreateTaskOptions,
	): Promise<TaskRow>;
	updateTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: UpdateTaskOptions,
	): Promise<TaskRow>;
	assignTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options: AssignTaskOptions,
	): Promise<TaskRow>;
	reserveTask(me: { id: string; name: string }, options: ReserveTaskOptions): Promise<TaskRow>;
	getTask(id: number): Promise<TaskRow | null>;
	listTasks(options?: ListTasksOptions): Promise<TaskRow[]>;
	claimTask(
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options?: ClaimTaskOptions,
	): Promise<TaskRow | null>;
	renewTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		leaseSeconds?: number | null,
		nowMs?: number,
	): Promise<TaskRow>;
	completeTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs?: number,
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow>;
	failTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		result?: string | null,
		nowMs?: number,
		metaPatch?: Record<string, unknown> | null,
	): Promise<TaskRow>;
	releaseTask(
		id: number,
		epoch: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		nowMs?: number,
	): Promise<TaskRow>;
	holdTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		reason: string,
		nowMs?: number,
	): Promise<TaskRow>;
	approveTask(
		id: number,
		me: { id: string; name: string; agent?: string | null },
		options?: ApproveTaskOptions,
	): Promise<TaskRow>;
	rejectTask(
		id: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		options?: RejectTaskOptions,
	): Promise<TaskRow>;
	cancelTask(id: number, me: { id: string; name: string }): Promise<TaskRow>;
	prune(days?: number): Promise<number>;
	pruneAll(days?: number): Promise<PruneReport>;
	sweepSessions(): Promise<number>;
	stats(): Promise<BusStats>;
}

// ── Normalizers, validators, and task state helpers ──────────────────────────

export const CHANNEL_RE = /^[a-z0-9][a-z0-9/_-]{0,63}$/;
export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const MAX_LABELS = 16;
export const MAX_LABEL_VALUE_CHARS = 64;
const FORBIDDEN_LABEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LABEL_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function isAuthorLockedLabelKey(key: string): boolean {
	const k = key.trim().toLowerCase();
	return (
		(k.startsWith("board.author.") && k.length > "board.author.".length) ||
		(k.startsWith("author.") && k.length > "author.".length)
	);
}

export function isReservedBoardLabelKey(key: string): boolean {
	const k = key.trim().toLowerCase();
	return k.startsWith("board.") && !isAuthorLockedLabelKey(k);
}

function validateLabelKey(rawKey: string, options?: { allowReserved?: boolean }): string {
	if (typeof rawKey !== "string") {
		throw new BusError("validation_error", "label key must be a string");
	}
	const key = rawKey.trim().toLowerCase();
	if (FORBIDDEN_LABEL_KEYS.has(key)) {
		throw new BusError("validation_error", `forbidden label key '${rawKey}'`);
	}
	if (key === "board.author." || key === "author." || key === "board.") {
		throw new BusError("validation_error", `invalid label key '${rawKey}' (prefix requires a non-empty suffix)`);
	}
	if (!LABEL_KEY_RE.test(key)) {
		throw new BusError("validation_error", `invalid label key '${rawKey}' (must match ${LABEL_KEY_RE.source})`);
	}
	if (!options?.allowReserved && isReservedBoardLabelKey(key)) {
		throw new BusError(
			"validation_error",
			`reserved_label: label key '${key}' is reserved under board.* (use board.author.<key> for author-owned labels)`,
		);
	}
	return key;
}
export const MAX_TASK_TITLE_CHARS = 200;
export const MAX_TASK_RESULT_CHARS = 4000;
export const DEFAULT_LEASE_SECONDS = 900;
export const MIN_LEASE_SECONDS = 30;
export const MAX_LEASE_SECONDS = 86_400;
export const MIN_SCHEDULE_DELAY_SECONDS = 1;
export const MAX_SCHEDULE_DELAY_SECONDS = 30 * 86_400;
export const MAX_REACTION_CHARS = 24;

export function normalizeReaction(raw: string): string {
	if (typeof raw !== "string") {
		throw new BusError("validation_error", "reaction must be a string");
	}
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_REACTION_CHARS) {
		throw new BusError("validation_error", `reaction must be 1..${MAX_REACTION_CHARS} characters`);
	}
	if (/[\x00-\x1f\x7f]/.test(trimmed)) {
		throw new BusError("validation_error", "reaction must not contain newlines or control characters");
	}
	return trimmed;
}

export function resolveDeliverAtIso(options: {
	deliverInSeconds?: number | null;
	deliverAt?: string | null;
	nowMs?: number;
}): string {
	const hasIn = options.deliverInSeconds !== undefined && options.deliverInSeconds !== null;
	const hasAt = options.deliverAt !== undefined && options.deliverAt !== null && String(options.deliverAt).trim() !== "";
	if (hasIn && hasAt) {
		throw new BusError("validation_error", "cannot specify both deliver_in_seconds and deliver_at");
	}
	if (!hasIn && !hasAt) {
		throw new BusError("validation_error", "schedule requires either deliver_in_seconds (--in) or deliver_at (--at)");
	}
	const nowMs = options.nowMs ?? Date.now();
	let targetMs: number;
	if (hasIn) {
		const sec = Number(options.deliverInSeconds);
		if (!Number.isFinite(sec) || sec < MIN_SCHEDULE_DELAY_SECONDS || sec > MAX_SCHEDULE_DELAY_SECONDS) {
			throw new BusError(
				"validation_error",
				`deliver_in_seconds must be between ${MIN_SCHEDULE_DELAY_SECONDS}s and ${MAX_SCHEDULE_DELAY_SECONDS}s (30d)`,
			);
		}
		targetMs = nowMs + Math.round(sec * 1000);
	} else {
		const parsed = Date.parse(String(options.deliverAt).trim());
		if (!Number.isFinite(parsed)) {
			throw new BusError("validation_error", `invalid ISO-8601 deliver_at timestamp '${options.deliverAt}'`);
		}
		const deltaSec = (parsed - nowMs) / 1000;
		if (deltaSec < MIN_SCHEDULE_DELAY_SECONDS || deltaSec > MAX_SCHEDULE_DELAY_SECONDS) {
			throw new BusError(
				"validation_error",
				`deliver_at must be between ${MIN_SCHEDULE_DELAY_SECONDS}s and 30d in the future`,
			);
		}
		targetMs = parsed;
	}
	return canonicalIso(targetMs);
}

export function canonicalIso(ms = Date.now()): string {
	if (!Number.isFinite(ms)) throw new BusError("validation_error", "invalid timestamp");
	return new Date(ms).toISOString();
}

export function normalizeChannel(raw?: string | null): string | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = raw.trim().replace(/^#/, "").replace(/^channel:/i, "").toLowerCase();
	if (!trimmed) return null;
	if (!CHANNEL_RE.test(trimmed) || trimmed.includes("//") || trimmed.endsWith("/")) {
		throw new BusError(
			"validation_error",
			`invalid channel '${raw}' (must match ${CHANNEL_RE.source}, no trailing or double slashes)`,
		);
	}
	return trimmed;
}

export function normalizeLabels(
	raw?: Record<string, unknown> | null,
	options?: { allowReserved?: boolean },
): Record<string, string> {
	if (!raw) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "labels must be a key-value object");
	}
	const out: Record<string, string> = {};
	const entries = Object.entries(raw);
	if (entries.length > MAX_LABELS) {
		throw new BusError("validation_error", `too many labels (${entries.length}; max ${MAX_LABELS})`);
	}
	for (const [rawKey, rawVal] of entries) {
		const key = validateLabelKey(rawKey, options);
		if (rawVal === undefined || rawVal === null) {
			throw new BusError("validation_error", `label '${key}' cannot be empty`);
		}
		const rawStr = String(rawVal);
		if (LABEL_CONTROL_CHAR_RE.test(rawStr)) {
			throw new BusError("validation_error", `label '${key}' value must not contain control characters`);
		}
		const val = rawStr.trim();
		if (!val || val.length > MAX_LABEL_VALUE_CHARS) {
			throw new BusError(
				"validation_error",
				`label '${key}' value must be 1..${MAX_LABEL_VALUE_CHARS} chars`,
			);
		}
		out[key] = val;
	}
	return out;
}

export const MAX_MESSAGE_DATA_BYTES = 16_384;

export function validateMessageData(raw?: unknown): Record<string, unknown> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "message data must be a plain JSON object");
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(raw);
	} catch {
		throw new BusError("validation_error", "message data must be JSON-serializable");
	}
	if (!serialized || !serialized.startsWith("{")) {
		throw new BusError("validation_error", "message data must be a plain JSON object");
	}
	const bytes = Buffer.byteLength(serialized, "utf8");
	if (bytes > MAX_MESSAGE_DATA_BYTES) {
		throw new BusError(
			"validation_error",
			`message data exceeds ${MAX_MESSAGE_DATA_BYTES} bytes (got ${bytes} bytes)`,
		);
	}
	return JSON.parse(serialized) as Record<string, unknown>;
}

export function normalizeLabelConditions(
	raw?: Record<string, string | null | undefined> | null,
	options?: { allowReserved?: boolean },
): Record<string, string | null> {
	if (!raw) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "ifMatch conditions must be a key-value object");
	}
	const out: Record<string, string | null> = {};
	for (const [rawKey, rawVal] of Object.entries(raw)) {
		const key = validateLabelKey(rawKey, options);
		if (rawVal === null || rawVal === undefined) {
			out[key] = null;
		} else {
			const rawStr = String(rawVal);
			if (LABEL_CONTROL_CHAR_RE.test(rawStr)) {
				throw new BusError("validation_error", `label '${key}' value must not contain control characters`);
			}
			const val = rawStr.trim();
			if (val === "") {
				out[key] = null;
			} else if (val.length > MAX_LABEL_VALUE_CHARS) {
				throw new BusError("validation_error", `label '${key}' value must be <= ${MAX_LABEL_VALUE_CHARS} chars`);
			} else {
				out[key] = val;
			}
		}
	}
	return out;
}

export function parseLabelConditions(pairs: readonly string[]): Record<string, string | null> {
	const raw: Record<string, string | null> = Object.create(null);
	for (const pair of pairs) {
		const eq = pair.indexOf("=");
		if (eq <= 0) {
			throw new BusError("validation_error", `invalid label condition '${pair}' (expected key=value or key=)`);
		}
		const key = pair.slice(0, eq);
		const val = pair.slice(eq + 1);
		raw[key] = val === "" ? null : val;
	}
	return normalizeLabelConditions(raw);
}

export function applyLabelMutation(
	currentLabels: Record<string, string> | undefined,
	options: UpdateMessageLabelsOptions,
	authContext?: LabelAuthContext,
): Record<string, string> {
	const setMap = options.set ? normalizeLabels(options.set) : {};
	const unsetList = (options.unset ?? []).map((rawKey) => validateLabelKey(rawKey));
	for (const key of unsetList) {
		if (Object.prototype.hasOwnProperty.call(setMap, key)) {
			throw new BusError("validation_error", `label key '${key}' cannot appear in both set and unset`);
		}
	}
	if (Object.keys(setMap).length === 0 && unsetList.length === 0) {
		throw new BusError("validation_error", "label update requires at least one key in set or unset");
	}
	const conditions = normalizeLabelConditions(options.ifMatch);

	if (authContext && authContext.actorId !== authContext.authorId) {
		const force = Boolean(authContext.force ?? options.force);
		const trust = authContext.actorTrust ?? options.actorTrust;
		const canForce = force && trust === "human_supervisor";
		if (!canForce) {
			for (const key of [...Object.keys(setMap), ...unsetList]) {
				if (isAuthorLockedLabelKey(key)) {
					throw new BusError(
						"permission_denied",
						`label '${key}' is author-locked and can only be changed by message author '${authContext.authorId}'`,
					);
				}
			}
		}
	}

	const current = { ...(currentLabels ?? {}) };
	for (const [k, expected] of Object.entries(conditions)) {
		const actual = Object.prototype.hasOwnProperty.call(current, k) ? current[k]! : null;
		if (actual !== expected) {
			throw new BusError(
				"conflict",
				`label precondition failed for '${k}': expected ${expected === null ? "<absent>" : `'${expected}'`}, found ${actual === null ? "<absent>" : `'${actual}'`}`,
			);
		}
	}
	for (const key of unsetList) delete current[key];
	for (const [k, v] of Object.entries(setMap)) current[k] = v;
	if (Object.keys(current).length > MAX_LABELS) {
		throw new BusError(
			"validation_error",
			`merged labels exceed max ${MAX_LABELS} keys (got ${Object.keys(current).length})`,
		);
	}
	return current;
}

export function sanitizeMetaForEvent(meta: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
	const out: Record<string, unknown> = { ...meta };
	if (Array.isArray(out.attachments)) {
		out.attachments = out.attachments.map((att) => {
			if (!att || typeof att !== "object" || Array.isArray(att)) return att;
			const { data_base64: _strip, ...rest } = att as Record<string, unknown>;
			return rest;
		});
	}
	return out;
}

export function eventMatchesTypes(type: string, filters?: readonly string[] | null): boolean {
	if (!filters || filters.length === 0) return true;
	const norm = filters.map((f) => f.trim().toLowerCase()).filter(Boolean);
	if (norm.length === 0) return true;
	const lower = type.toLowerCase();
	return norm.some((f) => lower === f || lower.startsWith(`${f}.`));
}

export function eventVisibleTo(
	ev: Pick<BusEventRow, "vis_from_id" | "vis_to_id">,
	visibleToId?: string | null,
): boolean {
	if (!ev.vis_to_id) return true;
	if (!visibleToId) return false;
	return ev.vis_from_id === visibleToId || ev.vis_to_id === visibleToId;
}

export function parseLabelPairs(pairs: readonly string[]): Record<string, string> {
	const raw: Record<string, string> = Object.create(null);
	for (const pair of pairs) {
		const eq = pair.indexOf("=");
		if (eq <= 0) {
			throw new BusError("validation_error", `invalid label '${pair}' (expected key=value)`);
		}
		raw[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	return normalizeLabels(raw);
}

export function parseDurationSeconds(raw: string | number): number {
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) {
			throw new BusError("validation_error", `invalid duration '${raw}'`);
		}
		return Math.round(raw);
	}
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) throw new BusError("validation_error", "empty duration");
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (seconds <= 0) throw new BusError("validation_error", `invalid duration '${raw}'`);
		return seconds;
	}
	const tokenRe = /(\d+)\s*([smhd])/g;
	let total = 0;
	let matched = "";
	for (const match of trimmed.matchAll(tokenRe)) {
		const amount = Number(match[1]);
		const unit = match[2];
		matched += match[0];
		if (unit === "s") total += amount;
		else if (unit === "m") total += amount * 60;
		else if (unit === "h") total += amount * 3600;
		else if (unit === "d") total += amount * 86_400;
	}
	if (!matched || matched.replace(/\s+/g, "") !== trimmed.replace(/\s+/g, "") || total <= 0) {
		throw new BusError("validation_error", `invalid duration '${raw}' (examples: 30s, 5m, 1h30m, 1d)`);
	}
	return total;
}

export function clampLeaseSeconds(raw?: number | string | null): number {
	if (raw === undefined || raw === null) return DEFAULT_LEASE_SECONDS;
	const parsed = typeof raw === "string" ? parseDurationSeconds(raw) : Math.round(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new BusError("validation_error", `invalid lease duration '${raw}'`);
	}
	return Math.min(MAX_LEASE_SECONDS, Math.max(MIN_LEASE_SECONDS, parsed));
}

export function validateTaskTitle(raw: string): string {
	const title = (raw ?? "").replace(/\s+/g, " ").trim();
	if (!title) throw new BusError("validation_error", "task title cannot be empty");
	if (title.length > MAX_TASK_TITLE_CHARS) {
		throw new BusError("validation_error", `task title exceeds ${MAX_TASK_TITLE_CHARS} chars`);
	}
	return title;
}

export function validateTaskResult(raw?: string | null): string | null {
	if (raw === undefined || raw === null) return null;
	const text = raw.trim();
	if (!text) return null;
	return text.length <= MAX_TASK_RESULT_CHARS ? text : `${text.slice(0, MAX_TASK_RESULT_CHARS - 1)}…`;
}

export function validateNeedsInput(raw?: readonly number[] | null): number[] {
	if (!raw || raw.length === 0) return [];
	const seen = new Set<number>();
	const out: number[] = [];
	for (const id of raw) {
		if (!Number.isInteger(id) || id <= 0) {
			throw new BusError("invalid_dependency", `invalid dependency task id '${id}' (must be a positive integer)`);
		}
		if (seen.has(id)) {
			throw new BusError("invalid_dependency", `duplicate dependency task id #${id}`);
		}
		seen.add(id);
		out.push(id);
	}
	return out;
}

export const MAX_ASSIGNEE_CHARS = 128;

export function normalizeAssignee(raw?: string | null): string | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string") {
		throw new BusError("validation_error", "assignee must be a string or null");
	}
	if (LABEL_CONTROL_CHAR_RE.test(raw)) {
		throw new BusError("validation_error", "assignee must not contain control characters");
	}
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (trimmed.length > MAX_ASSIGNEE_CHARS) {
		throw new BusError("validation_error", `assignee exceeds ${MAX_ASSIGNEE_CHARS} chars`);
	}
	return trimmed;
}

function parseProvenanceActor(raw: unknown): ProvenanceActor | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.id !== "string" || typeof obj.name !== "string" || typeof obj.at !== "string") return null;
	const trust = typeof obj.trust === "string" ? (obj.trust as TrustZone) : "untrusted";
	return { id: obj.id, name: obj.name, trust, at: obj.at };
}

export function extractTaskProvenance(meta?: Record<string, unknown> | null): TaskProvenanceMeta | null {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
	const raw = meta.provenance;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	const createdBy = parseProvenanceActor(obj.created_by);
	if (!createdBy) return null;
	const forVal = typeof obj.for === "string" && obj.for.trim() ? obj.for.trim() : null;
	return {
		created_by: createdBy,
		for: forVal,
		assigned_by: parseProvenanceActor(obj.assigned_by),
		released_by: parseProvenanceActor(obj.released_by),
		needs_by: parseProvenanceActor(obj.needs_by),
	};
}

export function formatTaskProvenanceView(task: Pick<TaskRow, "meta">): TaskProvenanceView {
	const prov = extractTaskProvenance(task.meta);
	if (!prov) {
		return { for: null, assigned_by: null, released_by: null, needs_by: null };
	}
	return {
		for: prov.for,
		assigned_by: prov.assigned_by,
		released_by: prov.released_by,
		needs_by: prov.needs_by,
	};
}

export function needsListsEqual(a: readonly number[], b: readonly number[]): boolean {
	if (a.length !== b.length) return false;
	const setA = new Set(a);
	if (setA.size !== b.length) return false;
	for (const id of b) {
		if (!setA.has(id)) return false;
	}
	return true;
}

export function validateNeedsCycle(
	taskId: number,
	nextNeeds: readonly number[],
	allTasks: ReadonlyArray<Pick<TaskRow, "id" | "status" | "needs">>,
): void {
	const byId = new Map(allTasks.map((t) => [t.id, t]));
	for (const depId of nextNeeds) {
		if (depId === taskId) {
			throw new BusError("invalid_dependency", `task #${taskId} cannot depend on itself`);
		}
		const dep = byId.get(depId);
		if (!dep) {
			throw new BusError("invalid_dependency", `dependency task #${depId} does not exist`);
		}
		if (dep.status === "cancelled") {
			throw new BusError("invalid_dependency", `dependency task #${depId} is cancelled`);
		}
	}
	// DFS from each dependency to ensure taskId is not reachable (cycle check)
	const visited = new Set<number>();
	const stack = [...nextNeeds];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (cur === taskId) {
			throw new BusError("invalid_dependency", `dependency cycle detected involving task #${taskId}`);
		}
		if (visited.has(cur)) continue;
		visited.add(cur);
		const node = byId.get(cur);
		if (!node || !Array.isArray(node.needs)) continue;
		for (const next of node.needs) {
			if (next === taskId) {
				throw new BusError("invalid_dependency", `dependency cycle detected involving task #${taskId}`);
			}
			if (!visited.has(next)) stack.push(next);
		}
	}
}

function legacyCreatedByFallback(task: Pick<TaskRow, "created_by_id" | "created_by_name" | "ts">): ProvenanceActor {
	return {
		id: task.created_by_id,
		name: task.created_by_name,
		trust: task.created_by_id.startsWith("cli:") || task.created_by_id === "ui:supervisor"
			? "human_supervisor"
			: "local_verified_peer",
		at: task.ts,
	};
}

export function buildCreatedTaskProvenance(
	actor: ProvenanceActor,
	targetFor: string | null,
	needs: readonly number[],
): TaskProvenanceMeta {
	return {
		created_by: actor,
		for: targetFor,
		assigned_by: actor,
		released_by: null,
		needs_by: needs.length > 0 ? actor : null,
	};
}

export function buildReleasedTaskProvenance(
	task: Pick<TaskRow, "created_by_id" | "created_by_name" | "ts" | "meta">,
	actor: ProvenanceActor,
): TaskProvenanceMeta {
	const prev = extractTaskProvenance(task.meta);
	return {
		created_by: prev?.created_by ?? legacyCreatedByFallback(task),
		for: null,
		assigned_by: actor,
		released_by: actor,
		needs_by: prev?.needs_by ?? null,
	};
}

export function buildUpdatedTaskProvenance(
	task: Pick<TaskRow, "created_by_id" | "created_by_name" | "ts" | "needs" | "meta">,
	actor: ProvenanceActor,
	patch: {
		hasFor: boolean;
		nextFor: string | null;
		hasNeeds: boolean;
		nextNeeds: readonly number[];
	},
): TaskProvenanceMeta | null {
	const prev = extractTaskProvenance(task.meta);
	if (!patch.hasFor && !patch.hasNeeds) {
		return prev;
	}
	const prevFor = prev?.for ?? null;
	let nextFor = prevFor;
	let nextAssignedBy = prev?.assigned_by ?? null;
	let nextReleasedBy = prev?.released_by ?? null;
	let nextNeedsBy = prev?.needs_by ?? null;
	let changed = false;

	if (patch.hasFor) {
		nextFor = patch.nextFor;
		if (nextFor !== prevFor || nextAssignedBy === null) {
			nextAssignedBy = actor;
			if (nextFor === null && (prevFor !== null || prev?.assigned_by === null)) {
				nextReleasedBy = actor;
			}
			changed = true;
		}
	}

	if (patch.hasNeeds) {
		const needsChanged = !needsListsEqual(task.needs, patch.nextNeeds);
		if (needsChanged) {
			nextNeedsBy = patch.nextNeeds.length > 0 ? actor : null;
			changed = true;
		}
	}

	if (!changed && prev) return prev;
	if (!changed && !prev) return null;

	return {
		created_by: prev?.created_by ?? legacyCreatedByFallback(task),
		for: nextFor,
		assigned_by: nextAssignedBy,
		released_by: nextReleasedBy,
		needs_by: nextNeedsBy,
	};
}

export function taskMatchesClaimTarget(
	task: Pick<TaskRow, "meta">,
	me: { id: string; name: string },
	options?: { for?: string | null },
): boolean {
	const target = extractTaskProvenance(task.meta)?.for ?? null;
	if (!target) return true;
	if (target === me.id || target === me.name) return true;
	if (options?.for && target === options.for.trim()) return true;
	return false;
}

/**
 * Detect whether setting `nodeId`'s dependencies to `newNeeds` introduces a
 * direct or transitive cycle in the dependency graph.
 */
export function detectDependencyCycle(
	edges: Map<number, readonly number[]>,
	nodeId: number,
	newNeeds: readonly number[],
): boolean {
	if (newNeeds.includes(nodeId)) return true;
	const visited = new Set<number>();
	const stack = [...newNeeds];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current === nodeId) return true;
		if (visited.has(current)) continue;
		visited.add(current);
		const deps = edges.get(current);
		if (deps) {
			for (const next of deps) stack.push(next);
		}
	}
	return false;
}

export function labelsMatch(
	itemLabels: Record<string, string>,
	filter?: Record<string, string> | null,
): boolean {
	if (!filter) return true;
	for (const [k, v] of Object.entries(filter)) {
		if (itemLabels[k] !== v) return false;
	}
	return true;
}

export function channelMatchesPrefix(
	itemChannel: string | null | undefined,
	filterChannel?: string | null,
): boolean {
	if (!filterChannel) return true;
	if (!itemChannel) return false;
	return itemChannel === filterChannel || itemChannel.startsWith(`${filterChannel}/`);
}

export function parseChannelRef(to: string): string | null {
	const trimmed = (to ?? "").trim();
	if (trimmed.startsWith("#") || /^channel:/i.test(trimmed)) {
		const ch = normalizeChannel(trimmed);
		if (!ch) throw new BusError("validation_error", `invalid channel target '${to}'`);
		return ch;
	}
	return null;
}

export function normalizeChannelList(channels?: readonly string[] | null): string[] | null {
	if (!channels || channels.length === 0) return null;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of channels) {
		const norm = normalizeChannel(raw);
		if (!norm) continue;
		if (!seen.has(norm)) {
			seen.add(norm);
			out.push(norm);
		}
	}
	return out.length > 0 ? out : null;
}

export function channelMatchesSubscription(
	channel: string | null | undefined,
	subscriptions: readonly string[] | null | undefined,
): boolean {
	if (!channel) return true;
	if (!subscriptions || subscriptions.length === 0) return true;
	return subscriptions.some((sub) => channel === sub || channel.startsWith(`${sub}/`));
}

export function extractSessionChannels(meta: unknown): string[] | null {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
	const raw = (meta as Record<string, unknown>).channels;
	if (!Array.isArray(raw)) return null;
	const out = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
	return out.length > 0 ? out : null;
}

export const ROLE_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
export const SEAT_RE = /^[a-z0-9][a-z0-9_./-]{0,47}$/;
export const MAX_CAPABILITIES = 16;

export function normalizeRole(raw?: string | null): string | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = raw.trim().replace(/^role:/i, "").toLowerCase();
	if (!trimmed) return null;
	if (!ROLE_RE.test(trimmed)) {
		throw new BusError("validation_error", `invalid role '${raw}' (use 1..32 lowercase [a-z0-9_.-])`);
	}
	return trimmed;
}

export function normalizeSeat(raw?: string | null): string | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = raw.trim().replace(/^seat:/i, "").toLowerCase();
	if (!trimmed) return null;
	if (!SEAT_RE.test(trimmed)) {
		throw new BusError("validation_error", `invalid seat '${raw}' (use 1..48 lowercase [a-z0-9_./-])`);
	}
	return trimmed;
}

export function normalizeCapabilities(raw?: readonly string[] | null): string[] | null {
	if (raw === undefined || raw === null) return null;
	if (!Array.isArray(raw)) {
		throw new BusError("validation_error", "capabilities must be an array of strings or null");
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const norm = normalizeRole(item);
		if (norm && !seen.has(norm)) {
			seen.add(norm);
			out.push(norm);
		}
	}
	if (out.length > MAX_CAPABILITIES) {
		throw new BusError("validation_error", `at most ${MAX_CAPABILITIES} capabilities per session`);
	}
	return out.length > 0 ? out : null;
}

export function extractSessionProfile(meta: unknown): {
	role: string | null;
	capabilities: string[] | null;
	seat: string | null;
	repo: string | null;
	branch: string | null;
	rex_block: string | null;
} {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
		return { role: null, capabilities: null, seat: null, repo: null, branch: null, rex_block: null };
	}
	const m = meta as Record<string, unknown>;
	const role = typeof m.role === "string" && m.role.trim() ? m.role.trim().toLowerCase() : null;
	const seat = typeof m.seat === "string" && m.seat.trim() ? m.seat.trim().toLowerCase() : null;
	const repo = typeof m.repo === "string" && m.repo.trim() ? m.repo.trim() : null;
	const branch = typeof m.branch === "string" && m.branch.trim() ? m.branch.trim() : null;
	const rex_block = typeof m.rex_block === "string" && m.rex_block.trim() ? m.rex_block.trim() : null;
	const caps = Array.isArray(m.capabilities)
		? m.capabilities.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		: [];
	return {
		role,
		capabilities: caps.length > 0 ? caps : null,
		seat,
		repo,
		branch,
		rex_block,
	};
}

export function applySessionProfilePatch(
	currentMeta: Record<string, unknown>,
	patch: SessionProfilePatch,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...currentMeta };
	if (patch.role !== undefined) {
		const norm = normalizeRole(patch.role);
		if (norm === null) delete next.role;
		else next.role = norm;
	}
	if (patch.capabilities !== undefined) {
		const norm = normalizeCapabilities(patch.capabilities);
		if (norm === null) delete next.capabilities;
		else next.capabilities = norm;
	}
	if (patch.seat !== undefined) {
		const norm = normalizeSeat(patch.seat);
		if (norm === null) delete next.seat;
		else next.seat = norm;
	}
	for (const key of ["repo", "branch", "rex_block", "rex_session", "pubkey", "interrupted_hold_until"] as const) {
		if (patch[key] !== undefined) {
			const val = patch[key]?.trim() || null;
			if (val === null) delete next[key];
			else next[key] = val;
		}
	}
	return next;
}

export function sessionMatchesRole(row: SessionRow, query: string): boolean {
	const q = query.trim().replace(/^role:/i, "").toLowerCase();
	if (!q) return false;
	if (row.role && row.role.toLowerCase() === q) return true;
	if (row.capabilities && row.capabilities.some((c) => c.toLowerCase() === q)) return true;
	return false;
}

export function sessionMatchesSeat(row: SessionRow, query: string): boolean {
	const q = query.trim().replace(/^seat:/i, "").toLowerCase();
	if (!q) return false;
	return Boolean(row.seat && row.seat.toLowerCase() === q);
}

/** Rank candidate sessions for `role:<role>` anycast: idle before working, exact role before capability, then freshest. */
export function sortSessionsForAnycast(rows: SessionRow[], roleQuery?: string): SessionRow[] {
	const q = roleQuery?.trim().replace(/^role:/i, "").toLowerCase() ?? "";
	return [...rows].sort((a, b) => {
		const aIdle = a.status === "idle" ? 1 : 0;
		const bIdle = b.status === "idle" ? 1 : 0;
		if (aIdle !== bIdle) return bIdle - aIdle;
		if (q) {
			const aExact = a.role?.toLowerCase() === q ? 1 : 0;
			const bExact = b.role?.toLowerCase() === q ? 1 : 0;
			if (aExact !== bExact) return bExact - aExact;
		}
		return b.last_seen.localeCompare(a.last_seen);
	});
}

export function messageMatchesFilter(row: MessageRow, filter?: MessageFilter): boolean {
	if (!filter) return true;
	if (filter.pinnedOnly) {
		const pinVal = row.labels?.pin;
		if (typeof pinVal !== "string" || !pinVal.trim() || pinVal.trim().toLowerCase() === "false") {
			return false;
		}
	}
	if (filter.channel) {
		const norm = normalizeChannel(filter.channel);
		if (!channelMatchesPrefix(row.channel ?? null, norm)) return false;
	}
	if (filter.threadId !== undefined && filter.threadId !== null) {
		const root = row.thread_id ?? row.id;
		if (root !== filter.threadId && row.id !== filter.threadId) return false;
	}
	if (filter.labels && Object.keys(filter.labels).length > 0) {
		if (!labelsMatch(row.labels ?? {}, normalizeLabels(filter.labels))) return false;
	}
	if (filter.search && filter.search.trim()) {
		const q = filter.search.trim().toLowerCase();
		if (!row.text.toLowerCase().includes(q)) return false;
	}
	return true;
}

export function isLeaseActive(task: Pick<TaskRow, "status" | "lease_expires_at">, nowMs = Date.now()): boolean {
	if (task.status !== "claimed" || !task.lease_expires_at) return false;
	const exp = Date.parse(task.lease_expires_at);
	return Number.isFinite(exp) && exp > nowMs;
}

export function validateApprovalReason(reason: string): string {
	const cleaned = (reason ?? "").trim();
	if (!cleaned) throw new BusError("validation_error", "hold reason cannot be empty");
	if (cleaned.length > 1000) throw new BusError("validation_error", "hold reason exceeds 1000 characters");
	return cleaned;
}

export function extractTaskApproval(meta: unknown): TaskApprovalMeta | null {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
	const raw = (meta as Record<string, unknown>).approval;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.prompt !== "string") return null;
	return {
		prompt: obj.prompt,
		requested_at: typeof obj.requested_at === "string" ? obj.requested_at : "",
		requested_by_id: typeof obj.requested_by_id === "string" ? obj.requested_by_id : "",
		requested_by_name: typeof obj.requested_by_name === "string" ? obj.requested_by_name : "",
		required_policy:
			obj.required_policy === "human_only" || obj.required_policy === "any_peer" ? obj.required_policy : undefined,
		decision: obj.decision === "approved" || obj.decision === "rejected" ? obj.decision : undefined,
		decided_at: typeof obj.decided_at === "string" ? obj.decided_at : undefined,
		decided_by_id: typeof obj.decided_by_id === "string" ? obj.decided_by_id : undefined,
		decided_by_name: typeof obj.decided_by_name === "string" ? obj.decided_by_name : undefined,
		decided_by_agent:
			typeof obj.decided_by_agent === "string" || obj.decided_by_agent === null ? obj.decided_by_agent : undefined,
		note: typeof obj.note === "string" || obj.note === null ? obj.note : undefined,
	};
}

export function taskEffectiveState(
	task: TaskRow,
	allById: Map<number, Pick<TaskRow, "status">>,
	nowMs = Date.now(),
): "ready" | "blocked" | "claimed" | "waiting_human" | "completed" | "failed" | "cancelled" {
	if (
		task.status === "waiting_human" ||
		task.status === "completed" ||
		task.status === "failed" ||
		task.status === "cancelled"
	) {
		return task.status;
	}
	if (isLeaseActive(task, nowMs)) return "claimed";
	for (const depId of task.needs) {
		const dep = allById.get(depId);
		if (!dep || dep.status !== "completed") return "blocked";
	}
	return "ready";
}

/**
 * Post-commit best-effort notification to the task owner when a waiting_human gate is decided.
 * Returns the created MessageRow if sent, or null if the owner is offline/unreachable (never throws).
 */
export async function notifyTaskApprovalDecision(
	store: BusStore,
	decider: { id: string; name: string },
	task: TaskRow,
	decision: "approved" | "rejected",
	note?: string | null,
): Promise<MessageRow | null> {
	const approval = extractTaskApproval(task.meta);
	const ownerId = approval?.requested_by_id || task.claimed_by_id;
	if (!ownerId || ownerId === decider.id) return null;
	const detail = note?.trim() ? ` — ${note.trim()}` : "";
	const suffix =
		decision === "approved"
			? ` (epoch ${task.epoch}, lease until ${task.lease_expires_at ?? "active"})`
			: task.status === "open"
				? " (reopened to queue)"
				: " (marked failed)";
	const text = `[task #${task.id} ${decision}] ${task.title}${suffix}${detail}`;
	try {
		const sent = await store.send(decider, ownerId, "steer", text, {
			channel: task.channel ?? undefined,
		});
		return await store.getMessage(sent.id);
	} catch {
		// Owner may have gone offline since holding the task; never fail the committed approval decision
		return null;
	}
}

export function taskMatchesFilter(
	task: TaskRow,
	allById: Map<number, Pick<TaskRow, "status">>,
	options: ListTasksOptions = {},
	nowMs = options.nowMs ?? Date.now(),
): boolean {
	const statusFilter = options.status ?? "all";
	const eff = taskEffectiveState(task, allById, nowMs);
	if (statusFilter !== "all") {
		if (statusFilter === "open") {
			if (eff !== "ready" && eff !== "blocked") return false;
		} else if (eff !== statusFilter) {
			return false;
		}
	}
	if (options.channel && !channelMatchesPrefix(task.channel, normalizeChannel(options.channel))) {
		return false;
	}
	if (options.labels && !labelsMatch(task.labels, normalizeLabels(options.labels))) {
		return false;
	}
	return true;
}

export function localHost(): string {
	try {
		return hostname();
	} catch {
		return "unknown-host";
	}
}

export interface LivenessFields {
	status: string;
	host: string;
	pid: number | null;
	age_seconds: number;
}

/** A row this old, with no live pid to prove it, is treated as gone. */
export const LIVE_WINDOW_S = 300;

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Drop rows whose session is provably gone.
 * Same host + pid: `kill(pid, 0)` is the proof. Otherwise fall back to age.
 */
export function alive(row: LivenessFields): boolean {
	if (row.status === "offline") return false;
	if (row.host === localHost() && row.pid !== null) return pidAlive(row.pid);
	return row.age_seconds < LIVE_WINDOW_S;
}

/** Identity for a process that is not itself an omp session (CLI sends). */
export function cliIdentity(name?: string): Identity {
	return {
		id: `cli:${localHost()}:${process.pid}`,
		name: name?.trim() || `cli@${localHost()}`,
		host: localHost(),
		agent: "cli",
		pid: process.pid,
	};
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
