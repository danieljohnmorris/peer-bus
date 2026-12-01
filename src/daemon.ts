#!/usr/bin/env bun
/**
 * omp peer-bus daemon — one process per machine, started on demand.
 *
 * A session that loads the peer-bus extension connects to this socket instead
 * of talking to Neon. That buys three things a per-session poll loop cannot:
 *
 *   1. one Neon pool per machine, whatever the number of sessions;
 *   2. a message addressed to a session on this machine is delivered the moment it
 *      is written, not on that session's next poll;
 *   3. sessions hold no timers and no cursors — the daemon owns both.
 *
 * It is a singleton: the lock file decides, and a second start exits quietly.
 * When no session is attached for `OMP_PEER_BUS_IDLE_EXIT_MS` it shuts itself
 * down, so a forgotten daemon does not keep Neon's compute awake.
 *
 *   bun bus/daemon.ts              foreground daemon
 *   bun bus/daemon.ts --start      detach one and wait for its socket
 *   omp-bus daemon start|stop|status|log
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { closeDb, getStore, type Identity, type MessageRow } from "./store";
import { formatMessage, formatRoster } from "./format";
import {
	LOG_PATH,
	REQUEST_CHARS,
	SOCKET_PATH,
	STATE_DIR,
	encode,
	excerpt,
	lineSplitter,
	type BeatMessage,
	type DaemonHello,
	type DaemonReply,
	type FromDaemon,
	type HelloMessage,
	type PeerPush,
	type SessionIdentity,
	type ToDaemon,
	type WireMessage,
} from "./protocol";

const bus = getStore();

const READER = "daemon";
/** How often the daemon asks Neon for new rows while sessions are attached. */
const POLL_MS = clamp(Number(process.env.OMP_PEER_BUS_POLL_MS ?? 2000), 500, 30000);
/** How often the registry (status, label, activity) is written back. */
const REGISTRY_MS = clamp(Number(process.env.OMP_PEER_BUS_REGISTRY_MS ?? 15000), 2000, 300000);
/** Shut down after this long with nothing attached. */
const IDLE_EXIT_MS = clamp(Number(process.env.OMP_PEER_BUS_IDLE_EXIT_MS ?? 900000), 30000, 86400000);
/** How often registry rows for sessions that are gone are deleted. */
const SWEEP_MS = clamp(Number(process.env.OMP_PEER_BUS_SWEEP_MS ?? 3600000), 60000, 86400000);
/**
 * A cycle whose awaits never settle (a Neon black hole, a hung pool) wedges the
 * loop silently: no error is thrown, so nothing logs and delivery stalls while
 * `handleSend`'s synchronous local push keeps working — the failure presents as
 * "the peer sent it twice, nothing arrived". Past that deadline the process
 * exits; the next session beat or tool call re-spawns the daemon.
 */
const CYCLE_WATCHDOG_MS = clamp(Number(process.env.OMP_PEER_BUS_WATCHDOG_MS ?? 60000), 5000, 600000);
/** Ids recently handed to a socket, remembered per session: one message can
 * land on several local sessions, and each must be told exactly once. */
const PUSH_MEMORY = 500;
/** Sessions remembered in `delivered`; oldest first out. */
const PUSH_SESSIONS = 64;

interface Attached {
	socket: Socket;
	session: SessionIdentity;
	label: string | null;
	status: string;
	activity: string | null;
	delivering: boolean;
}

const attached = new Map<string, Attached>();
/** Per session, the ids already delivered — a broadcast reaches every local peer. */
const delivered = new Map<string, Set<number>>();
let lastEvent = Date.now();
let stopping = false;

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

function log(message: string): void {
	try {
		writeFileSync(LOG_PATH, `${new Date().toISOString()} ${message}\n`, { flag: "a" });
	} catch {
		// logging must never take the daemon down
	}
}

/** The registry identity of an attached session, for the upsert. */
function identity(conn: Attached): Identity {
	return {
		id: conn.session.id,
		name: conn.session.name,
		host: conn.session.host,
		agent: conn.session.agent ?? null,
		cwd: conn.session.cwd ?? null,
		model: conn.session.model ?? null,
		pid: conn.session.pid ?? null,
	};
}

