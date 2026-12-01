/**
 * Shared types and liveness rules for peer-bus storage backends
 * (SQLite, Markdown, and Postgres).
 */
import { hostname } from "node:os";

export type Kind = "note" | "ask" | "reply" | "steer";
export const KINDS: readonly Kind[] = ["note", "ask", "reply", "steer"];

export type BackendKind = "sqlite" | "md" | "postgres";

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
	meta: Record<string, unknown>;
}

export interface SendResult {
	id: number;
	broadcast: boolean;
	recipients: { id: string; name: string; host: string }[];
}

export interface BusStats {
	sessions: number;
	live: number;
	messages: number;
}

export interface BusStore {
	readonly kind: BackendKind;
	migrate(): Promise<void>;
	close(): Promise<void>;
	heartbeat(me: Identity, options?: HeartbeatOptions): Promise<void>;
	setStatus(id: string, status: string): Promise<void>;
	listSessions(limit?: number): Promise<SessionRow[]>;
	findSessions(reference: string): Promise<SessionRow[]>;
	lastCounterpart(meId: string): Promise<{ id: string; name: string } | null>;
	send(
		me: { id: string; name: string },
		to: string,
		kind: Kind,
		text: string,
		options?: { replyTo?: number | null; meta?: Record<string, unknown> },
	): Promise<SendResult>;
	poll(reader: string, sessionId: string, limit?: number, options?: { all?: boolean }): Promise<MessageRow[]>;
	initCursor(reader: string, sessionId: string): Promise<void>;
	recent(sessionId: string, limit?: number): Promise<MessageRow[]>;
	getMessage(id: number): Promise<MessageRow | null>;
	awaitReply(
		reader: string,
		sessionId: string,
		replyTo: number,
		timeoutMs: number,
		intervalMs?: number,
	): Promise<MessageRow | null>;
	prune(days?: number): Promise<number>;
	sweepSessions(): Promise<number>;
	stats(): Promise<BusStats>;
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
