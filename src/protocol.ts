/**
 * The wire between the peer-bus daemon and native client extensions.
 *
 * One JSON object per line over a unix socket. The daemon is the machine's
 * single bus process: it holds the shared store connection, keeps the session
 * registry fresh, and hands each session the smallest thing it can use — one
 * clipped line per peer message.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	AttachmentMeta,
	ReactionRow,
	ScheduledMessageRow,
	ScheduledStatus,
	TaskFilterStatus,
	TaskRow,
} from "./store/types.ts";

const env = (primary: string, fallback?: string): string | undefined =>
	process.env[primary]?.trim() || (fallback ? process.env[fallback]?.trim() : undefined);

/** Characters of a peer's message that reach a session's transcript. */
export const EXCERPT_CHARS = Math.max(40, Number(env("PEER_BUS_EXCERPT", "OMP_PEER_BUS_EXCERPT") ?? 180));
/**
 * Ceiling for a question or a steer, which travels whole: a clipped request is
 * one the peer cannot act on, so the cap exists only to stop a pathological body
 * being pasted into a transcript.
 */
export const REQUEST_CHARS = Math.max(400, Number(env("PEER_BUS_REQUEST_CHARS", "OMP_PEER_BUS_REQUEST_CHARS") ?? 2000));

/** Milliseconds the client waits before flushing a burst of pushes as one block. */
export const COALESCE_MS = Math.max(0, Number(env("PEER_BUS_COALESCE_MS", "OMP_PEER_BUS_COALESCE_MS") ?? 600));

/** How long a session waits for the daemon to acknowledge its `hello`. */
export const HANDSHAKE_MS = Math.min(
	25_000,
	Math.max(500, Number(env("PEER_BUS_HANDSHAKE_MS", "OMP_PEER_BUS_HANDSHAKE_MS") ?? 5000)),
);

/** Deadline for one Postgres round trip in the daemon. */
export const DB_QUERY_MS = Math.min(
	30_000,
	Math.max(1000, Number(env("PEER_BUS_QUERY_MS", "OMP_PEER_BUS_QUERY_MS") ?? 8000)),
);

/** Where the machine's bus state lives (socket, log, default SQLite DB). */
export const STATE_DIR = env("PEER_BUS_STATE_DIR", "OMP_PEER_BUS_STATE_DIR") || join(homedir(), ".peer-bus");
export const SOCKET_PATH = env("PEER_BUS_SOCKET", "OMP_PEER_BUS_SOCKET") || join(STATE_DIR, "daemon.sock");
export const LOG_PATH = env("PEER_BUS_LOG", "OMP_PEER_BUS_LOG") || join(STATE_DIR, "daemon.log");

/** What a session tells the daemon about itself. */
export interface SessionIdentity {
	id: string;
	name: string;
	host: string;
	agent?: string | null;
	cwd?: string | null;
	model?: string | null;
	pid?: number | null;
}

export interface HelloMessage {
	t: "hello";
	session: SessionIdentity;
	label?: string | null;
	meta?: Record<string, unknown>;
}

/** Registration refresh: label, status, activity, and optional channel subscriptions. */
export interface BeatMessage {
	t: "beat";
	label?: string | null;
	status?: string | null;
	activity?: string | null;
	channels?: string[] | null;
	channelsSet?: boolean;
	meta?: Record<string, unknown>;
}

export interface ProfileRequest {
	t: "profile";
	n: number;
	role?: string | null;
	roleSet?: boolean;
	capabilities?: string[] | null;
	capabilitiesSet?: boolean;
	seat?: string | null;
	seatSet?: boolean;
}

export interface SendRequest {
	t: "send";
	n: number;
	to: string;
	kind: "note" | "ask" | "reply" | "steer";
	text: string;
	replyTo?: number;
	channel?: string;
	labels?: Record<string, string>;
	data?: Record<string, unknown>;
	attachments?: AttachmentMeta[];
	deliverInSeconds?: number;
	deliverAt?: string;
}

export interface LabelMsgRequest {
	t: "label_msg";
	n: number;
	messageId: number;
	set?: Record<string, string>;
	unset?: string[];
	ifMatch?: Record<string, string | null>;
	pin?: boolean | string;
}

export interface InboxRequest {
	t: "inbox";
	n: number;
	limit?: number;
	msgId?: number;
	attachmentIndex?: number;
	channel?: string;
	threadId?: number;
	labels?: Record<string, string>;
	search?: string;
	pinnedOnly?: boolean;
}

export interface SessionsRequest {
	t: "sessions";
	n: number;
	limit?: number;
	/** Include the calling session in the roster. Default false. */
	includeSelf?: boolean;
	role?: string;
	repo?: string;
}

export interface WatchRequest {
	t: "watch";
	n: number;
	enabled: boolean;
}