function remember(sessionId: string, id: number): void {
	let seen = delivered.get(sessionId);
	if (seen) delivered.delete(sessionId);
	else seen = new Set<number>();
	delivered.set(sessionId, seen);
	seen.add(id);
	while (seen.size > PUSH_MEMORY) {
		const oldest = seen.values().next().value;
		if (oldest === undefined) break;
		seen.delete(oldest);
	}
	while (delivered.size > PUSH_SESSIONS) {
		const oldest = delivered.keys().next().value;
		if (oldest === undefined) break;
		delivered.delete(oldest);
	}
}

/**
 * Hand one message to one local session.
 *
 * A `note` is clipped: it is replayed in every later request of the receiving
 * session, and the receiver rarely needs the whole thing. A question or a steer
 * is not — it *is* the work, and a clipped question is one the peer cannot
 * answer, which costs an inbox round trip and a confused turn instead of saving
 * anything. Request traffic is capped at `REQUEST_CHARS` so one enormous body
 * cannot be pasted into a peer's transcript wholesale.
 */
function push(conn: Attached, row: MessageRow): void {
	if (!conn.delivering) return;
	const request = row.kind === "ask" || row.kind === "steer";
	const clipped = excerpt(row.text, request ? REQUEST_CHARS : undefined);
	const payload: PeerPush = {
		t: "msg",
		id: row.id,
		kind: row.kind,
		from_id: row.from_id,
		to_id: row.to_id,
		from_name: row.from_name,
		ts: row.ts,
		reply_to: row.reply_to,
		excerpt: clipped.text,
		more: clipped.more,
	};
	conn.socket.write(encode(payload));
	remember(conn.session.id, row.id);
}

async function handleHello(socket: Socket, message: HelloMessage): Promise<DaemonHello> {
	const previous = attached.get(message.session.id);
	if (previous && previous.socket !== socket) previous.socket.destroy();
	const conn: Attached = {
		socket,
		session: message.session,
		label: message.label?.trim() || null,
		status: "idle",
		activity: null,
		delivering: true,
	};
	attached.set(message.session.id, conn);
	lastEvent = Date.now();
	try {
		await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label });
		// A new session starts at the end of the log; a resumed one keeps its mark
		// and receives what it missed.
		await bus.initCursor(READER, message.session.id);
	} catch (error) {
		// Registration did not happen, so this session is not on the bus. Leaving
		// it in `attached` would push it rows it never asked for and put a
		// session with no cursor on the roster. The client drops this socket on a
		// rejected hello and retries with a fresh connection.
		if (attached.get(message.session.id) === conn) attached.delete(message.session.id);
		const text = error instanceof Error ? error.message : String(error);
		log(`hello ${conn.session.name} failed: ${text}`);
		return { t: "hello", ok: false, error: text, close: true };
	}
	log(`hello ${conn.session.name} (${attached.size} attached)`);
	return { t: "hello", ok: true };
}

async function handleSend(conn: Attached, message: ToDaemon & { t: "send" }): Promise<DaemonReply> {
	const me = { id: conn.session.id, name: conn.session.name };
	const result = await bus.send(me, message.to, message.kind, message.text, { replyTo: message.replyTo });
	// The stored row, not a local rebuild of it: a fabricated row carried the
	// request's timestamp and a numeric id, so `pump` could not recognise it as
	// already delivered and pushed the same message a second time.
	const row = await bus.getMessage(result.id);
	// A recipient on this machine is woken now; the rest get it from their own
	// daemon's next poll.
	for (const recipient of result.recipients) {
		const local = attached.get(recipient.id);
		if (local && row) push(local, row);
	}
	const names = result.recipients.map((recipient) => recipient.name).join(", ") || "(broadcast)";
	return { t: "reply", n: message.n, ok: true, messageId: result.id, text: `#${result.id} ${message.kind} -> ${names}` };
}

