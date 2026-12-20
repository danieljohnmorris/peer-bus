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
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	SHA256_HEX_RE,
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
	pidAlive,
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
	type AttachmentMeta,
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
	channels?: string[] | null;
	meta?: Record<string, unknown>;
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
	const deadline = Date.now() + 10_000;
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
			await sleep(5 + Math.floor(Math.random() * 11));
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
	const metaObj = raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? raw.meta : {};
	const profile = extractSessionProfile(metaObj);
	const channels = raw.channels ?? extractSessionChannels(metaObj);
	return {
		...raw,
		agent: raw.agent ?? null,
		channels,
		role: profile.role,
		capabilities: profile.capabilities,
		seat: profile.seat,
		repo: profile.repo,
		branch: profile.branch,
		rex_block: profile.rex_block,
		meta: metaObj,
		age_seconds,
	};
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
		if (s.channels && s.channels.length > 0) lines.push(`- **channels**: ${s.channels.map((c) => `#${c}`).join(", ")}`);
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
				sessions.push({
					...parsed,
					agent: parsed.agent ?? null,
					channels: Array.isArray(parsed.channels) ? parsed.channels : null,
				});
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
		channel: msg.channel ?? null,
		thread_id: msg.thread_id ?? null,
		labels: msg.labels ?? {},
		meta: msg.meta,
	};
	const target = msg.to_id ?? (msg.channel ? `#${msg.channel}` : "all");
	const reply = msg.reply_to ? ` (reply to #${msg.reply_to})` : "";
	const labelEntries = Object.entries(msg.labels ?? {});
	const labelTag = labelEntries.length > 0 ? ` [${labelEntries.map(([k, v]) => `${k}=${v}`).join(", ")}]` : "";
	return [
		`## #${msg.id} | ${msg.ts} | ${msg.kind} | ${msg.from_name} -> ${target}${reply}${labelTag}`,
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
			const rawLabels = header.labels && typeof header.labels === "object" && !Array.isArray(header.labels) ? header.labels : {};
			const labels: Record<string, string> = {};
			for (const [k, v] of Object.entries(rawLabels)) {
				if (typeof v === "string") labels[k] = v;
			}
			messages.push({
				id: Number(header.id),
				ts: header.ts,
				from_id: header.from_id,
				from_name: header.from_name,
				to_id: header.to_id ?? null,
				kind: header.kind as Kind,
				reply_to: header.reply_to === null || header.reply_to === undefined ? null : Number(header.reply_to),
				channel: typeof header.channel === "string" && header.channel ? header.channel : null,
				thread_id: header.thread_id === null || header.thread_id === undefined ? null : Number(header.thread_id),
				labels,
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

function serializeTask(task: TaskRow): string {
	const header = {
		id: task.id,
		ts: task.ts,
		updated_at: task.updated_at,
		title: task.title,
		channel: task.channel,
		labels: task.labels,
		status: task.status,
		created_by_id: task.created_by_id,
		created_by_name: task.created_by_name,
		claimed_by_id: task.claimed_by_id,
		claimed_by_name: task.claimed_by_name,
		lease_expires_at: task.lease_expires_at,
		epoch: task.epoch,
		needs: task.needs,
		result: task.result,
		meta: task.meta,
	};
	const ch = task.channel ? ` #${task.channel}` : "";
	const claim = task.claimed_by_name ? ` (claimed by ${task.claimed_by_name}, epoch ${task.epoch})` : "";
	return [
		`## #${task.id} [${task.status}]${ch} ${task.title}${claim}`,
		`<!-- bus:${JSON.stringify(header)} -->`,
		"",
		escapeBody(task.body),
		"",
		MSG_END,
		"",
	].join("\n");
}

function serializeTasks(tasks: TaskRow[]): string {
	const header = "# peer-bus tasks\n\n";
	return header + tasks.map(serializeTask).join("\n");
}

function parseTasks(content: string): TaskRow[] {
	const tasks: TaskRow[] = [];
	const lines = content.split("\n");
	let i = 0;
	while (i < lines.length) {
		const match = MSG_META_RE.exec(lines[i]!.trim());
		if (!match) {
			i++;
			continue;
		}
		let header: Omit<TaskRow, "body"> | null = null;
		try {
			header = JSON.parse(match[1]!) as Omit<TaskRow, "body">;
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
			tasks.push({
				id: Number(header.id),
				ts: header.ts,
				updated_at: header.updated_at ?? header.ts,
				title: header.title ?? "",
				body: unescapeBody(bodyLines),
				channel: header.channel ?? null,
				labels: header.labels && typeof header.labels === "object" ? header.labels : {},
				status: (header.status ?? "open") as TaskStatus,
				created_by_id: header.created_by_id ?? "",
				created_by_name: header.created_by_name ?? "",
				claimed_by_id: header.claimed_by_id ?? null,
				claimed_by_name: header.claimed_by_name ?? null,
				lease_expires_at: header.lease_expires_at ?? null,
				epoch: Number(header.epoch ?? 0),
				needs: Array.isArray(header.needs) ? header.needs.map(Number) : [],
				result: header.result ?? null,
				meta: header.meta && typeof header.meta === "object" ? header.meta : {},
			});
		}
	}
	return tasks;
}

function serializeScheduledItem(item: ScheduledMessageRow): string {
	const header = {
		id: item.id,
		created_at: item.created_at,
		deliver_at: item.deliver_at,
		from_id: item.from_id,
		from_name: item.from_name,
		to_ref: item.to_ref,
		kind: item.kind,
		reply_to: item.reply_to,
		channel: item.channel,
		labels: item.labels,
		meta: item.meta,
		status: item.status,
		delivered_message_id: item.delivered_message_id,
		error: item.error,
	};
	return [
		`## #${item.id} [${item.status}] @ ${item.deliver_at} | ${item.from_name} -> ${item.to_ref}`,
		`<!-- bus:${JSON.stringify(header)} -->`,
		"",
		escapeBody(item.text),
		"",
		MSG_END,
		"",
	].join("\n");
}

function serializeScheduledList(items: ScheduledMessageRow[]): string {
	return "# peer-bus scheduled\n\n" + items.map(serializeScheduledItem).join("\n");
}

function parseScheduledList(content: string): ScheduledMessageRow[] {
	const items: ScheduledMessageRow[] = [];
	const lines = content.split("\n");
	let i = 0;
	while (i < lines.length) {
		const match = MSG_META_RE.exec(lines[i]!.trim());
		if (!match) {
			i++;
			continue;
		}
		let header: Omit<ScheduledMessageRow, "text"> | null = null;
		try {
			header = JSON.parse(match[1]!) as Omit<ScheduledMessageRow, "text">;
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
			items.push({
				id: Number(header.id),
				created_at: header.created_at,
				deliver_at: header.deliver_at,
				from_id: header.from_id,
				from_name: header.from_name,
				to_ref: header.to_ref,
				kind: header.kind as Kind,
				text: unescapeBody(bodyLines),
				reply_to: header.reply_to === null || header.reply_to === undefined ? null : Number(header.reply_to),
				channel: header.channel ?? null,
				labels: header.labels && typeof header.labels === "object" ? header.labels : {},
				meta: header.meta && typeof header.meta === "object" ? header.meta : {},
				status: (header.status ?? "pending") as ScheduledStatus,
				delivered_message_id:
					header.delivered_message_id === null || header.delivered_message_id === undefined
						? null
						: Number(header.delivered_message_id),
				error: header.error ?? null,
			});
		}
	}
	return items;
}

function serializeReactions(reactions: ReactionRow[]): string {
	const lines = ["# peer-bus reactions", ""];
	for (const r of reactions) {
		lines.push(`- #${r.message_id} ${r.reaction} by ${r.session_name} (${r.ts})`);
		lines.push(`<!-- bus:${JSON.stringify(r)} -->`);
	}
	return lines.join("\n") + "\n";
}

function parseReactions(content: string): ReactionRow[] {
	const out: ReactionRow[] = [];
	for (const line of content.split("\n")) {
		const match = MSG_META_RE.exec(line.trim());
		if (!match) continue;
		try {
			const parsed = JSON.parse(match[1]!) as Partial<ReactionRow>;
			if (
				typeof parsed.message_id === "number" &&
				typeof parsed.session_id === "string" &&
				typeof parsed.reaction === "string"
			) {
				out.push({
					message_id: Number(parsed.message_id),
					session_id: parsed.session_id,
					session_name: parsed.session_name ?? parsed.session_id,
					reaction: parsed.reaction,
					ts: parsed.ts ?? canonicalIso(),
				});
			}
		} catch {
			// skip malformed line
		}
	}
	return out;
}

export class MarkdownBusStore implements BusStore {
	readonly kind = "md" as const;
	readonly messagesFile: string;
	readonly sessionsFile: string;
	readonly cursorsFile: string;
	readonly tasksFile: string;
	readonly scheduledFile: string;
	readonly reactionsFile: string;
	readonly attachmentsDir: string;
	readonly eventsFile: string;
	readonly eventsSeqFile: string;

	constructor(targetPath: string) {
		if (targetPath.toLowerCase().endsWith(".md")) {
			const dir = dirname(targetPath);
			const stem = basename(targetPath, ".md");
			this.messagesFile = targetPath;
			this.sessionsFile = join(dir, `${stem}.sessions.md`);
			this.cursorsFile = join(dir, `${stem}.cursors.md`);
			this.tasksFile = join(dir, `${stem}.tasks.md`);
			this.scheduledFile = join(dir, `${stem}.scheduled.md`);
			this.reactionsFile = join(dir, `${stem}.reactions.md`);
			this.attachmentsDir = join(dir, `${stem}.attachments`);
			this.eventsFile = join(dir, `${stem}.events.jsonl`);
			this.eventsSeqFile = join(dir, `${stem}.events.seq`);
		} else {
			this.messagesFile = join(targetPath, "messages.md");
			this.sessionsFile = join(targetPath, "sessions.md");
			this.cursorsFile = join(targetPath, "cursors.md");
			this.tasksFile = join(targetPath, "tasks.md");
			this.scheduledFile = join(targetPath, "scheduled.md");
			this.reactionsFile = join(targetPath, "reactions.md");
			this.attachmentsDir = join(targetPath, "attachments");
			this.eventsFile = join(targetPath, "events.jsonl");
			this.eventsSeqFile = join(targetPath, "events.seq");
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
		if (!existsSync(this.tasksFile)) {
			await withFileLock(this.tasksFile, () => {
				if (!existsSync(this.tasksFile)) atomicWrite(this.tasksFile, serializeTasks([]));
			});
		}
		if (!existsSync(this.scheduledFile)) {
			await withFileLock(this.scheduledFile, () => {
				if (!existsSync(this.scheduledFile)) atomicWrite(this.scheduledFile, serializeScheduledList([]));
			});
		}
		if (!existsSync(this.reactionsFile)) {
			await withFileLock(this.reactionsFile, () => {
				if (!existsSync(this.reactionsFile)) atomicWrite(this.reactionsFile, serializeReactions([]));
			});
		}
		if (!existsSync(this.eventsFile)) {
			await withFileLock(this.eventsFile, () => {
				if (!existsSync(this.eventsFile)) atomicWrite(this.eventsFile, "");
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

	private readTasks(): TaskRow[] {
		if (!existsSync(this.tasksFile)) return [];
		return parseTasks(readFileSync(this.tasksFile, "utf8"));
	}

	private writeTasks(tasks: TaskRow[]): void {
		atomicWrite(this.tasksFile, serializeTasks(tasks));
	}

	private readScheduled(): ScheduledMessageRow[] {
		if (!existsSync(this.scheduledFile)) return [];
		return parseScheduledList(readFileSync(this.scheduledFile, "utf8"));
	}

	private writeScheduled(items: ScheduledMessageRow[]): void {
		atomicWrite(this.scheduledFile, serializeScheduledList(items));
	}

	private readReactions(): ReactionRow[] {
		if (!existsSync(this.reactionsFile)) return [];
		return parseReactions(readFileSync(this.reactionsFile, "utf8"));
	}

	private writeReactions(reactions: ReactionRow[]): void {
		atomicWrite(this.reactionsFile, serializeReactions(reactions));
	}

	private readLastEventSeqFromLog(): number {
		if (!existsSync(this.eventsFile)) return 0;
		const content = readFileSync(this.eventsFile, "utf8").trimEnd();
		if (!content) return 0;
		const lastNl = content.lastIndexOf("\n");
		const lastLine = lastNl >= 0 ? content.slice(lastNl + 1) : content;
		try {
			const parsed = JSON.parse(lastLine) as { seq?: unknown };
			const n = Number(parsed?.seq);
			return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
		} catch {
			return 0;
		}
	}

	private readCurrentEventSeq(): number {
		if (existsSync(this.eventsSeqFile)) {
			const n = Number(readFileSync(this.eventsSeqFile, "utf8").trim());
			if (Number.isFinite(n) && n >= 0) return Math.floor(n);
		}
		return this.readLastEventSeqFromLog();
	}

	/**
	 * Leaf-locked append to `events.jsonl` with O(1) sequence counter in `events.seq`.
	 * MUST only be called after releasing entity file locks (messages/tasks/sessions/scheduled).
	 */
	private async appendEvent(ev: {
		ts?: string;
		type: EventType;
		entityId: string | number;
		channel?: string | null;
		actor?: { id: string; name: string } | null;
		visFromId?: string | null;
		visToId?: string | null;
		payload: Record<string, unknown>;
	}): Promise<BusEventRow> {
		return await withFileLock(this.eventsFile, () => {
			const seq = this.readCurrentEventSeq() + 1;
			const row: BusEventRow = {
				seq,
				ts: ev.ts ?? canonicalIso(),
				type: ev.type,
				entity_id: String(ev.entityId),
				channel: ev.channel ?? null,
				actor_id: ev.actor?.id ?? null,
				actor_name: ev.actor?.name ?? null,
				vis_from_id: ev.visFromId ?? null,
				vis_to_id: ev.visToId ?? null,
				payload: ev.payload,
			};
			mkdirSync(dirname(this.eventsFile), { recursive: true, mode: 0o700 });
			appendFileSync(this.eventsFile, `${JSON.stringify(row)}\n`, { encoding: "utf8", mode: 0o600 });
			atomicWrite(this.eventsSeqFile, `${seq}\n`);
			return row;
		});
	}

	private persistAttachmentBlobs(attachments: AttachmentMeta[]): AttachmentMeta[] {
		if (attachments.length === 0) return [];
		mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(this.attachmentsDir, 0o700);
		} catch {
			// best effort
		}
		const stored: AttachmentMeta[] = [];
		for (const att of attachments) {
			if (typeof att.data_base64 === "string") {
				const buf = Buffer.from(att.data_base64, "base64");
				const sha256 = createHash("sha256").update(buf).digest("hex");
				const blobPath = join(this.attachmentsDir, sha256);
				if (!existsSync(blobPath)) {
					const tmp = `${blobPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
					writeFileSync(tmp, buf, { mode: 0o600 });
					try {
						chmodSync(tmp, 0o600);
					} catch {
						// best effort
					}
					renameSync(tmp, blobPath);
				}
				stored.push({
					name: att.name,
					mime: att.mime,
					size: buf.length,
					sha256,
					inline: true,
					blob_ref: sha256,
				});
			} else if (typeof att.blob_ref === "string" && SHA256_HEX_RE.test(att.blob_ref)) {
				stored.push({
					name: att.name,
					mime: att.mime,
					size: att.size,
					sha256: att.sha256,
					inline: true,
					blob_ref: att.blob_ref,
				});
			} else {
				throw new BusError("validation_error", `attachment '${att.name}' missing valid payload`);
			}
		}
		return stored;
	}

	async heartbeat(me: Identity, options: HeartbeatOptions = {}): Promise<void> {
		let transition: { prev: string | null; next: string; now: string } | null = null;
		await withFileLock(this.sessionsFile, () => {
			const now = new Date().toISOString();
			const sessions = this.readSessions();
			const idx = sessions.findIndex((s) => s.id === me.id);
			if (idx >= 0) {
				const prev = sessions[idx]!;
				const nextStatus = options.status ?? prev.status;
				if (prev.status !== nextStatus) {
					transition = { prev: prev.status, next: nextStatus, now };
				}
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
					status: nextStatus,
					version: options.version ?? prev.version,
					started_at: prev.started_at,
					last_seen: now,
					channels: prev.channels ?? null,
					meta: options.meta && Object.keys(options.meta).length > 0 ? { ...(prev.meta ?? {}), ...options.meta } : (prev.meta ?? {}),
				};
			} else {
				const nextStatus = options.status ?? "idle";
				transition = { prev: null, next: nextStatus, now };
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
					status: nextStatus,
					version: options.version ?? null,
					started_at: now,
					last_seen: now,
					channels: null,
					meta: options.meta ? { ...options.meta } : {},
				});
			}
			this.writeSessions(sessions);
		});
		if (transition) {
			const t = transition as { prev: string | null; next: string; now: string };
			await this.appendEvent({
				ts: t.now,
				type: "session.status_changed",
				entityId: me.id,
				actor: { id: me.id, name: me.name },
				payload: { previous_status: t.prev, status: t.next, agent: me.agent ?? null },
			});
		}
	}

	async setStatus(id: string, status: string): Promise<void> {
		let transition: { prev: string; now: string; name: string } | null = null;
		await withFileLock(this.sessionsFile, () => {
			const sessions = this.readSessions();
			const target = sessions.find((s) => s.id === id);
			if (!target) return;
			const now = canonicalIso();
			if (target.status !== status) {
				transition = { prev: target.status, now, name: target.name };
			}
			target.status = status;
			target.last_seen = now;
			this.writeSessions(sessions);
		});
		if (transition) {
			const t = transition as { prev: string; now: string; name: string };
			await this.appendEvent({
				ts: t.now,
				type: "session.status_changed",
				entityId: id,
				actor: { id, name: t.name },
				payload: { previous_status: t.prev, status },
			});
		}
	}

	async setSessionChannels(sessionId: string, channels: string[] | null): Promise<void> {
		const norm = normalizeChannelList(channels);
		await withFileLock(this.sessionsFile, () => {
			const sessions = this.readSessions();
			const target = sessions.find((s) => s.id === sessionId);
			if (!target) return;
			target.channels = norm;
			target.last_seen = canonicalIso();
			this.writeSessions(sessions);
		});
	}

	async setSessionProfile(sessionId: string, patch: SessionProfilePatch): Promise<SessionRow | null> {
		const seatToClaim = patch.seat !== undefined ? normalizeSeat(patch.seat) : undefined;
		return await withFileLock(this.sessionsFile, () => {
			const sessions = this.readSessions();
			const target = sessions.find((s) => s.id === sessionId);
			if (!target) return null;
			const nextMeta = applySessionProfilePatch(target.meta ?? {}, patch);
			if (seatToClaim) {
				for (const other of sessions) {
					if (other.id === sessionId) continue;
					const otherMeta = other.meta ?? {};
					if (typeof otherMeta.seat === "string" && otherMeta.seat.toLowerCase() === seatToClaim) {
						if ((!target.channels || target.channels.length === 0) && other.channels && other.channels.length > 0) {
							target.channels = [...other.channels];
						}
						delete otherMeta.seat;
						other.meta = otherMeta;
					}
				}
			}
			target.meta = nextMeta;
			target.last_seen = canonicalIso();
			this.writeSessions(sessions);
			return toSessionRow(target);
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
		const roleRef = /^role:(.+)$/i.exec(ref);
		const seatRef = /^seat:(.+)$/i.exec(ref);
		const sessions = this.readSessions();
		if (roleRef || seatRef) {
			const liveRows = sessions.map((row) => toSessionRow(row, now)).filter(alive);
			if (roleRef) {
				return sortSessionsForAnycast(
					liveRows.filter((row) => sessionMatchesRole(row, roleRef[1]!)),
					roleRef[1]!,
				);
			}
			return liveRows.filter((row) => sessionMatchesSeat(row, seatRef![1]!));
		}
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
			recipients = this.readSessions()
				.filter((s) => s.id !== me.id)
				.map((s) => toSessionRow(s, now))
				.filter((s) => alive(s) && channelMatchesSubscription(channel, s.channels))
				.map((s) => ({ id: s.id, name: s.name, host: s.host }));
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
		const rawAtts = options.attachments && options.attachments.length > 0 ? options.attachments : meta.attachments;
		const validatedAtts = rawAtts !== undefined ? validateAttachmentMetaList(rawAtts) : undefined;
		if (validatedAtts !== undefined && validatedAtts.length === 0) {
			delete meta.attachments;
		}

		const created = await withFileLock(this.messagesFile, () => {
			if (validatedAtts && validatedAtts.length > 0) {
				meta.attachments = this.persistAttachmentBlobs(validatedAtts);
			}
			const messages = this.readMessages();
			const nextId = messages.reduce((max, m) => Math.max(max, m.id), 0) + 1;
			const row: MessageRow = {
				id: nextId,
				ts: canonicalIso(),
				from_id: me.id,
				from_name: me.name,
				to_id: target,
				kind,
				text: body,
				reply_to: replyTo,
				channel,
				thread_id: threadId,
				labels,
				meta,
			};
			messages.push(row);
			this.writeMessages(messages);
			return row;
		});

		await this.appendEvent({
			ts: created.ts,
			type: "message.created",
			entityId: created.id,
			channel: created.channel ?? null,
			actor: me,
			visFromId: created.from_id,
			visToId: created.to_id,
			payload: {
				id: created.id,
				kind: created.kind,
				to_id: created.to_id,
				reply_to: created.reply_to,
				thread_id: created.thread_id ?? created.id,
				labels: created.labels ?? {},
				text: created.text,
				meta: sanitizeMetaForEvent(created.meta),
			},
		});

		return { id: created.id, broadcast: target === null, recipients };
	}

	async updateMessageLabels(
		messageId: number,
		me: { id: string; name: string },
		options: UpdateMessageLabelsOptions,
	): Promise<MessageRow> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("not_found", `message #${messageId} not found`);
		}
		const { updated, prevLabels } = await withFileLock(this.messagesFile, () => {
			const messages = this.readMessages();
			const row = messages.find((m) => m.id === messageId);
			if (!row) throw new BusError("not_found", `message #${messageId} not found`);
			if (row.to_id !== null && row.from_id !== me.id && row.to_id !== me.id) {
				throw new BusError("not_found", `message #${messageId} not found`);
			}
			const previous = { ...(row.labels ?? {}) };
			const nextLabels = applyLabelMutation(previous, options, {
				authorId: row.from_id,
				actorId: me.id,
				actorTrust: options.actorTrust,
				force: options.force,
			});
			row.labels = nextLabels;
			this.writeMessages(messages);
			return { updated: { ...row, labels: nextLabels }, prevLabels: previous };
		});
		await this.appendEvent({
			type: "message.labels_updated",
			entityId: updated.id,
			channel: updated.channel ?? null,
			actor: me,
			visFromId: updated.from_id,
			visToId: updated.to_id,
			payload: { id: updated.id, labels: updated.labels ?? {}, previous_labels: prevLabels },
		});
		return updated;
	}

	async listEvents(options: ListEventsOptions = {}): Promise<BusEventRow[]> {
		if (!existsSync(this.eventsFile)) return [];
		const sinceSeq = Math.max(0, Math.floor(options.sinceSeq ?? 0));
		const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
		const normChannel = normalizeChannel(options.channel);
		const content = readFileSync(this.eventsFile, "utf8");
		const out: BusEventRow[] = [];
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: BusEventRow;
			try {
				parsed = JSON.parse(trimmed) as BusEventRow;
			} catch {
				continue;
			}
			if (!parsed || typeof parsed.seq !== "number" || parsed.seq <= sinceSeq) continue;
			if (!eventVisibleTo(parsed, options.visibleToId)) continue;
			if (!eventMatchesTypes(parsed.type, options.types)) continue;
			if (normChannel && !channelMatchesPrefix(parsed.channel ?? null, normChannel)) continue;
			out.push({
				seq: Number(parsed.seq),
				ts: parsed.ts,
				type: parsed.type,
				entity_id: String(parsed.entity_id),
				channel: parsed.channel ?? null,
				actor_id: parsed.actor_id ?? null,
				actor_name: parsed.actor_name ?? null,
				vis_from_id: parsed.vis_from_id ?? null,
				vis_to_id: parsed.vis_to_id ?? null,
				payload: parsed.payload && typeof parsed.payload === "object" ? parsed.payload : {},
			});
			if (out.length >= limit) break;
		}
		return out;
	}

	async latestEventSeq(): Promise<number> {
		return this.readCurrentEventSeq();
	}

	async poll(
		reader: string,
		sessionId: string,
		limit = 25,
		options: PollOptions = {},
	): Promise<MessageRow[]> {
		// Strict lock hierarchy: materializeDue() runs BEFORE acquiring cursorsFile lock.
		if (options.materialize !== false) {
			await this.materializeDue(options.nowMs);
		}
		const subs = options.all ? null : (this.readSessions().find((s) => s.id === sessionId)?.channels ?? null);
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
				const now = canonicalIso();
				if (cursor) {
					cursor.last_id = newest;
					cursor.updated_at = now;
				} else {
					cursors.push({ reader, session_id: sessionId, last_id: newest, updated_at: now });
				}
				this.writeCursors(cursors);
			}
			if (options.all) return rows;
			return rows.filter(
				(row) =>
					row.from_id !== sessionId &&
					(row.to_id === sessionId || (row.to_id === null && channelMatchesSubscription(row.channel, subs))),
			);
		});
	}

	async initCursor(reader: string, sessionId: string): Promise<void> {
		await withFileLock(this.cursorsFile, () => {
			const cursors = this.readCursors();
			if (cursors.some((c) => c.reader === reader && c.session_id === sessionId)) return;
			const maxId = this.readMessages().reduce((max, m) => Math.max(max, m.id), 0);
			cursors.push({ reader, session_id: sessionId, last_id: maxId, updated_at: canonicalIso() });
			this.writeCursors(cursors);
		});
	}

	async recent(sessionId: string, limit = 20, filter?: MessageFilter): Promise<MessageRow[]> {
		await this.materializeDue();
		return this.readMessages()
			.filter((m) => (m.from_id === sessionId || m.to_id === sessionId || m.to_id === null) && messageMatchesFilter(m, filter))
			.sort((a, b) => b.id - a.id)
			.slice(0, limit);
	}

	async listMessages(limit = 100, filter?: MessageFilter): Promise<MessageRow[]> {
		return this.readMessages()
			.filter((m) => messageMatchesFilter(m, filter))
			.sort((a, b) => b.id - a.id)
			.slice(0, limit);
	}

	async getMessage(id: number): Promise<MessageRow | null> {
		return this.readMessages().find((m) => m.id === id) ?? null;
	}

	async getAttachmentData(messageId: number, index: number): Promise<AttachmentData | null> {
		if (!Number.isInteger(messageId) || messageId <= 0 || !Number.isInteger(index) || index < 0) return null;
		const msg = await this.getMessage(messageId);
		if (!msg) return null;
		const list = extractAttachmentsFromMeta(msg.meta);
		const att = list[index];
		if (!att) return null;
		if (typeof att.blob_ref === "string") {
			if (!SHA256_HEX_RE.test(att.blob_ref)) {
				throw new BusError("validation_error", `invalid attachment blob_ref '${att.blob_ref}'`);
			}
			const blobPath = join(this.attachmentsDir, att.blob_ref);
			if (!existsSync(blobPath)) return null;
			const data = readFileSync(blobPath);
			const actualHash = createHash("sha256").update(data).digest("hex");
			if (actualHash !== att.sha256 || actualHash !== att.blob_ref) {
				throw new BusError("validation_error", `attachment #${index} on message #${messageId} failed sha256 verification`);
			}
			return { meta: att, data };
		}
		if (typeof att.data_base64 === "string") {
			const data = Buffer.from(att.data_base64, "base64");
			const actualHash = createHash("sha256").update(data).digest("hex");
			if (actualHash !== att.sha256) {
				throw new BusError("validation_error", `attachment #${index} on message #${messageId} failed sha256 verification`);
			}
			return { meta: att, data };
		}
		throw new BusError("validation_error", `attachment #${index} on message #${messageId} has no valid payload`);
	}

	async getThread(messageId: number): Promise<MessageRow[]> {
		if (!Number.isInteger(messageId) || messageId <= 0) return [];
		const all = this.readMessages();
		const target = all.find((m) => m.id === messageId);
		const rootId = target ? (target.thread_id ?? target.id) : messageId;
		return all
			.filter((m) => m.id === rootId || m.thread_id === rootId)
			.sort((a, b) => a.id - b.id);
	}

	async listChannels(): Promise<ChannelSummary[]> {
		const map = new Map<string, ChannelSummary>();
		for (const m of this.readMessages()) {
			if (!m.channel) continue;
			const prev = map.get(m.channel);
			if (!prev) {
				map.set(m.channel, { channel: m.channel, count: 1, last_ts: m.ts, last_id: m.id });
			} else {
				prev.count += 1;
				if (m.id > prev.last_id) {
					prev.last_id = m.id;
					prev.last_ts = m.ts;
				}
			}
		}
		return [...map.values()].sort((a, b) => b.last_id - a.last_id);
	}

	async addReaction(messageId: number, me: { id: string; name: string }, reaction: string): Promise<ReactionRow> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		const exists = this.readMessages().some((m) => m.id === messageId);
		if (!exists) {
			throw new BusError("validation_error", `message #${messageId} does not exist`);
		}
		const nowIso = canonicalIso();
		return await withFileLock(this.reactionsFile, () => {
			const rows = this.readReactions();
			const idx = rows.findIndex(
				(r) => r.message_id === messageId && r.session_id === me.id && r.reaction === clean,
			);
			const next: ReactionRow = {
				message_id: messageId,
				session_id: me.id,
				session_name: me.name,
				reaction: clean,
				ts: nowIso,
			};
			if (idx >= 0) rows[idx] = next;
			else rows.push(next);
			this.writeReactions(rows);
			return { ...next };
		});
	}

	async removeReaction(messageId: number, sessionId: string, reaction: string): Promise<boolean> {
		if (!Number.isInteger(messageId) || messageId <= 0) {
			throw new BusError("validation_error", `invalid message_id '${messageId}'`);
		}
		const clean = normalizeReaction(reaction);
		return await withFileLock(this.reactionsFile, () => {
			const rows = this.readReactions();
			const kept = rows.filter(
				(r) => !(r.message_id === messageId && r.session_id === sessionId && r.reaction === clean),
			);
			if (kept.length === rows.length) return false;
			this.writeReactions(kept);
			return true;
		});
	}

	async listReactions(messageIds: number[]): Promise<Record<number, ReactionRow[]>> {
		const idSet = new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0));
		const out: Record<number, ReactionRow[]> = {};
		if (idSet.size === 0) return out;
		const rows = this.readReactions()
			.filter((r) => idSet.has(r.message_id))
			.sort((a, b) => a.message_id - b.message_id || a.ts.localeCompare(b.ts) || a.session_id.localeCompare(b.session_id));
		for (const r of rows) {
			const bucket = out[r.message_id] ?? [];
			bucket.push(r);
			out[r.message_id] = bucket;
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

		const created = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const existingIds = new Set(tasks.map((t) => t.id));
			for (const depId of needs) {
				if (!existingIds.has(depId)) {
					throw new BusError("invalid_dependency", `dependency task #${depId} does not exist`);
				}
			}
			const nextId = tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1;
			const row: TaskRow = {
				id: nextId,
				ts: now,
				updated_at: now,
				title,
				body,
				channel,
				labels,
				status: "open",
				created_by_id: me.id,
				created_by_name: me.name,
				claimed_by_id: null,
				claimed_by_name: null,
				lease_expires_at: null,
				epoch: 0,
				needs,
				result: null,
				meta,
			};
			tasks.push(row);
			this.writeTasks(tasks);
			return row;
		});
		await this.appendEvent({
			ts: now,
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
		let heldReasons: string[] | null = null;
		let heldPrompt: string | null = null;
		let nextRev = 1;
		const updated = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "waiting_human") {
				throw new BusError("invalid_state", `task #${id} cannot be edited while ${task.status}`);
			}
			const nextTitle =
				options.title !== undefined && options.title !== null ? validateTaskTitle(options.title) : task.title;
			const nextBody = options.body !== undefined && options.body !== null ? options.body.trim() : task.body;

			if (hasNeeds) {
				validateNeedsCycle(id, parsedNeeds!, tasks);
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
					heldReasons = evaluation.reasons;
					heldPrompt = `Brief edit by ${me.name} auto-blocked (${evaluation.reasons.join("; ")}) — approve to apply or reject to keep original brief`;
					const approval: TaskApprovalMeta = {
						prompt: heldPrompt,
						requested_at: nowIso,
						requested_by_id: me.id,
						requested_by_name: me.name,
						required_policy: "human_only",
					};
					task.status = "waiting_human";
					task.lease_expires_at = null;
					task.epoch += 1;
					task.meta = { ...task.meta, pending_brief_edit: pending, approval };
					task.updated_at = nowIso;
					this.writeTasks(tasks);
					return { ...task };
				}
			}

			const nextNeeds = hasNeeds ? parsedNeeds! : task.needs;
			const nextMeta: Record<string, unknown> = { ...task.meta };
			const prevBrief = extractTaskBrief(task.meta);
			nextRev = prevBrief?.rev ?? 1;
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
			task.title = nextTitle;
			task.body = nextBody;
			task.needs = nextNeeds;
			task.meta = nextMeta;
			task.updated_at = nowIso;
			this.writeTasks(tasks);
			return { ...task };
		});
		if (heldReasons) {
			await this.appendEvent({
				ts: nowIso,
				type: "task.held",
				entityId: updated.id,
				channel: updated.channel,
				actor: me,
				payload: {
					id: updated.id,
					title: updated.title,
					status: "waiting_human",
					epoch: updated.epoch,
					prompt: heldPrompt,
					reasons: heldReasons,
				},
			});
		} else {
			const prov = extractTaskProvenance(updated.meta);
			await this.appendEvent({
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
					...(prov
						? {
								for: prov.for,
								assigned_by: prov.assigned_by,
								released_by: prov.released_by,
								needs_by: prov.needs_by,
							}
						: {}),
				},
			});
		}
		return updated;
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
		let released = false;
		const updated = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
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
				released = true;
				task.status = "open";
				task.claimed_by_id = null;
				task.claimed_by_name = null;
				task.lease_expires_at = null;
				task.epoch += 1;
				task.meta = { ...task.meta, provenance: buildReleasedTaskProvenance(task, actor) };
				task.updated_at = nowIso;
				this.writeTasks(tasks);
				return { ...task };
			}
			const nextProv = buildUpdatedTaskProvenance(task, actor, {
				hasFor: true,
				nextFor,
				hasNeeds: false,
				nextNeeds: task.needs,
			});
			if (nextProv) task.meta = { ...task.meta, provenance: nextProv };
			task.updated_at = nowIso;
			this.writeTasks(tasks);
			return { ...task };
		});
		const prov = extractTaskProvenance(updated.meta);
		await this.appendEvent({
			ts: nowIso,
			type: released ? "task.released" : "task.updated",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: {
				id: updated.id,
				title: updated.title,
				status: updated.status,
				epoch: updated.epoch,
				for: prov?.for ?? nextFor,
				assigned_by: prov?.assigned_by ?? null,
				released_by: prov?.released_by ?? null,
			},
		});
		return updated;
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

		const created = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const conflicts = findReservationConflicts(tasks, reservation, me.id, nowMs);
			if (conflicts.length > 0) {
				throw new BusError("conflict", formatReservationConflictError(conflicts));
			}
			const nextId = tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1;
			const row: TaskRow = {
				id: nextId,
				ts: nowIso,
				updated_at: nowIso,
				title,
				body,
				channel,
				labels,
				status: "claimed",
				created_by_id: me.id,
				created_by_name: me.name,
				claimed_by_id: me.id,
				claimed_by_name: me.name,
				lease_expires_at: expiresIso,
				epoch: 1,
				needs: [],
				result: null,
				meta: { reservation },
			};
			tasks.push(row);
			this.writeTasks(tasks);
			return row;
		});
		await this.appendEvent({
			ts: nowIso,
			type: "task.claimed",
			entityId: created.id,
			channel: created.channel,
			actor: me,
			payload: { id: created.id, title: created.title, status: created.status, epoch: created.epoch, reservation },
		});
		return created;
	}

	async getTask(id: number): Promise<TaskRow | null> {
		if (!Number.isInteger(id) || id <= 0) return null;
		return this.readTasks().find((t) => t.id === id) ?? null;
	}

	async listTasks(options: ListTasksOptions = {}): Promise<TaskRow[]> {
		const nowMs = options.nowMs ?? Date.now();
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		const all = this.readTasks().sort((a, b) => a.id - b.id);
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

		const claimed = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks().sort((a, b) => a.id - b.id);
			const byId = new Map(tasks.map((t) => [t.id, t]));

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
				candidate = tasks.find(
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
				const conflicts = findReservationConflicts(tasks, effectiveReservation, me.id, nowMs, candidate.id);
				if (conflicts.length > 0) {
					throw new BusError("conflict", formatReservationConflictError(conflicts));
				}
			}

			candidate.status = "claimed";
			candidate.claimed_by_id = me.id;
			candidate.claimed_by_name = me.name;
			candidate.lease_expires_at = expiresIso;
			candidate.epoch += 1;
			candidate.updated_at = nowIso;
			if (explicitReservation) {
				candidate.meta = { ...candidate.meta, reservation: explicitReservation };
			}
			this.writeTasks(tasks);
			return { ...candidate };
		});
		if (claimed) {
			await this.appendEvent({
				ts: nowIso,
				type: "task.claimed",
				entityId: claimed.id,
				channel: claimed.channel,
				actor: me,
				payload: { id: claimed.id, title: claimed.title, status: claimed.status, epoch: claimed.epoch },
			});
		}
		return claimed;
	}

	private async updateClaimedTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		nowMs: number,
		updater: (task: TaskRow, nowIso: string) => void,
	): Promise<TaskRow> {
		const nowIso = canonicalIso(nowMs);
		return await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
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
			this.writeTasks(tasks);
			return { ...task };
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
		return await this.updateClaimedTask(id, epoch, me, nowMs, (task, nowIso) => {
			task.lease_expires_at = expiresIso;
			task.updated_at = nowIso;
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
		const updated = await this.updateClaimedTask(id, epoch, me, nowMs, (task, nowIso) => {
			task.status = "completed";
			task.lease_expires_at = null;
			task.result = cleanResult;
			task.updated_at = nowIso;
			if (metaPatch && Object.keys(metaPatch).length > 0) {
				task.meta = { ...task.meta, ...metaPatch };
			}
		});
		await this.appendEvent({
			ts: updated.updated_at,
			type: "task.completed",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: { id: updated.id, title: updated.title, status: "completed", epoch: updated.epoch, result: cleanResult },
		});
		return updated;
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
		const updated = await this.updateClaimedTask(id, epoch, me, nowMs, (task, nowIso) => {
			task.status = "failed";
			task.lease_expires_at = null;
			task.result = cleanResult;
			task.updated_at = nowIso;
			if (metaPatch && Object.keys(metaPatch).length > 0) {
				task.meta = { ...task.meta, ...metaPatch };
			}
		});
		await this.appendEvent({
			ts: updated.updated_at,
			type: "task.failed",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: { id: updated.id, title: updated.title, status: "failed", epoch: updated.epoch, result: cleanResult },
		});
		return updated;
	}

	async releaseTask(
		id: number,
		epoch: number,
		me: { id: string; name: string; host?: string | null; agent?: string | null },
		nowMs = Date.now(),
	): Promise<TaskRow> {
		let actorSnap: ProvenanceActor | null = null;
		const updated = await this.updateClaimedTask(id, epoch, me, nowMs, (task, nowIso) => {
			actorSnap = {
				id: me.id,
				name: me.name,
				trust: inferTrustZone(me, localHost()),
				at: nowIso,
			};
			task.status = "open";
			task.claimed_by_id = null;
			task.claimed_by_name = null;
			task.lease_expires_at = null;
			task.meta = { ...task.meta, provenance: buildReleasedTaskProvenance(task, actorSnap) };
			task.updated_at = nowIso;
		});
		await this.appendEvent({
			ts: updated.updated_at,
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
				assigned_by: actorSnap,
				released_by: actorSnap,
			},
		});
		return updated;
	}

	async holdTask(
		id: number,
		epoch: number,
		me: { id: string; name: string },
		reason: string,
		nowMs = Date.now(),
	): Promise<TaskRow> {
		const prompt = validateApprovalReason(reason);
		const updated = await this.updateClaimedTask(id, epoch, me, nowMs, (task, nowIso) => {
			const approval: TaskApprovalMeta = {
				prompt,
				requested_at: nowIso,
				requested_by_id: me.id,
				requested_by_name: me.name,
			};
			task.status = "waiting_human";
			task.lease_expires_at = null;
			task.epoch += 1;
			task.meta = { ...task.meta, approval };
			task.updated_at = nowIso;
		});
		await this.appendEvent({
			ts: updated.updated_at,
			type: "task.held",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: { id: updated.id, title: updated.title, status: "waiting_human", epoch: updated.epoch, prompt },
		});
		return updated;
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
		const updated = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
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
			enforceTaskApprovalGuards({
				task,
				prevApproval: prev,
				actor: me,
				ownerId,
				allTasks: tasks,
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
			if (pendingEdit) {
				const prevBrief = extractTaskBrief(task.meta);
				task.title = pendingEdit.title;
				task.body = pendingEdit.body;
				nextMeta.brief = {
					sha256: pendingEdit.sha256,
					rev: (prevBrief?.rev ?? 1) + 1,
					original_author_id: prevBrief?.original_author_id || task.created_by_id,
				} satisfies TaskBriefMeta;
				delete nextMeta.pending_brief_edit;
				if (pendingEdit.prev_status === "open" && !task.claimed_by_id) {
					task.status = "open";
					task.claimed_by_id = null;
					task.claimed_by_name = null;
					task.lease_expires_at = null;
				} else {
					task.status = "claimed";
					task.claimed_by_id = ownerId;
					task.claimed_by_name = ownerName;
					task.lease_expires_at = expiresIso;
				}
			} else {
				task.status = "claimed";
				task.claimed_by_id = ownerId;
				task.claimed_by_name = ownerName;
				task.lease_expires_at = expiresIso;
			}
			task.epoch += 1;
			task.meta = nextMeta;
			task.updated_at = nowIso;
			this.writeTasks(tasks);
			return { ...task };
		});
		await this.appendEvent({
			ts: nowIso,
			type: "task.approved",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: { id: updated.id, title: updated.title, status: updated.status, epoch: updated.epoch, note },
		});
		return updated;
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
		const updated = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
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
				allTasks: tasks,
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
			task.epoch += 1;
			task.meta = nextMeta;
			task.updated_at = nowIso;
			const restoreOpen = reopen || Boolean(pendingEdit && pendingEdit.prev_status === "open" && !task.claimed_by_id);
			if (restoreOpen) {
				const actor: ProvenanceActor = {
					id: me.id,
					name: me.name,
					trust: inferTrustZone(me, localHost()),
					at: nowIso,
				};
				nextMeta.provenance = buildReleasedTaskProvenance(task, actor);
				task.meta = nextMeta;
				task.status = "open";
				task.claimed_by_id = null;
				task.claimed_by_name = null;
				task.lease_expires_at = null;
			} else {
				task.status = "failed";
				task.lease_expires_at = null;
				task.result = validateTaskResult(note ?? "rejected by human");
			}
			this.writeTasks(tasks);
			return { ...task };
		});
		await this.appendEvent({
			ts: nowIso,
			type: "task.rejected",
			entityId: updated.id,
			channel: updated.channel,
			actor: me,
			payload: { id: updated.id, title: updated.title, status: updated.status, epoch: updated.epoch, note, reopen },
		});
		return updated;
	}

	async cancelTask(id: number, me: { id: string; name: string }): Promise<TaskRow> {
		const nowIso = canonicalIso();
		const { updated, changed } = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const task = tasks.find((t) => t.id === id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			if (task.status === "completed" || task.status === "failed") {
				throw new BusError("validation_error", `cannot cancel task #${id}: already ${task.status}`);
			}
			if (task.status === "cancelled") return { updated: { ...task }, changed: false };
			task.status = "cancelled";
			task.claimed_by_id = null;
			task.claimed_by_name = null;
			task.lease_expires_at = null;
			task.updated_at = nowIso;
			this.writeTasks(tasks);
			return { updated: { ...task }, changed: true };
		});
		if (changed) {
			await this.appendEvent({
				ts: nowIso,
				type: "task.cancelled",
				entityId: updated.id,
				channel: updated.channel,
				actor: me,
				payload: { id: updated.id, title: updated.title, status: "cancelled", epoch: updated.epoch },
			});
		}
		return updated;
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
		const validatedSchedAtts =
			schedMeta.attachments !== undefined ? validateAttachmentMetaList(schedMeta.attachments) : undefined;
		if (validatedSchedAtts !== undefined && validatedSchedAtts.length === 0) {
			delete schedMeta.attachments;
		}

		return await withFileLock(this.scheduledFile, () => {
			if (validatedSchedAtts && validatedSchedAtts.length > 0) {
				schedMeta.attachments = this.persistAttachmentBlobs(validatedSchedAtts);
			}
			const items = this.readScheduled();
			const nextId = items.reduce((max, s) => Math.max(max, s.id), 0) + 1;
			const row: ScheduledMessageRow = {
				id: nextId,
				created_at: createdAt,
				deliver_at: deliverAt,
				from_id: me.id,
				from_name: me.name,
				to_ref: canonicalToRef,
				kind,
				text: body,
				reply_to: replyTo,
				channel,
				labels,
				meta: schedMeta,
				status: "pending",
				delivered_message_id: null,
				error: null,
			};
			items.push(row);
			this.writeScheduled(items);
			return { ...row };
		});
	}

	async listScheduled(options: ListScheduledOptions = {}): Promise<ScheduledMessageRow[]> {
		const status = options.status ?? "pending";
		const limit = Math.max(1, Math.min(500, options.limit ?? 100));
		return this.readScheduled()
			.filter((r) => {
				if (status !== "all" && r.status !== status) return false;
				if (options.fromId && r.from_id !== options.fromId) return false;
				if (options.visibleToId && r.from_id !== options.visibleToId && r.to_ref !== options.visibleToId) {
					return false;
				}
				return true;
			})
			.sort((a, b) => a.deliver_at.localeCompare(b.deliver_at) || a.id - b.id)
			.slice(0, limit);
	}

	async cancelScheduled(
		id: number,
		me: { id: string; name: string },
		options: { force?: boolean } = {},
	): Promise<ScheduledMessageRow> {
		return await withFileLock(this.scheduledFile, () => {
			const items = this.readScheduled();
			const row = items.find((s) => s.id === id);
			if (!row) throw new BusError("validation_error", `scheduled message #${id} not found`);
			if (!options.force && row.from_id !== me.id) {
				throw new BusError("validation_error", `scheduled message #${id} not found`);
			}
			if (row.status === "cancelled") return { ...row };
			if (row.status !== "pending") {
				throw new BusError("validation_error", `cannot cancel scheduled message #${id}: already ${row.status}`);
			}
			row.status = "cancelled";
			this.writeScheduled(items);
			return { ...row };
		});
	}

	async materializeDue(nowMs = Date.now()): Promise<MessageRow[]> {
		const nowIso = canonicalIso(nowMs);
		// Fast read-only check before acquiring file lock when nothing is due
		const quick = this.readScheduled();
		if (!quick.some((item) => item.status === "pending" && item.deliver_at <= nowIso)) {
			return [];
		}

		// Strict global lock hierarchy: scheduledFile -> messagesFile (never nested with cursorsFile)
		const delivered = await withFileLock(this.scheduledFile, async () => {
			const items = this.readScheduled();
			const due = items
				.filter((item) => item.status === "pending" && item.deliver_at <= nowIso)
				.sort((a, b) => a.deliver_at.localeCompare(b.deliver_at) || a.id - b.id);
			if (due.length === 0) return [];

			const sessions = this.readSessions();
			const createdRows: MessageRow[] = [];

			await withFileLock(this.messagesFile, () => {
				const messages = this.readMessages();
				let nextMsgId = messages.reduce((max, m) => Math.max(max, m.id), 0);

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
						const hostName = /^host:(.+)$/i.exec(item.to_ref)![1]!.toLowerCase();
						const hostRows = sessions
							.filter((s) => s.host.toLowerCase() === hostName)
							.sort((a, b) => b.last_seen.localeCompare(a.last_seen))
							.map((s) => toSessionRow(s, nowMs))
							.filter(alive);
						if (hostRows.length === 0) {
							failureError = `no live session on host '${hostName}'`;
						} else {
							targetId = hostRows[0]!.id;
						}
					} else {
						targetId = item.to_ref;
					}

					if (failureError) {
						item.status = "failed";
						item.error = failureError;
						continue;
					}

					let threadId: number | null = null;
					if (item.reply_to !== null) {
						const parent = messages.find((m) => m.id === item.reply_to);
						threadId = parent ? (parent.thread_id ?? parent.id) : item.reply_to;
					}

					nextMsgId += 1;
					const row: MessageRow = {
						id: nextMsgId,
						ts: nowIso,
						from_id: item.from_id,
						from_name: item.from_name,
						to_id: targetId,
						kind: item.kind,
						text: item.text,
						reply_to: item.reply_to,
						channel,
						thread_id: threadId,
						labels: item.labels,
						meta: { ...item.meta, scheduled_id: item.id },
					};
					messages.push(row);
					item.status = "delivered";
					item.delivered_message_id = row.id;
					createdRows.push(row);
				}

				if (createdRows.length > 0) this.writeMessages(messages);
			});

			this.writeScheduled(items);
			return createdRows;
		});

		for (const row of delivered) {
			await this.appendEvent({
				ts: row.ts,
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
		}

		return delivered;
	}

	async pruneAll(days = 14): Promise<PruneReport> {
		const cutoffMs = Date.now() - days * 86400 * 1000;
		// Follow the strict lock hierarchy (scheduledFile -> messagesFile) so attachment blob GC
		// cannot race against concurrent send() or scheduleMessage() writes.
		const { removedMessages, removedScheduled, removedBlobs, keptMessageIds } = await withFileLock(
			this.scheduledFile,
			async () =>
				await withFileLock(this.messagesFile, () => {
					const messages = this.readMessages();
					// Protect pinned blackboard messages (`labels.pin` set) from routine age-based pruning
					const keptMsgs = messages.filter(
						(m) =>
							Date.parse(m.ts) >= cutoffMs ||
							Boolean(m.labels?.pin && m.labels.pin.trim() && m.labels.pin.trim().toLowerCase() !== "false"),
					);
					const rmMsgs = messages.length - keptMsgs.length;
					if (rmMsgs > 0) this.writeMessages(keptMsgs);

					const refs = new Set<string>();
					for (const m of keptMsgs) {
						for (const att of extractAttachmentsFromMeta(m.meta)) {
							if (att.blob_ref) refs.add(att.blob_ref);
							if (att.sha256) refs.add(att.sha256);
						}
					}

					const items = this.readScheduled();
					const keptSched = items.filter(
						(s) =>
							!(
								(s.status === "delivered" || s.status === "cancelled" || s.status === "failed") &&
								Date.parse(s.deliver_at) < cutoffMs
							),
					);
					const rmSched = items.length - keptSched.length;
					if (rmSched > 0) this.writeScheduled(keptSched);
					for (const s of keptSched) {
						for (const att of extractAttachmentsFromMeta(s.meta)) {
							if (att.blob_ref) refs.add(att.blob_ref);
							if (att.sha256) refs.add(att.sha256);
						}
					}

					let rmBlobs = 0;
					if (existsSync(this.attachmentsDir)) {
						for (const entry of readdirSync(this.attachmentsDir)) {
							if (!SHA256_HEX_RE.test(entry)) continue;
							if (!refs.has(entry)) {
								try {
									rmSync(join(this.attachmentsDir, entry), { force: true });
									rmBlobs++;
								} catch {
									// best effort
								}
							}
						}
					}

					return {
						removedMessages: rmMsgs,
						removedScheduled: rmSched,
						removedBlobs: rmBlobs,
						keptMessageIds: new Set(keptMsgs.map((m) => m.id)),
					};
				}),
		);
		const removedReactions = await withFileLock(this.reactionsFile, () => {
			const reactions = this.readReactions();
			const kept = reactions.filter((r) => keptMessageIds.has(r.message_id));
			const removed = reactions.length - kept.length;
			if (removed > 0) this.writeReactions(kept);
			return removed;
		});
		const removedTasks = await withFileLock(this.tasksFile, () => {
			const tasks = this.readTasks();
			const referenced = new Set<number>();
			for (const t of tasks) {
				for (const depId of t.needs) referenced.add(depId);
			}
			const kept = tasks.filter(
				(t) =>
					!(
						(t.status === "completed" || t.status === "failed" || t.status === "cancelled") &&
						Date.parse(t.updated_at) < cutoffMs &&
						!referenced.has(t.id)
					),
			);
			const removed = tasks.length - kept.length;
			if (removed > 0) this.writeTasks(kept);
			return removed;
		});
		const removedEvents = await withFileLock(this.eventsFile, () => {
			if (!existsSync(this.eventsFile)) return 0;
			const lines = readFileSync(this.eventsFile, "utf8")
				.split("\n")
				.filter((l) => l.trim().length > 0);
			const kept: string[] = [];
			let removed = 0;
			for (const line of lines) {
				try {
					const ev = JSON.parse(line) as { ts?: string };
					if (ev.ts && Date.parse(ev.ts) < cutoffMs) {
						removed++;
						continue;
					}
				} catch {
					// keep unparseable lines untouched? no, drop malformed only if clearly corrupt
				}
				kept.push(line);
			}
			if (removed > 0) {
				// Preserve eventsSeqFile so monotonic seq never regresses after pruning
				if (!existsSync(this.eventsSeqFile)) {
					const maxSeq = this.readLastEventSeqFromLog();
					atomicWrite(this.eventsSeqFile, `${maxSeq}\n`);
				}
				atomicWrite(this.eventsFile, kept.length > 0 ? `${kept.join("\n")}\n` : "");
			}
			return removed;
		});
		return {
			messages: removedMessages,
			tasks: removedTasks,
			scheduled: removedScheduled,
			reactions: removedReactions,
			blobs: removedBlobs,
			events: removedEvents,
		};
	}

	async prune(days = 14): Promise<number> {
		const report = await this.pruneAll(days);
		return report.messages;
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
		const allTasks = this.readTasks();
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
		const pendingScheduled = this.readScheduled().filter((s) => s.status === "pending").length;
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
