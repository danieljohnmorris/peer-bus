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
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { createDaemonEngine, type AttachedSession } from "./daemon-engine.ts";
import { LOG_PATH, SOCKET_PATH, STATE_DIR, lineSplitter, type ToDaemon } from "./protocol.ts";
import { closeDb, getStore, sleep } from "./store/index.ts";

const bus = getStore();

const POLL_MS = clamp(Number(process.env.PEER_BUS_POLL_MS ?? process.env.OMP_PEER_BUS_POLL_MS ?? 2000), 500, 30000);
const REGISTRY_MS = clamp(
	Number(process.env.PEER_BUS_REGISTRY_MS ?? process.env.OMP_PEER_BUS_REGISTRY_MS ?? 15000),
	2000,
	300000,
);
const IDLE_EXIT_MS = clamp(
	Number(process.env.PEER_BUS_IDLE_EXIT_MS ?? process.env.OMP_PEER_BUS_IDLE_EXIT_MS ?? 900000),
	30000,
	86400000,
);
const SWEEP_MS = clamp(
	Number(process.env.PEER_BUS_SWEEP_MS ?? process.env.OMP_PEER_BUS_SWEEP_MS ?? 3600000),
	60000,
	86400000,
);
const CYCLE_WATCHDOG_MS = clamp(
	Number(process.env.PEER_BUS_WATCHDOG_MS ?? process.env.OMP_PEER_BUS_WATCHDOG_MS ?? 60000),
	5000,
	600000,
);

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

const engine = createDaemonEngine(bus, { log });

async function cycles(): Promise<void> {
	let tick = 0;
	const window = Math.max(1, Math.round(REGISTRY_MS / POLL_MS));
	let lastSweep = 0;
	let startedAt = 0;
	let inFlight = false;
	const watchdog = setInterval(() => {
		if (!inFlight || Date.now() - startedAt < CYCLE_WATCHDOG_MS) return;
		log(`cycle wedged for ${Math.round((Date.now() - startedAt) / 1000)}s — exiting; next beat respawns the daemon`);
		process.exit(1);
	}, 5000);
	for (;;) {
		await sleep(POLL_MS);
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
			if (engine.attached.size > 0) {
				await engine.pump();
				if (tick % window === 0) await engine.publishRegistry();
			} else if (Date.now() - engine.getLastEvent() > IDLE_EXIT_MS) {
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
	let conn: AttachedSession | null = null;
	let closed = false;
	// Serialize frames per socket so pipelined `hello` + follow-up frames never race
	let frameQueue: Promise<void> = Promise.resolve();
	socket.on(
		"data",
		lineSplitter((line) => {
			frameQueue = frameQueue
				.then(async () => {
					if (closed) return;
					let message: ToDaemon;
					try {
						message = JSON.parse(line) as ToDaemon;
					} catch {
						return;
					}
					const res = await engine.dispatchFrame(socket, conn, message);
					conn = res.conn;
					if (res.close) closed = true;
				})
				.catch((error) => {
					log(`socket frame error: ${error instanceof Error ? error.message : String(error)}`);
				});
		}),
	);
	socket.on("error", () => {
		closed = true;
		socket.destroy();
	});
	socket.on("close", () => {
		closed = true;
		frameQueue = frameQueue.finally(() => {
			engine.detach(conn, socket);
		});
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

async function startDetached(): Promise<number> {
	const child = spawn(process.execPath, [DAEMON_PATH, "serve"], { detached: true, stdio: "ignore" });
	child.unref();
	for (let attempt = 0; attempt < 50; attempt++) {
		await sleep(100);
		if (await probeDaemon()) return child.pid ?? lockOwner();
	}
	throw new Error(`daemon did not come up — see ${LOG_PATH}`);
}

async function stopRunning(): Promise<boolean> {
	const pid = lockOwner();
	if (!(await probeDaemon())) {
		rmSync(`${SOCKET_PATH}.lock`, { force: true });
		return false;
	}
	if (!(pid > 0)) throw new Error("daemon is answering but its lock holds no pid — kill it by hand");
	process.kill(pid, "SIGTERM");
	for (let attempt = 0; attempt < 50; attempt++) {
		await sleep(100);
		if (!(await probeDaemon())) return true;
	}
	throw new Error(`daemon pid ${pid} did not stop within 5s`);
}

const USAGE = [
	"peer-bus daemon — one per machine; native client sessions connect over a unix socket",
	"",
	"  bun src/daemon.ts start      start it in the background if it is not already up",
	"  bun src/daemon.ts stop       stop the running daemon",
	"  bun src/daemon.ts status     running? pid, socket, log",
	"  bun src/daemon.ts serve      run in the foreground (systemd, or watching the log)",
	"",
].join("\n");

async function main(): Promise<void> {
	const [first] = process.argv.slice(2);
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