async function handleInbox(conn: Attached, message: ToDaemon & { t: "inbox" }): Promise<DaemonReply> {
	if (message.msgId !== undefined) {
		const row = await bus.getMessage(message.msgId);
		if (!row) {
			return { t: "reply", n: message.n, ok: false, error: `no peer-bus message #${message.msgId}` };
		}
		return {
			t: "reply",
			n: message.n,
			ok: true,
			body: row.text,
			text: formatMessage(row, conn.session.id),
			message: wireMessage(row),
		};
	}
	const rows = await bus.recent(conn.session.id, message.limit ?? 15);
	if (rows.length === 0) return { t: "reply", n: message.n, ok: true, text: "peer-bus: no traffic yet" };
	const ordered = rows.reverse();
	return {
		t: "reply",
		n: message.n,
		ok: true,
		text: ordered.map((row) => formatMessage(row, conn.session.id)).join("\n\n"),
		message: ordered[ordered.length - 1] ? wireMessage(ordered[ordered.length - 1]!) : undefined,
	};
}

/** A message row as the client expects it: exactly the fields it renders. */
function wireMessage(row: MessageRow): WireMessage {
	return {
		id: row.id,
		ts: row.ts,
		kind: row.kind,
		from_id: row.from_id,
		from_name: row.from_name,
		to_id: row.to_id,
		reply_to: row.reply_to,
		text: row.text,
	};
}

async function handleSessions(conn: Attached, message: ToDaemon & { t: "sessions" }): Promise<DaemonReply> {
	const rows = await bus.listSessions(message.limit ?? 40);
	const visible = message.includeSelf ? rows : rows.filter((row) => row.id !== conn.session.id);
	return {
		t: "reply",
		n: message.n,
		ok: true,
		text: formatRoster(visible, conn.session.id),
		rows: visible.map((row) => ({
			id: row.id,
			name: row.name,
			host: row.host,
			agent: row.agent,
			model: row.model,
			status: row.status,
			label: row.label,
			activity: row.activity,
			age_seconds: row.age_seconds,
		})),
	};
}

async function handleBeat(conn: Attached, message: BeatMessage): Promise<void> {
	const label = message.label?.trim() ?? conn.label;
	const changed = label !== conn.label;
	conn.label = label || null;
	conn.status = message.status ?? conn.status;
	conn.activity = message.activity ?? null;
	lastEvent = Date.now();
	// A changed label is worth a write now: peers read it to tell sessions apart.
	if (changed) {
		await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label, activity: conn.activity });
	}
}

/** The connection this socket speaks for, or a clear error before `hello`. */
function requireSession(conn: Attached | null): Attached {
	if (!conn) throw new Error("peer-bus: session not registered on the bus daemon");
	return conn;
}

async function handleMessage(
	socket: Socket,
	conn: Attached | null,
	message: ToDaemon,
): Promise<{ conn: Attached | null; out?: FromDaemon; close?: boolean }> {
	switch (message.t) {
		case "hello": {
			const hello = await handleHello(socket, message);
			return { conn: attached.get(message.session.id) ?? null, out: hello, close: hello.close === true };
		}
		case "beat":
			await handleBeat(requireSession(conn), message);
			return { conn };
		case "watch": {
			const session = requireSession(conn);
			session.delivering = message.enabled;
			return {
				conn,
				out: {
					t: "reply",
					n: message.n,
					ok: true,
					text: message.enabled ? "peer-bus: receiving" : "peer-bus: muted (messages queue on the bus)",
				},
			};
		}
		case "send":
			return { conn, out: await handleSend(requireSession(conn), message) };
		case "inbox":
			return { conn, out: await handleInbox(requireSession(conn), message) };
		case "sessions":
			return { conn, out: await handleSessions(requireSession(conn), message) };
	}
}

async function pump(): Promise<void> {
	for (const [id, conn] of attached) {
		// A muted session is not polled at all: `poll` moves its mark to the
		// newest id scanned, so polling and then dropping the rows would delete
		// them from that session's backlog. Leaving the mark alone is what makes
		// `watch off` a mute rather than a discard.
		if (!conn.delivering) continue;
		const rows = await bus.poll(READER, id, 25);
		const seen = delivered.get(id);
		for (const row of rows) {
			if (seen?.has(row.id)) continue;
			push(conn, row);
		}
	}
}

async function publishRegistry(): Promise<void> {
	for (const conn of attached.values()) {
		await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label, activity: conn.activity });
	}
}