export interface TasksRequest {
	t: "tasks";
	n: number;
	action:
		| "create"
		| "reserve"
		| "update"
		| "assign"
		| "stalled"
		| "list"
		| "get"
		| "claim"
		| "renew"
		| "complete"
		| "fail"
		| "release"
		| "hold"
		| "approve"
		| "reject"
		| "cancel";
	id?: number;
	title?: string;
	body?: string;
	channel?: string;
	labels?: Record<string, string>;
	needs?: number[];
	needsSet?: boolean;
	forTarget?: string | null;
	forTargetSet?: boolean;
	paths?: string[];
	repo?: string;
	exclusive?: boolean;
	status?: TaskFilterStatus;
	limit?: number;
	leaseSeconds?: number;
	epoch?: number;
	result?: string;
	reason?: string;
	note?: string;
	reopen?: boolean;
	staleReadyMinutes?: number;
}

export interface ScheduleRequest {
	t: "schedule";
	n: number;
	action: "create" | "list" | "cancel";
	id?: number;
	to?: string;
	kind?: "note" | "ask" | "reply" | "steer";
	text?: string;
	replyTo?: number;
	channel?: string;
	labels?: Record<string, string>;
	data?: Record<string, unknown>;
	deliverInSeconds?: number;
	deliverAt?: string;
	status?: ScheduledStatus | "all";
	limit?: number;
}

export interface ReactRequest {
	t: "react";
	n: number;
	messageId: number;
	reaction: string;
	remove?: boolean;
}

/** Everything a session asks for and waits on, as opposed to fire-and-forget. */
export type RequestMessage =
	| SendRequest
	| LabelMsgRequest
	| ProfileRequest
	| InboxRequest
	| SessionsRequest
	| WatchRequest
	| TasksRequest
	| ScheduleRequest
	| ReactRequest;

export type ToDaemon = HelloMessage | BeatMessage | RequestMessage;

/** A roster row, as the daemon sends it. */
export interface WireSession {
	id: string;
	name: string;
	host: string;
	agent: string | null;
	model: string | null;
	status: string;
	label: string | null;
	activity: string | null;
	age_seconds: number;
	role?: string | null;
	capabilities?: string[] | null;
	seat?: string | null;
	repo?: string | null;
	branch?: string | null;
	rex_block?: string | null;
}

/** A message row, as the daemon sends it. */
export interface WireMessage {
	id: number;
	ts: string;
	kind: string;
	from_id: string;
	from_name: string;
	to_id: string | null;
	reply_to: number | null;
	channel?: string | null;
	thread_id?: number | null;
	labels?: Record<string, string>;
	data?: Record<string, unknown> | null;
	text: string;
}

/** One peer message on its way into a session's transcript. */
export interface PeerPush {
	t: "msg";
	id: number;
	kind: string;
	from_id: string;
	to_id: string | null;
	from_name: string;
	ts: string;
	reply_to: number | null;
	channel?: string | null;
	thread_id?: number | null;
	labels?: Record<string, string>;
	trust?: string;
	sig?: string;
	injection_findings?: string[];
	suppress_wake?: boolean;
	excerpt: string;
	more: boolean;
}

export interface DaemonReply {
	t: "reply";
	n: number;
	ok: boolean;
	/** Rendered roster / inbox text, or a one-line confirmation for a send. */
	text?: string;
	/** The full body, for a reply the caller asked to read. */
	body?: string;
	/** The id of a message this reply describes (a send's new message). */
	messageId?: number;
	/** Rows behind a rendered roster, for tool details. */
	rows?: WireSession[];
	/** Updated profile returned by `profile` requests. */
	profile?: {
		role?: string | null;
		capabilities?: string[] | null;
		seat?: string | null;
		channels?: string[] | null;
	};
	/** The row behind a rendered inbox entry. */
	message?: WireMessage;
	/** Task rows returned by `tasks` requests. */
	task?: TaskRow;
	tasks?: TaskRow[];
	/** Scheduled rows returned by `schedule` requests. */
	scheduled?: ScheduledMessageRow;
	scheduledList?: ScheduledMessageRow[];
	/** Reaction result returned by `react` requests. */
	reaction?: ReactionRow;
	removed?: boolean;
	error?: string;
	errorCode?: string;
}

export interface DaemonHello {
	t: "hello";
	ok: boolean;
	error?: string;
	/**
	 * The daemon is done with this socket. A rejected hello leaves a connection
	 * that every later request would be refused on, so the daemon half-closes it
	 * once the reply is written and the client reconnects with a fresh
	 * handshake. Without this, a client that gave up on the handshake first —
	 * or simply did not drop its socket — sat on a connection that could never
	 * carry another message.
	 */
	close?: true;
}

export type FromDaemon = PeerPush | DaemonReply | DaemonHello;

/** One clipped line's worth of a message: whitespace flattened, capped. */
export function excerpt(text: string, max = EXCERPT_CHARS): { text: string; more: boolean } {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return { text: flat, more: false };
	return { text: `${flat.slice(0, max - 1)}…`, more: true };
}

export function encode(value: ToDaemon | FromDaemon): string {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Frame a byte stream into lines. Returns a sink for `socket.on("data")`;
 * a partial line is held until the rest arrives.
 */
export function lineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
	let buffer = "";
	return (chunk) => {
		buffer += chunk.toString();
		let end = buffer.indexOf("\n");
		while (end !== -1) {
			const line = buffer.slice(0, end).trim();
			buffer = buffer.slice(end + 1);
			if (line) onLine(line);
			end = buffer.indexOf("\n");
		}
	};
}
