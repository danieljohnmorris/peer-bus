/**
 * peer-bus — an omp extension that puts every session on a shared bus.
 *
 * This file is a *thin client*. It holds a single unix socket to the peer-bus
 * daemon (`bus/daemon.ts`), which owns the Neon connection, the roster and the
 * message log for the whole machine. Nothing here talks to Postgres, so N
 * sessions on one machine cost one connection and one poll loop, and a session
 * that is idle costs nothing but its socket.
 *
 * What it does, per session:
 *   1. greets the daemon with its identity (id, name, host, model, cwd, status,
 *      what it is doing right now) and re-states it on a slow beat;
 *   2. receives peer messages the daemon pushes and injects them into the
 *      conversation as an internal message, so the agent sees the peer and can
 *      answer without the human relaying anything;
 *   3. exposes `peer_sessions`, `peer_send`, `peer_ask`, `peer_receive`,
 *      `peer_label`, `peer_tasks`, `peer_schedule`, `peer_react`, `peer_watch`;
 *   4. adds `/peers` and `/tasks` for the human.
 *
 * Delivery is deliberately non-interrupting: an inbound message is injected as
 * an internal message, never as a user prompt, so it does not look like you
 * typed it. A dedicated `steer` message is what a peer sends when it *does* want
 * to redirect work.
 *
 * Config (environment):
 *   OMP_PEER_BUS           set to 0/false/off to disable the extension entirely
 *   OMP_PEER_BUS_QUIET=1   register and stay on the roster, but never inject
 *   OMP_PEER_BUS_BEAT_MS   registry beat interval, default 20000
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, openSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { prepareAttachments, type AttachmentInput } from "./attachments.ts";
import { detectEnvironmentMeta } from "./context.ts";
import {
	COALESCE_MS,
	HANDSHAKE_MS,
	LOG_PATH,
	SOCKET_PATH,
	encode,
	lineSplitter,
	type DaemonHello,
	type DaemonReply,
	type FromDaemon,
	type PeerPush,
	type RequestMessage,
	type ScheduleRequest,
	type SessionIdentity,
	type SendRequest,
	type TasksRequest,
	type ToDaemon,
	type WireMessage,
	type WireSession,
} from "./protocol.ts";
import { scanTextForInjection, wrapUntrustedPeerEnvelope } from "./security.ts";
import { BusError, type BusErrorCode } from "./store/types.ts";

const DAEMON_PATH = fileURLToPath(new URL("./daemon.ts", import.meta.url));
const BEAT_MS = Math.min(
	300000,
	Math.max(5000, Number(process.env.PEER_BUS_BEAT_MS ?? process.env.OMP_PEER_BUS_BEAT_MS ?? 20000)),
);
/** How long a tool waits for the daemon before giving up. */
const REQUEST_MS = 20000;

const disabled = /^(0|false|no|off)$/i.test(process.env.PEER_BUS ?? process.env.OMP_PEER_BUS ?? "");
/** Register, stay on the roster, but never inject: `PEER_BUS_QUIET=1`. */
const quiet = /^(1|true|yes)$/i.test(process.env.PEER_BUS_QUIET ?? process.env.OMP_PEER_BUS_QUIET ?? "");
/**
 * Wire trace: `PEER_BUS_DEBUG=<path>` appends one line per frame in and per
 * injection out.
 */
const DEBUG_PATH = (process.env.PEER_BUS_DEBUG ?? process.env.OMP_PEER_BUS_DEBUG)?.trim() ?? "";

function debug(message: string): void {
	if (!DEBUG_PATH) return;
	try {
		appendFileSync(DEBUG_PATH, `${new Date().toISOString()} ${message}\n`);
	} catch {
		// A debug sink that fails must never affect delivery.
	}
}

/**
 * The runtime the daemon needs — bun, because it speaks Postgres through
 * `Bun.SQL`. Not `process.execPath`: omp ships as a compiled Bun binary, so the
 * host's execPath is omp itself, and spawning that re-enters the CLI instead of
 * running the daemon.
 */
function bunBinary(): string {
	const configured = process.env.OMP_BUN?.trim();
	if (configured) return configured;
	const runtime = globalThis as { Bun?: { which?: (name: string) => string | null } };
	return runtime.Bun?.which?.("bun") ?? "bun";
}

/** Attempts are frequent (every request, every beat); one spawn is enough. */
const SPAWN_COOLDOWN_MS = 5000;
let lastSpawnAt = 0;

/**
 * The verified bun path, or null. Verified once per process because spawning the
 * wrong runtime here is not a no-op: `omp` reads a positional argument as the
 * *prompt*, so `omp bus/daemon.ts serve` starts a session that tries to start
 * the daemon in turn — a fork bomb of omp sessions. Only a runtime that answers
 * `--version` with a version number is allowed to spawn.
 */
let bunVerdict: boolean | null = null;

function bunRuntime(): string | null {
	if (bunVerdict === true) return bunBinary();
	if (bunVerdict === false) return null;
	const candidate = bunBinary();
	try {
		const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
		bunVerdict = probe.status === 0 && /^\d+\.\d+/.test(probe.stdout ?? "");
	} catch {
		bunVerdict = false;
	}
	if (!bunVerdict) debug(`refusing to spawn the daemon: ${candidate} is not a bun runtime`);
	return bunVerdict ? candidate : null;
}

/**
 * Bring the machine's daemon up, detached, and leave it behind. `serve` takes
 * the pid lock, so a race between two sessions starting at once ends with one
 * daemon and one quiet exit — the caller only has to wait for the socket. The
 * child's stderr goes to the daemon log: with `stdio: "ignore"` a spawn that
 * dies on startup (wrong runtime, missing credential) leaves no trace at all.
 */