async function cycles(): Promise<void> {
	let tick = 0;
	const window = Math.max(1, Math.round(REGISTRY_MS / POLL_MS));
	// A sweep on the first cycle, then hourly: the registry is cleaned by whoever
	// owns the poll loop, so no session has to remember to run `omp-bus prune`.
	let lastSweep = 0;
	// The watchdog arms outside the loop because a wedged await never returns to
	// the sleep: if a cycle stays in flight past CYCLE_WATCHDOG_MS the process
	// exits, and the next session beat or tool call respawns the daemon.
	let startedAt = 0;
	let inFlight = false;
	const watchdog = setInterval(() => {
		if (!inFlight || Date.now() - startedAt < CYCLE_WATCHDOG_MS) return;
		log(`cycle wedged for ${Math.round((Date.now() - startedAt) / 1000)}s — exiting; next beat respawns the daemon`);
		process.exit(1);
	}, 5000);
	for (;;) {
		await Bun.sleep(POLL_MS);
		if (stopping) {
			clearInterval(watchdog);
			return;
		}
		inFlight = true;
		startedAt = Date.now();
		const began = startedAt;
		try {
			if (Date.now() - lastSweep >= SWEEP_MS) {
				lastSweep = Date.now();
				const swept = await bus.sweepSessions();
				if (swept > 0) log(`swept ${swept} registry row(s) for gone sessions`);
			}
			if (attached.size > 0) {
				await pump();
				if (tick % window === 0) await publishRegistry();
			} else if (Date.now() - lastEvent > IDLE_EXIT_MS) {
				log(`no session attached for ${Math.round(IDLE_EXIT_MS / 60000)}m — exiting`);
				clearInterval(watchdog);
				await stop();
				return;
			}
			tick++;
		} catch (error) {
			log(`cycle: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			inFlight = false;
			const took = Date.now() - began;
			if (took > 5000) log(`cycle: slow, ${Math.round(took / 1000)}s`);
		}
	}
}

function attach(socket: Socket): void {
	let conn: Attached | null = null;
	socket.on(
		"data",
		lineSplitter((line) => {
			void (async () => {
				let message: ToDaemon;
				try {
					message = JSON.parse(line) as ToDaemon;
				} catch {
					return;
				}
				try {
					const handled = await handleMessage(socket, conn, message);
					conn = handled.conn;
					if (handled.out) socket.write(encode(handled.out));
					// After the write, never before it. A refused hello leaves a
					// socket no session is behind, so the daemon closes it instead
					// of holding a connection every later request is refused on.
					if (handled.close) socket.end();
				} catch (error) {
					const n = "n" in message ? message.n : 0;
					const text = error instanceof Error ? error.message : String(error);
					socket.write(encode({ t: "reply", n, ok: false, error: text }));
					// No session behind this socket, so nothing it sends can ever
					// succeed: close it and make the client shake hands again.
					// A transient handler failure on an attached socket keeps its
					// connection — only an unattached one is terminal.
					if (!conn) socket.end();
				}
			})();
		}),
	);
	socket.on("error", () => socket.destroy());
	socket.on("close", () => {
		if (conn && attached.get(conn.session.id)?.socket === socket) {
			attached.delete(conn.session.id);
			// `delivered` keeps this session's ids on purpose: its cursor may still
			// sit behind rows already handed over, and a reconnect must not see
			// them twice. The per-session cap bounds the memory.
			void bus.setStatus(conn.session.id, "offline");
			log(`bye ${conn.session.name} (${attached.size} attached)`);
		}
	});
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** True when this process owns the daemon lock. */
function acquireLock(): boolean {
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(`${SOCKET_PATH}.lock`, String(process.pid), { flag: "wx", mode: 0o600 });
			return true;
		} catch {
			let owner = 0;
			try {
				owner = Number(readFileSync(`${SOCKET_PATH}.lock`, "utf8").trim());
			} catch {
				owner = 0;
			}
			if (owner > 0 && alive(owner)) return false;
			rmSync(`${SOCKET_PATH}.lock`, { force: true });
		}
	}
	return false;
}

let server: Server | null = null;
const DAEMON_PATH = fileURLToPath(import.meta.url);

async function stop(): Promise<void> {
	if (stopping) return;
	stopping = true;
	server?.close();
	rmSync(SOCKET_PATH, { force: true });
	rmSync(`${SOCKET_PATH}.lock`, { force: true });
	await closeDb();
	process.exit(0);
}

/** True when a daemon is answering on the socket. */
async function probeDaemon(): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = connect(SOCKET_PATH);
	socket.once("connect", () => {
		socket.destroy();
		resolve(true);
	});
	socket.once("error", () => resolve(false));
	return await promise;
}

/** The pid recorded in the lock file, or 0 when there is none. */
function lockOwner(): number {
	try {
		return Number(readFileSync(`${SOCKET_PATH}.lock`, "utf8").trim()) || 0;
	} catch {
		return 0;
	}
}

async function serve(): Promise<void> {
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	rmSync(SOCKET_PATH, { force: true });
	server = createServer((socket) => attach(socket));
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(SOCKET_PATH, listening.resolve);
	await listening.promise;
	chmodSync(SOCKET_PATH, 0o600);
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
	log(`started pid ${process.pid} (poll ${POLL_MS}ms)`);
	await cycles();
}

/** Spawn a detached copy of this file and wait until it answers. */
async function startDetached(): Promise<number> {
	const child = spawn(process.execPath, [DAEMON_PATH, "serve"], { detached: true, stdio: "ignore" });
	child.unref();
	for (let attempt = 0; attempt < 50; attempt++) {
		await Bun.sleep(100);
		if (await probeDaemon()) return child.pid ?? lockOwner();
	}
	throw new Error(`daemon did not come up — see ${LOG_PATH}`);
}

/** SIGTERM the lock owner and wait for the socket to stop answering. */
async function stopRunning(): Promise<boolean> {
	const pid = lockOwner();
	if (!(await probeDaemon())) {
		rmSync(`${SOCKET_PATH}.lock`, { force: true });
		return false;
	}
	if (!(pid > 0)) throw new Error("daemon is answering but its lock holds no pid — kill it by hand");
	process.kill(pid, "SIGTERM");
	for (let attempt = 0; attempt < 50; attempt++) {
		await Bun.sleep(100);
		if (!(await probeDaemon())) return true;
	}
	throw new Error(`daemon pid ${pid} did not stop within 5s`);
}

const USAGE = [
	"peer-bus daemon — one per machine; every omp session connects to it over a unix socket",
	"",
	"  bun src/daemon.ts start      start it in the background if it is not already up",
	"  bun src/daemon.ts stop       stop the running daemon",
	"  bun src/daemon.ts status     running? pid, socket, log",
	"  bun src/daemon.ts serve      run in the foreground (systemd, or watching the log)",
	"",
].join("\n");

async function main(): Promise<void> {
	const [first] = process.argv.slice(2);
	// `--start` is the flag form the header documents; `start` is the subcommand
	// the CLI, install.sh and the extension use. Both detach a daemon.
	const command = first === "--start" ? "start" : (first ?? "status");
	switch (command) {
		case "start": {
			if (await probeDaemon()) {
				process.stdout.write(`peer-bus daemon: already running (pid ${lockOwner()})\n`);
				return;
			}
			const pid = await startDetached();
			process.stdout.write(`peer-bus daemon: started pid ${pid}, log ${LOG_PATH}\n`);
			return;
		}
		case "stop": {
			const stopped = await stopRunning();
			process.stdout.write(stopped ? "peer-bus daemon: stopped\n" : "peer-bus daemon: not running\n");
			return;
		}
		case "status": {
			const running = await probeDaemon();
			process.stdout.write(
				`${JSON.stringify(
					{ running, pid: running ? lockOwner() : 0, socket: SOCKET_PATH, log: LOG_PATH },
					null,
					2,
				)}\n`,
			);
			return;
		}
		case "serve": {
			if (!acquireLock()) {
				process.stdout.write("peer-bus daemon: already running\n");
				return;
			}
			await serve();
			return;
		}
		default:
			process.stdout.write(`${USAGE}\n`);
			process.exitCode = command === "help" || command === "--help" ? 0 : 2;
	}
}

await main();
