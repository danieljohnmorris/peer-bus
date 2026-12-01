/**
 * The wire between the peer-bus daemon and omp sessions.
 *
 * One JSON object per line over a unix socket. The daemon is the machine's
 * single bus process: it holds the only Neon connections, keeps the session
 * registry fresh, and hands each session the smallest thing it can use — one
 * clipped line per peer message. A session therefore holds one socket and never
 * speaks SQL, which is what keeps the per-session cost at zero.
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** Characters of a peer's message that reach a session's transcript. */
export const EXCERPT_CHARS = Math.max(40, Number(process.env.OMP_PEER_BUS_EXCERPT ?? 180));
/**
 * Ceiling for a question or a steer, which travels whole: a clipped request is
 * one the peer cannot act on, so the cap exists only to stop a pathological body
 * being pasted into a transcript.
 */
export const REQUEST_CHARS = Math.max(400, Number(process.env.OMP_PEER_BUS_REQUEST_CHARS ?? 2000));

/** Milliseconds the client waits before flushing a burst of pushes as one block. */
export const COALESCE_MS = Math.max(0, Number(process.env.OMP_PEER_BUS_COALESCE_MS ?? 600));

/**
 * How long a session waits for the daemon to acknowledge its `hello`.
 *
 * The daemon answers a hello only after it has written the registry row, so a
 * stalled Neon made this a *silent* wait: `session_start` and `agent_start`
 * then hung until the host killed them at its 30s extension budget, which
 * surfaced as `handler timed out after 30000ms` for a bus that was merely stuck.
 * The wait is bounded well under that budget instead, and the socket is dropped.
 */
export const HANDSHAKE_MS = Math.min(
	25_000,
	Math.max(500, Number(process.env.OMP_PEER_BUS_HANDSHAKE_MS ?? 5000)),
);

/**
 * Deadline for one Postgres round trip in the daemon.
 *
 * Neon suspends its compute, so a connection can accept a statement and then
 * never answer. Without a deadline that await never settles, and because the
 * daemon answers socket messages *behind* those awaits, the whole bus goes
 * quiet while the process looks healthy. A round trip that misses this deadline
 * is treated as a lost connection: the pool is discarded so the next call
 * builds a fresh one.
 */
export const DB_QUERY_MS = Math.min(
	30_000,
	Math.max(1000, Number(process.env.OMP_PEER_BUS_QUERY_MS ?? 8000)),
);

/**
 * Where the machine's bus lives. The env override exists so a second bus can be
 * run in a sandbox — a stub daemon and a test session — without touching the
 * live registry: a session pointed at another socket cannot see, or disturb,
 * the real bus.
 */
export const STATE_DIR = process.env.OMP_PEER_BUS_STATE_DIR?.trim() || join(homedir(), ".omp", "agent", "bus");
export const SOCKET_PATH = process.env.OMP_PEER_BUS_SOCKET?.trim() || join(STATE_DIR, "daemon.sock");
export const LOG_PATH = process.env.OMP_PEER_BUS_LOG?.trim() || join(STATE_DIR, "daemon.log");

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
}

/** Registration refresh: label, status and what the session is doing now. */
export interface BeatMessage {
	t: "beat";
	label?: string | null;
	status?: string | null;
	activity?: string | null;
}

export interface SendRequest {
	t: "send";
	n: number;
	to: string;
	kind: "note" | "ask" | "reply" | "steer";
	text: string;
	replyTo?: number;
}

export interface InboxRequest {
	t: "inbox";
	n: number;
	limit?: number;
	msgId?: number;
}

export interface SessionsRequest {
	t: "sessions";
	n: number;
	limit?: number;
	/** Include the calling session in the roster. Default false. */
	includeSelf?: boolean;
}

export interface WatchRequest {
	t: "watch";
	n: number;
	enabled: boolean;
}

/** Everything a session asks for and waits on, as opposed to fire-and-forget. */
export type RequestMessage = SendRequest | InboxRequest | SessionsRequest | WatchRequest;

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
	/** The row behind a rendered inbox entry. */
	message?: WireMessage;
	error?: string;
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