function startDaemon(): void {
	const runtime = bunRuntime();
	if (!runtime) return;
	if (Date.now() - lastSpawnAt < SPAWN_COOLDOWN_MS) return;
	lastSpawnAt = Date.now();
	try {
		mkdirSync(dirname(LOG_PATH), { recursive: true, mode: 0o700 });
		const log = openSync(LOG_PATH, "a");
		const child = spawn(runtime, [DAEMON_PATH, "serve"], {
			detached: true,
			stdio: ["ignore", "ignore", log],
		});
		child.unref();
		debug(`spawned daemon pid ${child.pid ?? "?"} via ${runtime}`);
	} catch (error) {
		debug(`spawn failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

const ACTIVITY_BOILERPLATE_RE =
	/^(?:complete assignment thoroughly:?|\[wait interrupted[^\]]*\]|#+\s*(?:target|task|assignment|instructions|context)\s*:?|---+)$/i;

const firstLine = (text: string, max = 140): string => {
	const candidates = text
		.split("\n")
		.map((candidate) => candidate.trim())
		.filter((candidate) => candidate.length > 0);
	const substantive =
		candidates.find((candidate) => !ACTIVITY_BOILERPLATE_RE.test(candidate)) ?? candidates[0] ?? "";
	return substantive.length > max ? `${substantive.slice(0, max - 1)}…` : substantive;
};

function extractUserText(entry: unknown): string | null {
	if (typeof entry !== "object" || entry === null) return null;
	if (!("type" in entry) || entry.type !== "message") return null;
	if (!("message" in entry)) return null;
	const message = entry.message;
	if (typeof message !== "object" || message === null) return null;
	if (!("role" in message) || message.role !== "user") return null;
	if (!("content" in message)) return null;
	const content = message.content;
	if (typeof content === "string") return firstLine(content) || null;
	if (!Array.isArray(content)) return null;
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		if (!("type" in part) || part.type !== "text") continue;
		if ("text" in part && typeof part.text === "string") {
			const line = firstLine(part.text);
			if (line) return line;
		}
	}
	return null;
}

/**
 * What the session is working on, derived from its own transcript: the newest
 * substantive human message, clipped. Skips boilerplate wrapper lines and tiny
 * follow-ups ("..", "try again", "[Wait interrupted by message]") when an
 * earlier substantive prompt exists. Read defensively — this reaches into
 * entries the SDK marks as opaque, so every field is guarded rather than asserted.
 */
function deriveActivity(entries: readonly unknown[]): string | null {
	let fallback: string | null = null;
	for (let i = entries.length - 1; i >= 0; i--) {
		const line = extractUserText(entries[i]);
		if (!line) continue;
		if (fallback === null) fallback = line;
		if (ACTIVITY_BOILERPLATE_RE.test(line)) continue;
		if (line.length >= 16) return line;
	}
	return fallback;
}

function modelLabel(ctx: ExtensionContext): string | null {
	const model = ctx.model;
	if (!model) return null;
	const provider = "provider" in model && typeof model.provider === "string" ? model.provider : null;
	return provider ? `${provider}/${model.id}` : model.id;
}

/**
 * Stable four-character tag for a session id. A raw prefix collides whenever
 * two sessions were created by the same client run (`01a11885…`, `01a1187d…` →
 * `01a1`), which turns every send by name into an ambiguity error. Hashing the
 * whole id keeps distinct sessions distinct, while a resumed session — which
 * reuses its id — keeps its old name.
 */
function idTag(sessionId: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < sessionId.length; index++) {
		hash = Math.imul(hash ^ sessionId.charCodeAt(index), 0x01000193) >>> 0;
	}
	return hash.toString(36).padStart(4, "0").slice(-4);
}

function sessionName(cwd: string | null, host: string, sessionId: string): string {
	const directory = basename(cwd ?? "session") || "session";
	return `${directory}@${host}#${idTag(sessionId)}`;
}

const sleep = (ms: number): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
};

/**
 * A push already carries the parts of its row a blocked question needs. When
 * the inbox fetch behind a push fails — the daemon died between the push and
 * the fetch — the ask still resolves with the peer's text, instead of the
 * "no reply" its give-up timer would report for an answer that did arrive.
 */
function wireFromPush(push: PeerPush): WireMessage {
	return {
		id: push.id,
		ts: push.ts,
		kind: push.kind,
		from_id: push.from_id,
		from_name: push.from_name,
		to_id: push.to_id,
		reply_to: push.reply_to,
		text: push.excerpt,
	};
}

function localHost(): string {
	try {
		return hostname();
	} catch {
		return "unknown-host";
	}
}

export interface PeerBusSocketLike {
	destroyed?: boolean;
	write(chunk: string): unknown;
	end(): unknown;
	destroy(): unknown;
	on(event: string, listener: (...args: any[]) => void): unknown;
	once(event: string, listener: (...args: any[]) => void): unknown;
	removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export interface PeerBusExtensionOptions {
	socketPath?: string;
	coalesceMs?: number;
	beatMs?: number;
	quiet?: boolean;
	disabled?: boolean;
	autoSpawnDaemon?: boolean;
	connectSocket?: () => Promise<PeerBusSocketLike>;
}

export default function peerBus(pi: ExtensionAPI, options: PeerBusExtensionOptions = {}): void {
	const isDisabled = options.disabled ?? disabled;
	const isQuiet = options.quiet ?? quiet;
	const socketPath = options.socketPath ?? process.env.PEER_BUS_SOCKET?.trim() ?? SOCKET_PATH;
	const coalesceMs = options.coalesceMs ?? COALESCE_MS;
	const beatMs = options.beatMs ?? BEAT_MS;
	const autoSpawnDaemon = options.autoSpawnDaemon ?? true;
	const connectSocket = options.connectSocket;

	if (isDisabled) {
		pi.logger.info("peer-bus: disabled by OMP_PEER_BUS");
		return;
	}

	let me: SessionIdentity | null = null;
	let label: string | null = null;
	let subscribedChannels: string[] | null = null;
	let activity: string | null = null;
	let busy = false;
	let socket: PeerBusSocketLike | null = null;
	let connecting: Promise<void> | null = null;
	let hello: { resolve: (ok: boolean) => void } | null = null;
	let sequence = 0;
	let beatTimer: NodeJS.Timeout | null = null;
	let flushTimer: NodeJS.Timeout | null = null;
	let warned = false;
	/**
	 * The most recent live context. Host-managed timers die with the context
	 * that armed them — on a resumed session the startup context is disposed
	 * after `session_start`, which silently killed the beat loop and push
	 * flush. Every handler refreshes this, and everything that outlives a
	 * turn (timers, pushes, reconnects) uses it, never the captured one.
	 */
	let lastCtx: ExtensionContext | null = null;

	/** Requests in flight, keyed by their sequence number. */
	const answering = new Map<number, (reply: DaemonReply) => void>();
	/** Questions this session asked and is blocking on, keyed by message id. */
	const waitingFor = new Map<number, (reply: WireMessage | null) => void>();
	/** Pushes held for the next coalesced injection. */
	const pending: PeerPush[] = [];

	const warn = (message: string, ctx?: ExtensionContext | null) => {
		if (warned) return;
		warned = true;
		pi.logger.warn(`peer-bus: ${message}`);
		// `ctx.ui` belongs to a live turn; pushes and beats may fire without one.
		ctx?.ui?.notify(`peer-bus: ${message}`, "warning");
	};

	const identityFor = (ctx: ExtensionContext): SessionIdentity => {
		const sessionId = ctx.sessionManager.getSessionId();
		const cwd = ctx.sessionManager.getCwd() ?? ctx.cwd ?? null;
		const host = localHost();
		return {
			id: sessionId,
			name: sessionName(cwd, host, sessionId),
			host,
			agent: "omp",
			cwd,
			model: modelLabel(ctx),
			pid: process.pid,
		};
	};

	const expect = (reply: DaemonReply): DaemonReply => {
		if (!reply.ok) {
			if (reply.errorCode) {
				throw new BusError(reply.errorCode as BusErrorCode, reply.error ?? "peer-bus: the request failed");
			}
			throw new Error(reply.error ?? "peer-bus: the request failed");
		}
		return reply;
	};

	// ── the socket ───────────────────────────────────────────────────────────

	/**
	 * Retire `dead` only if it is still this session's socket.
	 *
	 * A socket's `close` arrives an event-loop turn after the socket was
	 * abandoned, by which time `ensureConnection` may already have installed a
	 * successor. Acting then would null the live socket, fail the new handshake
	 * and answer requests that are still in flight on the new connection — all
	 * from a socket nobody is talking to any more.
	 */
	const retire = (dead: PeerBusSocketLike): void => {
		if (socket !== dead) return;
		socket = null;
		// Nothing written here can be answered once the daemon connection is
		// gone, so fail the in-flight requests now instead of letting each wait
		// out its own timeout.
		for (const [, waiter] of answering) {
			waiter({ t: "reply", n: 0, ok: false, error: "peer-bus: the daemon connection closed" });
		}
		answering.clear();
		// A handshake in flight on this socket can never complete now, so fail it
		// at once rather than letting its timer run out.
		hello?.resolve(false);
		hello = null;
	};

	const handlePush = (push: PeerPush) => {
		const blocked = push.reply_to === null ? undefined : waitingFor.get(push.reply_to);
		if (blocked && push.reply_to !== null) {
			waitingFor.delete(push.reply_to);
			void fetchMessage(push.id)
				.then((row) => blocked(row ?? wireFromPush(push)))
				.catch(() => blocked(wireFromPush(push)));
			return;
		}
		debug(`push #${push.id} ${push.kind} from ${push.from_name}`);
		pending.push(push);
		scheduleFlush();
	};

	const handleLine = (line: string) => {
		let message: FromDaemon;
		try {
			message = JSON.parse(line) as FromDaemon;
		} catch {
			return;
		}
		debug(`<- ${line.slice(0, 240)}`);
		if (message.t === "hello") {
			const waiter = hello;
			hello = null;
			waiter?.resolve(message.ok);
			if (!message.ok) warn(message.error ?? "the daemon refused this session", lastCtx);
			return;
		}
		if (message.t === "reply") {
			const waiter = answering.get(message.n);
			if (waiter) {
				answering.delete(message.n);
				waiter(message);
			}
			return;
		}
		handlePush(message);
	};

	const open = (): Promise<PeerBusSocketLike> => {
		if (connectSocket) return connectSocket();
		const { promise, resolve, reject } = Promise.withResolvers<PeerBusSocketLike>();
		const candidate = connect(socketPath);
		candidate.once("connect", () => {
			candidate.removeListener("error", reject);
			resolve(candidate);
		});
		candidate.once("error", reject);
		return promise;
	};

	/**
	 * One socket per session, opened on demand. If no daemon is listening, start
	 * one: it is a singleton, so a racing spawn exits on its own.
	 */
	const ensureConnection = async (): Promise<void> => {
		if (socket && !socket.destroyed) return;
		if (connecting) return await connecting;
		const ctx = lastCtx;
		if (!ctx) throw new Error("peer-bus: no live session context to connect with");
		connecting = (async () => {
			let live: PeerBusSocketLike;
			try {
				live = await open();
			} catch (err) {
				if (!autoSpawnDaemon) throw err;
				startDaemon();
				live = await waitForDaemon();
			}
			socket = live;
			const split = lineSplitter((line) => handleLine(line));
			live.on("data", split);
			live.on("close", () => retire(live));
			live.on("error", () => {
				// `close` follows and reopens on the next request.
			});
			try {
				await greet(ctx);
			} catch (error) {
				// A socket that never completed the handshake owns no cursor and
				// no roster row, so it must not be kept: beats written to it are
				// silently ignored by a daemon that never registered this
				// session. Dropping it makes the next request reconnect (and
				// re-spawn if needed), and retiring it first answers everything
				// that was waiting on this doomed connection.
				retire(live);
				live.destroy();
				throw error;
			}
		})();
		try {
			await connecting;
		} finally {
			connecting = null;
		}
	};

	const waitForDaemon = async (): Promise<PeerBusSocketLike> => {
		let lastError: unknown;
		// A cold start on a busy machine (bun boot, Neon handshake, schema check)
		// takes seconds; the socket appears long before the wait gives up.
		for (let attempt = 0; attempt < 100; attempt++) {
			await sleep(150);
			try {
				return await open();
			} catch (error) {
				lastError = error;
			}
		}
		throw new Error(
			`peer-bus: no daemon on ${SOCKET_PATH} (${lastError instanceof Error ? lastError.message : String(lastError)}) — start one with \`bun ${DAEMON_PATH} start\`, details in ${LOG_PATH}`,
		);
	};

	const greet = async (ctx: ExtensionContext): Promise<void> => {
		if (!socket) return;
		me = identityFor(ctx);
		const accepted = Promise.withResolvers<boolean>();
		hello = { resolve: accepted.resolve };
		// The daemon writes the registry row before it answers, so the ack waits
		// on Neon and can be arbitrarily late. Unbounded, that wait hung
		// `session_start` and `agent_start` until the host killed the handler at
		// its own budget — reported as `handler timed out after 30000ms`, which
		// says nothing about a bus that is merely stuck.
		const giveUp = setTimeout(() => {
			// Clear first: a late ack must not be read as the answer to the next
			// handshake.
			hello = null;
			accepted.resolve(false);
		}, HANDSHAKE_MS);
		socket.write(encode({ t: "hello", session: me, label, meta: detectEnvironmentMeta(me.cwd) }));
		pi.logger.debug(`peer-bus: hello as ${me.name}`);
		const ok = await accepted.promise.finally(() => clearTimeout(giveUp));
		if (!ok) {
			// Two ways to land here — the bound expired, or the daemon closed
			// the connection mid-handshake — so the wording claims only what is
			// true of both.
			const reason = `the bus daemon did not acknowledge this session's hello on ${SOCKET_PATH} (waited up to ${HANDSHAKE_MS}ms); it is stuck or not running — see ${LOG_PATH}`;
			warn(reason, ctx);
			throw new Error(`peer-bus: ${reason}`);
		}
		// A daemon that answered is healthy again: let the next stall warn.
		warned = false;
		// A quiet session stays on the roster and receives nothing: the daemon
		// holds its rows in the log until it listens again.
		if (isQuiet) await request({ t: "watch", n: 0, enabled: false }, 5000).catch(() => undefined);
	};

	const request = async (message: RequestMessage, timeoutMs = REQUEST_MS): Promise<DaemonReply> => {
		await ensureConnection();
		const active = socket;
		if (!active) throw new Error("peer-bus: no daemon connection");
		const n = ++sequence;
		const reply = Promise.withResolvers<DaemonReply>();
		// A process-owned timer: the give-up must survive the context that
		// launched the tool, which the host may have disposed on resume.
		const giveUp = setTimeout(() => {
			answering.delete(n);
			reply.reject(new Error(`peer-bus: the daemon did not answer within ${timeoutMs / 1000}s`));
		}, timeoutMs);
		answering.set(n, (received) => {
			clearTimeout(giveUp);
			reply.resolve(received);
		});
		active.write(encode({ ...message, n } as ToDaemon));
		return await reply.promise;
	};

	const fetchMessage = async (id: number): Promise<WireMessage | null> => {
		const reply = expect(await request({ t: "inbox", n: 0, msgId: id }));
		return reply.message ?? null;
	};

	// ── injection ────────────────────────────────────────────────────────────

	const flush = () => {
		flushTimer = null;
		if (pending.length === 0) return;
		const ctx = lastCtx;
		if (!ctx) {
			// No live context yet: keep the rows queued; the next context arms a
			// flush and the daemon still holds them in the log.
			return;
		}
		const rows = pending.splice(0, pending.length);
		try {
			const wakeRows = rows.filter((row) => !row.suppress_wake);
			const hasSteer = wakeRows.some((row) => row.kind === "steer");
			const hasAsk = wakeRows.some((row) => row.kind === "ask");
			const requests = wakeRows.filter((row) => row.kind === "ask" || row.kind === "steer");
			// Wrap each incoming peer message in an untrusted-data <peer-bus-message> fence
			// so malicious peer text can never be confused with system or human instructions.
			const lines = rows.map((row) => {
				const scope = row.to_id ? "direct" : row.channel ? `#${row.channel}` : "broadcast";
				const scan = scanTextForInjection(row.excerpt);
				const findings =
					row.injection_findings && row.injection_findings.length > 0
						? row.injection_findings
						: scan.flagged
							? scan.findings
							: null;
				return wrapUntrustedPeerEnvelope({
					id: row.id,
					from: row.from_name,
					kind: row.kind,
					scope,
					replyTo: row.reply_to,
					trust: row.trust ?? "untrusted",
					sig: row.sig ?? null,
					injectionFindings: findings,
					text: row.more ? `${row.excerpt} …` : row.excerpt,
				});
			});
			const truncated = rows.some((row) => row.more);
			const hint = requests.length
				? `Peer request${requests.length > 1 ? "s" : ""} #${requests.map((row) => row.id).join(", #")} — not the human.${
						truncated ? " Full body: peer_receive({ id: N })." : ""
					} Answer: peer_send({ to: "<asker>", reply_to: N, text: "..." }).`
				: "Full bodies stay on the bus — peer_receive({ id: N }) reads one. Nothing here needs an answer.";
			const deliveryOptions = hasSteer
				? busy
					? ({ triggerTurn: true, deliverAs: "steer" } as const)
					: ({ triggerTurn: true } as const)
				: hasAsk
					? busy
						? ({ triggerTurn: true, deliverAs: "followUp" } as const)
						: ({ triggerTurn: true } as const)
					: ({ deliverAs: "nextTurn" } as const);
			pi.sendMessage(
				{
					customType: "peer-bus",
					content: [`[peer-bus ${rows.length} message(s)]`, ...lines, hint].join("\n"),
					display: true,
					attribution: "agent",
				},
				deliveryOptions,
			);
			debug(`injected ${rows.length}: ${rows.map((row) => `#${row.id}`).join(",")}`);
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			debug(`inject failed: ${text}`);
			warn(`could not deliver peer message: ${text}`, lastCtx);
		}
	};

	/**
	 * A burst of peer traffic becomes one injection, not one turn per message.
	 * The timer is process-owned (plain `setTimeout`): a host-managed timer dies
	 * with the context that armed it, which on a resumed session silently ate
	 * every push flush.
	 */
	const scheduleFlush = () => {
		if (flushTimer !== null) return;
		flushTimer = setTimeout(() => flush(), coalesceMs);
	};

	// ── tools ────────────────────────────────────────────────────────────────

	// The KB tools live in their own module: the bus is the wire, the KB is the
	// corpus, and only the corpus has a filesystem side.

	pi.registerTool({
		name: "peer_sessions",
		label: "Peer sessions",
		description:
			"List live coding agent sessions on the shared peer-bus (omp, Claude Code, Codex, agy, OpenCode, Hermes, T3 Code) with harness, host, model, status, role, seat, repo@branch, active file locks, and label.",
		parameters: pi.zod.object({
			limit: pi.zod.number().optional().describe("max rows, default 40"),
			include_self: pi.zod.boolean().optional().describe("include this session, default false"),
			role: pi.zod.string().optional().describe("optional role or capability filter (e.g. 'reviewer', 'backend')"),
			repo: pi.zod.string().optional().describe("optional repo substring filter (e.g. 'peer-bus')"),
		}),
		async execute(
			_id,
			params: { limit?: number; include_self?: boolean; role?: string; repo?: string },
			_signal,
			_update,
			ctx,
		) {
			const reply = expect(
				await request({
					t: "sessions",
					n: 0,
					limit: params.limit,
					includeSelf: params.include_self,
					role: params.role,
					repo: params.repo,
				}),
			);
			const rows: WireSession[] = reply.rows ?? [];
			return {
				content: [{ type: "text" as const, text: reply.text ?? "(no sessions)" }],
				details: { sessions: rows, me: me?.name },
			};
		},
	});

	pi.registerTool({
		name: "peer_send",
		label: "Message a peer session",
		description:
			"Send a message to another session, '#channel', 'host:<host>', 'all', or 'last'. " +
			"kind='note' informs without interrupting; 'ask' asks a question and 'steer' redirects (both start a turn). Supports optional channel & key-value labels.",
		parameters: pi.zod.object({
			to: pi.zod.string().describe("session name, id, '#channel', 'host:<host>', 'all' to broadcast, or 'last'"),
			text: pi.zod.string().describe("the message body — complete and self-contained; the peer has no access to this conversation"),
			kind: pi.zod.enum(["note", "ask", "steer"]).optional().describe("default note"),
			reply_to: pi.zod
				.number()
				.optional()
				.describe("set when answering a peer's message: links into its thread and preserves channel broadcast or DM routing"),
			channel: pi.zod.string().optional().describe("optional channel slug (e.g. 'dev', 'auth/api')"),
			labels: pi.zod.record(pi.zod.string()).optional().describe("optional key-value labels"),
			data: pi.zod
				.record(pi.zod.unknown())
				.optional()
				.describe("optional structured JSON object payload (serialized UTF-8 <= 16 KB)"),
			deliver_in_seconds: pi.zod.number().optional().describe("optional delay in seconds (1..2592000) to schedule future delivery"),
			deliver_at: pi.zod.string().optional().describe("optional ISO-8601 timestamp to schedule future delivery"),
			attachments: pi.zod
				.array(
					pi.zod.object({
						path: pi.zod.string().optional().describe("local file path to attach (regular file, non-symlink, <= 256 KB)"),
						text: pi.zod.string().optional().describe("inline UTF-8 text snippet to attach (<= 256 KB)"),
						name: pi.zod.string().optional().describe("optional attachment filename"),
						mime: pi.zod.string().optional().describe("optional MIME type"),
					}),
				)
				.max(4)
				.optional()
				.describe("optional bounded attachments (max 4, <= 256 KB each; symlinks & sensitive files blocked)"),
		}),
		async execute(
			_id,
			params: {
				to: string;
				text: string;
				kind?: "note" | "ask" | "steer";
				reply_to?: number;
				channel?: string;
				labels?: Record<string, string>;
				data?: Record<string, unknown>;
				deliver_in_seconds?: number;
				deliver_at?: string;
				attachments?: AttachmentInput[];
			},
		) {
			let to = params.to;
			let kind: SendRequest["kind"] = params.kind ?? "note";
			let channel = params.channel;
			if (params.reply_to !== undefined) {
				const question = await fetchMessage(params.reply_to);
				if (!question) throw new Error(`no peer-bus message #${params.reply_to}`);
				if (question.to_id === null) {
					const trimmedTo = (to ?? "").trim();
					const isBroadcastTo =
						!trimmedTo ||
						/^(all|broadcast|\*)$/i.test(trimmedTo) ||
						trimmedTo.startsWith("#") ||
						/^channel:/i.test(trimmedTo);
					if (isBroadcastTo) {
						const ch = channel ?? question.channel ?? null;
						to = ch ? `#${ch}` : "all";
					}
					if (!channel && question.channel) channel = question.channel;
				} else {
					to = question.from_id;
				}
				kind = "reply";
			}
			const preparedAttachments =
				params.attachments && params.attachments.length > 0
					? prepareAttachments(params.attachments, { allowSymlinks: false, allowSensitive: false })
					: undefined;
			const reply = expect(
				await request({
					t: "send",
					n: 0,
					to,
					kind,
					text: params.text,
					replyTo: params.reply_to,
					channel,
					labels: params.labels,
					data: params.data,
					attachments: preparedAttachments,
					deliverInSeconds: params.deliver_in_seconds,
					deliverAt: params.deliver_at,
				}),
			);
			return {
				content: [{ type: "text" as const, text: reply.text ?? `Delivered #${reply.messageId}` }],
				details: { messageId: reply.messageId, scheduled: reply.scheduled },
			};
		},
	});

	pi.registerTool({
		name: "peer_ask",
		label: "Ask a peer and wait",
		description:
			"Send a question to another omp session and block until it replies (or times out). One question, one answer. " +
			"Use for 'what are you working on', 'is the port free', 'what did you change in X' — facts the peer owns and this session cannot see.",
		parameters: pi.zod.object({
			to: pi.zod.string().describe("session name, id, or 'host:<host>'"),
			question: pi.zod.string().describe("the question, self-contained"),
			timeout_seconds: pi.zod.number().optional().describe("default 90, max 600"),
		}),
		async execute(_id, params: { to: string; question: string; timeout_seconds?: number }, _signal, _update, ctx) {
			const timeout = Math.min(600, Math.max(10, params.timeout_seconds ?? 90)) * 1000;
			const sent = expect(await request({ t: "send", n: 0, to: params.to, kind: "ask", text: params.question }));
			const asked = sent.messageId ?? 0;
			const answer = await blockFor(asked, timeout);
			return {
				content: [
					{
						type: "text" as const,
						text: answer
							? `${answer.from_name} answered #${asked}:\n\n${answer.text}`
							: `No reply from ${params.to} within ${timeout / 1000}s (question #${asked} stays open; the answer will arrive as a peer message).`,
					},
				],
				details: { asked, answer },
			};
		},
	});

	pi.registerTool({
		name: "peer_receive",
		label: "Receive peer messages",
		description:
			"Recent peer-bus messages involving this session, newest last — supports filtering by channel, thread_id, labels, or search text, or fetching one message by id.",
		parameters: pi.zod.object({
			limit: pi.zod.number().optional().describe("default 15"),
			id: pi.zod.number().optional().describe("read just this message, full body, no batch"),
			attachment_index: pi.zod
				.number()
				.optional()
				.describe("preview attachment #index on message `id` (UTF-8 text up to 16 KB, or binary metadata)"),
			channel: pi.zod.string().optional().describe("filter by channel prefix (e.g. 'auth')"),
			thread_id: pi.zod.number().optional().describe("read an entire ordered thread containing this message id"),
			labels: pi.zod.record(pi.zod.string()).optional().describe("filter by exact key-value labels"),
			search: pi.zod.string().optional().describe("case-insensitive text substring filter"),
			pinned_only: pi.zod
				.boolean()
				.optional()
				.describe("return only pinned blackboard messages (survive prune)"),
		}),
		async execute(
			_id,
			params: {
				limit?: number;
				id?: number;
				attachment_index?: number;
				channel?: string;
				thread_id?: number;
				labels?: Record<string, string>;
				search?: string;
				pinned_only?: boolean;
			},
		) {
			const reply = expect(
				await request({
					t: "inbox",
					n: 0,
					limit: params.limit,
					msgId: params.id,
					attachmentIndex: params.attachment_index,
					channel: params.channel,
					threadId: params.thread_id,
					labels: params.labels,
					search: params.search,
					pinnedOnly: params.pinned_only,
				}),
			);
			return {
				content: [{ type: "text" as const, text: reply.text ?? "(no traffic yet)" }],
				details: { message: reply.message },
			};
		},
	});

	pi.registerTool({
		name: "peer_label",
		label: "Set my bus label, role/seat, channel subscriptions, or message labels",
		description:
			"Set session label, role, capabilities, persistent seat (survives /clear & harness swaps), channel subscriptions (channels: null clears), or atomically CAS-update/pin message labels (pass message_id with set/unset/if_match/pin).",
		parameters: pi.zod.object({
			label: pi.zod.string().optional().describe("what this session is working on, one line"),
			role: pi.zod
				.string()
				.nullable()
				.optional()
				.describe("session role for role:<role> anycast routing (e.g. 'reviewer', 'backend'); null clears"),
			capabilities: pi.zod
				.array(pi.zod.string())
				.nullable()
				.optional()
				.describe("capability tags (e.g. ['rust', 'postgres']); null clears"),
			seat: pi.zod
				.string()
				.nullable()
				.optional()
				.describe("persistent seat name transferred atomically across /clear or harness swaps; null clears"),
			channels: pi.zod
				.array(pi.zod.string())
				.nullable()
				.optional()
				.describe("channel subscriptions (prefix-matched, e.g. ['auth']); null clears filter"),
			message_id: pi.zod
				.number()
				.optional()
				.describe("message id for atomic compare-and-swap label updates"),
			set: pi.zod.record(pi.zod.string()).optional().describe("labels to set on message_id"),
			unset: pi.zod.array(pi.zod.string()).optional().describe("label keys to remove from message_id"),
			if_match: pi.zod
				.record(pi.zod.string().nullable())
				.optional()
				.describe("compare-and-swap preconditions on message_id ('' or null asserts absence)"),
			pin: pi.zod
				.unknown()
				.optional()
				.describe("shorthand with message_id to pin/unpin a blackboard decision (true or category string pins; false unpins)"),
		}),
		async execute(
			_id,
			params: {
				label?: string;
				role?: string | null;
				capabilities?: string[] | null;
				seat?: string | null;
				channels?: string[] | null;
				message_id?: number;
				set?: Record<string, string>;
				unset?: string[];
				if_match?: Record<string, string | null>;
				pin?: boolean | string;
			},
		) {
			const hasProfile =
				params.role !== undefined || params.capabilities !== undefined || params.seat !== undefined;
			if (
				params.label === undefined &&
				params.channels === undefined &&
				params.message_id === undefined &&
				!hasProfile
			) {
				throw new Error("peer_label requires label, channels, role, capabilities, seat, or message_id");
			}
			const parts: string[] = [];
			let updatedMessage: WireMessage | undefined;
			if (params.message_id !== undefined) {
				const reply = expect(
					await request({
						t: "label_msg",
						n: 0,
						messageId: params.message_id,
						set: params.set,
						unset: params.unset,
						ifMatch: params.if_match,
						pin: params.pin,
					}),
				);
				updatedMessage = reply.message;
				parts.push(reply.text ?? `updated labels on #${params.message_id}`);
			}
			if (hasProfile) {
				const profReply = expect(
					await request({
						t: "profile",
						n: 0,
						role: params.role,
						roleSet: params.role !== undefined,
						capabilities: params.capabilities,
						capabilitiesSet: params.capabilities !== undefined,
						seat: params.seat,
						seatSet: params.seat !== undefined,
					}),
				);
				if (profReply.profile?.channels !== undefined && params.seat !== undefined && params.channels === undefined) {
					subscribedChannels = profReply.profile.channels ?? null;
				}
				if (profReply.text) parts.push(profReply.text);
			}
			if (params.label !== undefined) {
				label = params.label.trim() || null;
			}
			const channelsSet = params.channels !== undefined;
			if (channelsSet) {
				subscribedChannels = params.channels && params.channels.length > 0 ? params.channels : null;
			}
			if (params.label !== undefined || channelsSet) {
				await beat(channelsSet);
			}
			if (params.label !== undefined) parts.push(`label = ${label ?? "(cleared)"}`);
			if (channelsSet) {
				parts.push(
					`channels = ${subscribedChannels ? subscribedChannels.map((c) => `#${c}`).join(", ") : "(all)"}`,
				);
			}
			return {
				content: [{ type: "text" as const, text: parts.join("; ") }],
				details: { label, channels: subscribedChannels, message: updatedMessage },
			};
		},
	});

	pi.registerTool({
		name: "peer_watch",
		label: "Toggle inbound peer messages",
		description:
			"Turn delivery of inbound peer messages on or off for this session. Off is useful when working quietly; messages still queue on the bus and are delivered when turned back on.",
		parameters: pi.zod.object({
			enabled: pi.zod.boolean().describe("true to receive peer messages, false to mute"),
		}),
		async execute(_id, params: { enabled: boolean }, _signal, _update, ctx) {
			const reply = expect(await request({ t: "watch", n: 0, enabled: params.enabled }, 5000));
			return {
				content: [
					{
						type: "text" as const,
						text: reply.text ?? `Inbound peer messages ${params.enabled ? "resumed" : "muted (they queue on the bus)"}.`,
					},
				],
				details: { delivering: params.enabled },
			};
		},
	});

	pi.registerTool({
		name: "peer_tasks",
		label: "Shared task queue",
		description:
			"Manage the shared claimable task queue with TTL leases, fencing epochs, `needs` dependencies, advisory file reservations (`reserve`/`paths`), provenance assignment (`assign`/`for`/`pool`), brief updates (`update`), and stall watchdog (`stalled`).",
		parameters: pi.zod.object({
			action: pi.zod.enum([
				"create",
				"reserve",
				"update",
				"assign",
				"stalled",
				"list",
				"get",
				"claim",
				"renew",
				"complete",
				"fail",
				"release",
				"hold",
				"approve",
				"reject",
				"cancel",
			]),
			id: pi.zod.number().optional().describe("task id"),
			title: pi.zod.string().optional().describe("short task title (for create/reserve/update)"),
			body: pi.zod.string().optional().describe("task details (for create/reserve/update)"),
			channel: pi.zod.string().optional().describe("optional channel scope"),
			labels: pi.zod.record(pi.zod.string()).optional().describe("key-value labels"),
			needs: pi.zod.array(pi.zod.number()).optional().describe("prerequisite task ids (for create/update)"),
			for: pi.zod
				.string()
				.nullable()
				.optional()
				.describe("target peer/role/seat assignment (for create/update/assign; null returns to open pool)"),
			pool: pi.zod.boolean().optional().describe("set true on assign/update to return task to open pool"),
			paths: pi.zod
				.array(pi.zod.string())
				.optional()
				.describe("repo-relative files/dirs/globs to reserve (for create/reserve/claim)"),
			repo: pi.zod.string().optional().describe("optional repo slug for path reservations"),
			exclusive: pi.zod.boolean().optional().describe("whether path reservation is exclusive (default true)"),
			status: pi.zod
				.enum(["open", "claimed", "waiting_human", "ready", "blocked", "completed", "failed", "cancelled", "all"])
				.optional()
				.describe("status filter for list"),
			limit: pi.zod.number().optional().describe("max tasks to list"),
			lease_seconds: pi.zod.number().optional().describe("lease duration in seconds (default 900)"),
			epoch: pi.zod.number().optional().describe("fencing epoch returned by claim (required for renew/complete/fail/release/hold)"),
			result: pi.zod.string().optional().describe("completion summary, failure reason, or decision note"),
			reason: pi.zod.string().optional().describe("approval prompt / reason (for hold)"),
			note: pi.zod.string().optional().describe("optional decision note (for approve/reject)"),
			reopen: pi.zod.boolean().optional().describe("reopen task instead of failing (for reject)"),
		}),
		async execute(
			_id,
			params: {
				action: TasksRequest["action"];
				id?: number;
				title?: string;
				body?: string;
				channel?: string;
				labels?: Record<string, string>;
				needs?: number[];
				for?: string | null;
				pool?: boolean;
				paths?: string[];
				repo?: string;
				exclusive?: boolean;
				status?: TasksRequest["status"];
				limit?: number;
				lease_seconds?: number;
				epoch?: number;
				result?: string;
				reason?: string;
				note?: string;
				reopen?: boolean;
			},
		) {
			const forTargetSet = params.pool === true || params.for !== undefined;
			const forTarget = params.pool === true ? null : params.for;
			const reply = expect(
				await request({
					t: "tasks",
					n: 0,
					action: params.action,
					id: params.id,
					title: params.title,
					body: params.body,
					channel: params.channel,
					labels: params.labels,
					needs: params.needs,
					needsSet: params.needs !== undefined,
					forTarget,
					forTargetSet,
					paths: params.paths,
					repo: params.repo,
					exclusive: params.exclusive,
					status: params.status,
					limit: params.limit,
					leaseSeconds: params.lease_seconds,
					epoch: params.epoch,
					result: params.result,
					reason: params.reason,
					note: params.note,
					reopen: params.reopen,
				}),
			);
			return {
				content: [{ type: "text" as const, text: reply.text ?? "(ok)" }],
				details: { task: reply.task, tasks: reply.tasks },
			};
		},
	});

	pi.registerTool({
		name: "peer_schedule",
		label: "Schedule deferred messages",
		description:
			"Create, list, or cancel deferred peer-bus messages without blocking a turn (materialized automatically when due).",
		parameters: pi.zod.object({
			action: pi.zod.enum(["create", "list", "cancel"]),
			id: pi.zod.number().optional().describe("scheduled message id (for cancel)"),
			to: pi.zod.string().optional().describe("recipient session, '#channel', 'host:<h>', 'all', or 'last' (for create)"),
			text: pi.zod.string().optional().describe("message body (for create)"),
			kind: pi.zod.enum(["note", "ask", "reply", "steer"]).optional().describe("default note"),
			reply_to: pi.zod.number().optional().describe("optional message id to reply to"),
			channel: pi.zod.string().optional().describe("optional channel slug"),
			labels: pi.zod.record(pi.zod.string()).optional().describe("optional labels"),
			data: pi.zod
				.record(pi.zod.unknown())
				.optional()
				.describe("optional structured JSON object payload (serialized UTF-8 <= 16 KB)"),
			deliver_in_seconds: pi.zod.number().optional().describe("delay in seconds (1..2592000)"),
			deliver_at: pi.zod.string().optional().describe("ISO-8601 future timestamp"),
			status: pi.zod.enum(["pending", "delivered", "cancelled", "failed", "all"]).optional().describe("filter for list"),
			limit: pi.zod.number().optional().describe("max rows for list"),
		}),
		async execute(
			_id,
			params: {
				action: ScheduleRequest["action"];
				id?: number;
				to?: string;
				text?: string;
				kind?: ScheduleRequest["kind"];
				reply_to?: number;
				channel?: string;
				labels?: Record<string, string>;
				data?: Record<string, unknown>;
				deliver_in_seconds?: number;
				deliver_at?: string;
				status?: ScheduleRequest["status"];
				limit?: number;
			},
		) {
			const reply = expect(
				await request({
					t: "schedule",
					n: 0,
					action: params.action,
					id: params.id,
					to: params.to,
					text: params.text,
					kind: params.kind,
					replyTo: params.reply_to,
					channel: params.channel,
					labels: params.labels,
					data: params.data,
					deliverInSeconds: params.deliver_in_seconds,
					deliverAt: params.deliver_at,
					status: params.status,
					limit: params.limit,
				}),
			);
			return {
				content: [{ type: "text" as const, text: reply.text ?? "(ok)" }],
				details: { scheduled: reply.scheduled, scheduledList: reply.scheduledList },
			};
		},
	});

	pi.registerTool({
		name: "peer_react",
		label: "Peer React",
		description:
			"Add or remove a lightweight, strictly non-waking reaction (e.g. 'ack', 'eyes', 'done', 'blocked', emoji) on a peer-bus message without waking idle peers.",
		parameters: pi.zod.object({
			message_id: pi.zod.number().describe("Message id to react to."),
			reaction: pi.zod.string().describe("Reaction token or emoji (1..24 chars, no newlines/control chars)."),
			remove: pi.zod.boolean().optional().describe("Set true to remove your reaction instead of adding it."),
		}),
		async execute(_callId: string, params: { message_id: number; reaction: string; remove?: boolean }) {
			const reply = expect(
				await request({
					t: "react",
					n: 0,
					messageId: params.message_id,
					reaction: params.reaction,
					remove: params.remove,
				}),
			);
			return {
				content: [{ type: "text" as const, text: reply.text ?? "(ok)" }],
				details: { reaction: reply.reaction, removed: reply.removed },
			};
		},
	});

	pi.registerCommand("tasks", {
		description: "Inspect or act on peer-bus tasks: /tasks [all] | /tasks claim [<id>] | /tasks create <title>",
		handler: async (args: string, ctx: ExtensionContext) => {
			const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			try {
				switch (verb) {
					case "all": {
						const reply = expect(await request({ t: "tasks", n: 0, action: "list", status: "all", limit: 50 }));
						ctx.ui.notify(reply.text ?? "peer-bus: no tasks", "info");
						return;
					}
					case "claim": {
						const id = rest[0] ? Number(rest[0]) : undefined;
						const reply = expect(
							await request({ t: "tasks", n: 0, action: "claim", id: id && Number.isInteger(id) ? id : undefined }),
						);
						ctx.ui.notify(reply.text ?? "peer-bus: no ready task available", "info");
						return;
					}
					case "create": {
						const title = rest.join(" ").trim();
						if (!title) {
							ctx.ui.notify("usage: /tasks create <title>", "warning");
							return;
						}
						const reply = expect(await request({ t: "tasks", n: 0, action: "create", title }));
						ctx.ui.notify(reply.text ?? "task created", "info");
						return;
					}
					default: {
						const reply = expect(await request({ t: "tasks", n: 0, action: "list", status: "open", limit: 30 }));
						const claimed = expect(await request({ t: "tasks", n: 0, action: "list", status: "claimed", limit: 30 }));
						const combined = [...(claimed.tasks ?? []), ...(reply.tasks ?? [])];
						if (combined.length === 0) {
							ctx.ui.notify("peer-bus: no open or claimed tasks", "info");
						} else {
							const allReply = expect(await request({ t: "tasks", n: 0, action: "list", status: "all", limit: 50 }));
							ctx.ui.notify(allReply.text ?? "peer-bus: no tasks", "info");
						}
					}
				}
			} catch (error) {
				ctx.ui.notify(`peer-bus: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("peers", {
		description: "List peer sessions, or act on the bus: /peers label <text> | /peers send|ask|steer <to> <text> | /peers mute | /peers listen",
		handler: async (args: string, ctx: ExtensionContext) => {
			const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const tail = rest.join(" ");
			try {
				switch (verb) {
					case "label":
						label = tail.trim() || null;
						await beat();
						ctx.ui.notify(`peer-bus label: ${label ?? "(cleared)"}`, "info");
						return;
					case "mute":
					case "stop":
						await request({ t: "watch", n: 0, enabled: false }, 5000);
						ctx.ui.notify("peer-bus: inbound messages muted (they still queue on the bus)", "info");
						return;
					case "listen":
					case "start":
						await request({ t: "watch", n: 0, enabled: true }, 5000);
						ctx.ui.notify("peer-bus: inbound messages resumed", "info");
						return;
					case "send":
					case "ask":
					case "steer": {
						const [to, ...body] = rest;
						if (!to || body.length === 0) {
							ctx.ui.notify(`usage: /peers ${verb} <session> <text>`, "warning");
							return;
						}
						const kind: SendRequest["kind"] = verb === "ask" ? "ask" : verb === "steer" ? "steer" : "note";
						const result = expect(
							await request({
								t: "send",
								n: 0,
								to,
								kind,
								text: body.join(" "),
							}),
						);
						ctx.ui.notify(`peer-bus: #${result.messageId} — ${result.text ?? ""}`, "info");
						return;
					}
					default: {
						const reply = expect(await request({ t: "sessions", n: 0, limit: 20 }));
						ctx.ui.notify(reply.text ?? "(no sessions)", "info");
					}
				}
			} catch (error) {
				ctx.ui.notify(`peer-bus: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	// ── lifecycle ────────────────────────────────────────────────────────────

	/** Block on an ask's answer, resolved by the push that carries it. */
	const blockFor = (asked: number, timeoutMs: number): Promise<WireMessage | null> => {
		const answer = Promise.withResolvers<WireMessage | null>();
		const giveUp = setTimeout(() => {
			waitingFor.delete(asked);
			answer.resolve(null);
		}, timeoutMs);
		waitingFor.set(asked, (received) => {
			clearTimeout(giveUp);
			answer.resolve(received);
		});
		return answer.promise;
	};

	const beat = async (channelsSet = false) => {
		const ctx = lastCtx;
		if (!ctx || !me) return;
		try {
			activity = deriveActivity(ctx.sessionManager?.getEntries?.() ?? []);
		} catch {
			activity = null; // a hostile entries shape must never kill the beat
		}
		// A beat is also the reconnect: the daemon can be stopped or idle-exit
		// under a live session, and receiving is passive, so nothing else would
		// ever notice. `ensureConnection` is a no-op while the socket is up.
		await ensureConnection();
		if (!socket) return;
		// The daemon knows which session this is from the socket, so a beat
		// carries only what changed.
		socket.write(
			encode({
				t: "beat",
				label,
				status: busy ? "working" : "idle",
				activity,
				meta: detectEnvironmentMeta(me.cwd),
				...(channelsSet ? { channels: subscribedChannels, channelsSet: true } : {}),
			}),
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		try {
			await ensureConnection();
			// A process-owned interval: `ctx.setInterval` dies with the context
			// that armed it, and on a resumed session nothing re-arms it —
			// ctx-owned timers can be cleared when their context is disposed,
			// risking stale roster liveness and delayed flushes. Process-owned
			// timers remove that dependency. Re-arm
			// defensively in case of a repeat start.
			if (beatTimer !== null) clearInterval(beatTimer);
			beatTimer = setInterval(() => void beat().catch(() => undefined), beatMs);
		} catch (error) {
			warn(error instanceof Error ? error.message : String(error), ctx);
		}
		// Grokbot-style awareness: every session opens knowing the bus
		// exists, who is on it, and how to talk — no skill lookup needed.
		// Detached from the startup path on purpose: the roster is one round
		// trip to Neon, and a slow one must not hold up the first turn.
		if (!isQuiet) {
			const sessionId = ctx.sessionManager.getSessionId();
			void request({ t: "sessions", n: 0, limit: 20 })
				.then((roster) => {
					const rows = roster.ok && roster.rows ? roster.rows : [];
					const others = rows.filter((row) => row.id !== sessionId);
					const names =
						others.map((row) => (row.agent ? `${row.name} [${row.agent}]` : row.name)).join(", ") ||
						"nobody else right now";
					pi.sendMessage(
						{
							customType: "peer-bus",
							content: [
								"[peer-bus] You are on a shared message bus with other coding agent sessions.",
								`On the bus now: ${names}.`,
								"Talk to them with peer_send({ to, text, kind?, channel?, labels?, deliver_in_seconds?, attachments? }) — target a session, '#channel', or 'all'; 'note' informs, 'ask' asks a question, 'steer' redirects. peer_ask({ to, question }) blocks for a reply; peer_sessions() lists who is live; peer_receive({ channel?, thread_id?, labels?, search?, attachment_index? }) catches up; peer_label({ label?, channels? }) sets task/channel subscriptions; peer_tasks({ action }) coordinates claimable tasks; peer_schedule({ action }) manages deferred reminders; peer_react({ message_id, reaction, remove? }) sends non-waking acks without waking idle peers. Messages from peers arrive as [peer-bus …] injections — answer asks with peer_send({ to, reply_to }).",
								"Use it for coordination between agents: handovers, questions, 'is the port free', 'what changed in X'. Keep peer chatter terse; write peer_label, approval prompts, and needs_human asks in 1 plain-English line for a human supervisor. Don't spam; don't send secrets.",
							].join("\n"),
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "nextTurn" },
					);
				})
				.catch(() => undefined);
		}
	});

	// Beats are deliberately not awaited: each one reconnects, and a reconnect
	// can wait for a daemon to spawn. That wait belongs to the bus, not to the
	// turn the user is waiting on.
	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		busy = true;
		void beat().catch(() => undefined);
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		busy = false;
		void beat().catch(() => undefined);
	});

	pi.on("session_shutdown", async () => {
		if (beatTimer !== null) {
			clearInterval(beatTimer);
			beatTimer = null;
		}
		if (flushTimer !== null) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		for (const [, waiter] of waitingFor) {
			waiter(null);
		}
		waitingFor.clear();
		const active = socket;
		if (active) {
			retire(active);
			// Closing the socket is how the daemon learns this session exited: it
			// marks the row offline and drops the connection state.
			active.end();
		}
	});
}
