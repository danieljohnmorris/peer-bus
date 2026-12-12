import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandDef,
	ExtensionContext,
	ExtensionCustomMessage,
	ExtensionSendMessageOptions,
	ExtensionToolDef,
} from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { createDaemonEngine, type AttachedSession, type DaemonSocketLike } from "../src/daemon-engine.ts";
import peerBus, { type PeerBusSocketLike } from "../src/index.ts";
import { lineSplitter, type ToDaemon } from "../src/protocol.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-omp-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()!;
		await fn();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

interface RecordedMessage {
	message: ExtensionCustomMessage;
	options?: ExtensionSendMessageOptions;
}

function makeZodStub() {
	const chain = (): Record<string, unknown> => ({
		optional: () => chain(),
		nullable: () => chain(),
		describe: () => chain(),
		max: () => chain(),
	});
	return {
		object: () => chain(),
		string: () => chain(),
		number: () => chain(),
		boolean: () => chain(),
		array: () => chain(),
		record: () => chain(),
		unknown: () => chain(),
		enum: () => chain(),
	};
}

function createMockPi(sessionId: string, cwd: string) {
	const sent: RecordedMessage[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	const tools = new Map<string, ExtensionToolDef>();
	const commands = new Map<string, ExtensionCommandDef>();
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();

	const ctx: ExtensionContext = {
		cwd,
		model: { id: "claude-sonnet", provider: "anthropic" },
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
			getEntries: () => [],
		},
		ui: {
			notify: (message, level) => notifications.push({ message, level }),
		},
	};

	const pi: ExtensionAPI = {
		logger: {
			debug() {},
			info() {},
			warn() {},
			error() {},
		},
		zod: makeZodStub(),
		sendMessage(message, options) {
			sent.push({ message, options });
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};

	const emit = async (event: string, payload: unknown = {}) => {
		for (const fn of handlers.get(event) ?? []) {
			await fn(payload, ctx);
		}
	};

	return { pi, ctx, sent, notifications, tools, commands, emit };
}

class MemoryDuplex extends EventEmitter implements PeerBusSocketLike, DaemonSocketLike {
	destroyed = false;
	peer: MemoryDuplex | null = null;

	write(chunk: string): boolean {
		if (this.destroyed || !this.peer || this.peer.destroyed) return false;
		const buf = Buffer.from(chunk, "utf8");
		queueMicrotask(() => {
			if (this.peer && !this.peer.destroyed) this.peer.emit("data", buf);
		});
		return true;
	}

	end(): void {
		this.destroy();
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		const other = this.peer;
		queueMicrotask(() => {
			this.emit("close");
			if (other && !other.destroyed) other.destroy();
		});
	}
}

async function startTestDaemon(dbPath: string) {
	const store = new SqliteBusStore(dbPath);
	await store.migrate();
	const engine = createDaemonEngine(store);
	const serverSockets = new Set<MemoryDuplex>();

	const connectSocket = async (): Promise<PeerBusSocketLike> => {
		const client = new MemoryDuplex();
		const server = new MemoryDuplex();
		client.peer = server;
		server.peer = client;
		serverSockets.add(server);

		let handle: AttachedSession | null = null;
		const split = lineSplitter((line) => {
			let frame: ToDaemon;
			try {
				frame = JSON.parse(line) as ToDaemon;
			} catch {
				return;
			}
			void engine
				.dispatchFrame(server, handle, frame)
				.then((next) => {
					handle = next.conn;
					if (next.close) server.end();
				})
				.catch(() => undefined);
		});
		server.on("data", split);
		server.on("close", () => {
			serverSockets.delete(server);
			if (handle) {
				engine.detach(handle, server);
				handle = null;
			}
		});
		return client;
	};

	const stop = async () => {
		for (const sock of serverSockets) sock.destroy();
		await new Promise((r) => setTimeout(r, 10));
		await store.close();
	};
	cleanups.push(stop);
	return { store, engine, connectSocket, stop };
}

async function waitFor<T>(check: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("timed out waiting for condition");
}

describe("omp extension (src/index.ts) delivery modes & lifecycle", () => {
	test("delivers steer with deliverAs='steer' when busy and triggerTurn when idle", async () => {
		const dir = makeTempDir();
		const { connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const receiver = createMockPi("omp-recv-1", join(dir, "app"));
		const sender = createMockPi("omp-send-1", join(dir, "api"));
		peerBus(receiver.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(sender.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await receiver.emit("session_shutdown");
			await sender.emit("session_shutdown");
		});

		await receiver.emit("session_start");
		await sender.emit("session_start");
		await waitFor(() => receiver.sent.length >= 1);
		receiver.sent.length = 0;

		// 1. Busy receiver + incoming steer -> deliverAs: "steer", triggerTurn: true
		await receiver.emit("agent_start");
		const sendTool = sender.tools.get("peer_send")!;
		await sendTool.execute("c1", { to: "omp-recv-1", kind: "steer", text: "STOP — wrong branch" });

		const busySteer = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("STOP — wrong branch")));
		expect(busySteer.options).toEqual({ triggerTurn: true, deliverAs: "steer" });

		// 2. Idle receiver + incoming steer -> triggerTurn: true (no deliverAs)
		receiver.sent.length = 0;
		await receiver.emit("agent_end");
		await sendTool.execute("c2", { to: "omp-recv-1", kind: "steer", text: "Wake and switch branch" });

		const idleSteer = await waitFor(() =>
			receiver.sent.find((s) => s.message.content.includes("Wake and switch branch")),
		);
		expect(idleSteer.options).toEqual({ triggerTurn: true });
	});

	test("delivers ask with deliverAs='followUp' when busy and triggerTurn when idle", async () => {
		const dir = makeTempDir();
		const { connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const receiver = createMockPi("omp-recv-2", join(dir, "app"));
		const sender = createMockPi("omp-send-2", join(dir, "api"));
		peerBus(receiver.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(sender.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await receiver.emit("session_shutdown");
			await sender.emit("session_shutdown");
		});

		await receiver.emit("session_start");
		await sender.emit("session_start");
		await waitFor(() => receiver.sent.length >= 1);
		receiver.sent.length = 0;

		// 1. Busy receiver + incoming ask -> deliverAs: "followUp" (never interrupts mid-turn)
		await receiver.emit("agent_start");
		await sender.tools.get("peer_send")!.execute("c1", { to: "omp-recv-2", kind: "ask", text: "Is port 3001 free?" });

		const busyAsk = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("Is port 3001 free?")));
		expect(busyAsk.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		// 2. Idle receiver + incoming ask -> triggerTurn: true
		receiver.sent.length = 0;
		await receiver.emit("agent_end");
		await sender.tools.get("peer_send")!.execute("c2", { to: "omp-recv-2", kind: "ask", text: "Did tests pass?" });

		const idleAsk = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("Did tests pass?")));
		expect(idleAsk.options).toEqual({ triggerTurn: true });
	});

	test("delivers note with deliverAs='nextTurn' (zero wakeups when idle, zero interrupts when busy)", async () => {
		const dir = makeTempDir();
		const { connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const receiver = createMockPi("omp-recv-3", join(dir, "app"));
		const sender = createMockPi("omp-send-3", join(dir, "api"));
		peerBus(receiver.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(sender.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await receiver.emit("session_shutdown");
			await sender.emit("session_shutdown");
		});

		await receiver.emit("session_start");
		await sender.emit("session_start");
		await waitFor(() => receiver.sent.length >= 1);
		receiver.sent.length = 0;

		// Idle note
		await sender.tools.get("peer_send")!.execute("c1", { to: "omp-recv-3", kind: "note", text: "FYI build green" });
		const idleNote = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("FYI build green")));
		expect(idleNote.options).toEqual({ deliverAs: "nextTurn" });

		// Busy note
		receiver.sent.length = 0;
		await receiver.emit("agent_start");
		await sender.tools.get("peer_send")!.execute("c2", { to: "omp-recv-3", kind: "note", text: "FYI lint green" });
		const busyNote = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("FYI lint green")));
		expect(busyNote.options).toEqual({ deliverAs: "nextTurn" });
	});

	test("coalesces burst (note + ask + steer) into single injection where steer wins when busy", async () => {
		const dir = makeTempDir();
		const { connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const receiver = createMockPi("omp-recv-4", join(dir, "app"));
		const sender = createMockPi("omp-send-4", join(dir, "api"));
		peerBus(receiver.pi, { connectSocket, coalesceMs: 80, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(sender.pi, { connectSocket, coalesceMs: 80, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await receiver.emit("session_shutdown");
			await sender.emit("session_shutdown");
		});

		await receiver.emit("session_start");
		await sender.emit("session_start");
		await waitFor(() => receiver.sent.length >= 1);
		receiver.sent.length = 0;
		await receiver.emit("agent_start");

		const sendTool = sender.tools.get("peer_send")!;
		await sendTool.execute("b1", { to: "omp-recv-4", kind: "note", text: "burst-note" });
		await sendTool.execute("b2", { to: "omp-recv-4", kind: "ask", text: "burst-ask" });
		await sendTool.execute("b3", { to: "omp-recv-4", kind: "steer", text: "burst-steer" });

		const batch = await waitFor(() => receiver.sent.find((s) => s.message.content.includes("burst-steer")));
		expect(batch.message.content).toContain("burst-note");
		expect(batch.message.content).toContain("burst-ask");
		expect(batch.message.content).toContain("burst-steer");
		expect(batch.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
	});

	test("peer_ask blocks and resolves immediately with peer reply_to response", async () => {
		const dir = makeTempDir();
		const { connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const asker = createMockPi("omp-asker", join(dir, "web"));
		const responder = createMockPi("omp-resp", join(dir, "api"));
		peerBus(asker.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(responder.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await asker.emit("session_shutdown");
			await responder.emit("session_shutdown");
		});

		await asker.emit("session_start");
		await responder.emit("session_start");
		await waitFor(() => responder.sent.length >= 1);
		responder.sent.length = 0;

		const askPromise = asker.tools.get("peer_ask")!.execute("a1", {
			to: "omp-resp",
			question: "What port is Postgres on?",
			timeout_seconds: 15,
		});

		const received = await waitFor(() =>
			responder.sent.find((s) => s.message.content.includes("What port is Postgres on?")),
		);
		const match = received.message.content.match(/#(\d+)\s+ask/);
		expect(match).not.toBeNull();
		const askId = Number(match![1]);

		await responder.tools.get("peer_send")!.execute("r1", {
			to: "omp-asker",
			reply_to: askId,
			text: "Port 5432",
		});

		const answer = await askPromise;
		expect(answer.content[0]!.text).toContain("Port 5432");
	});

	test("/peers steer, ask, send, label, mute, and listen commands work end-to-end", async () => {
		const dir = makeTempDir();
		const { store, connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const a = createMockPi("omp-cmd-a", join(dir, "alpha"));
		const b = createMockPi("omp-cmd-b", join(dir, "beta"));
		peerBus(a.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(b.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await a.emit("session_shutdown");
			await b.emit("session_shutdown");
		});

		await a.emit("session_start");
		await b.emit("session_start");
		await waitFor(() => b.sent.length >= 1);
		b.sent.length = 0;
		await b.emit("agent_start");

		const peersCmd = a.commands.get("peers")!;
		await peersCmd.handler("steer omp-cmd-b Pivot to SQLite tests", a.ctx);
		const steerMsg = await waitFor(() => b.sent.find((s) => s.message.content.includes("Pivot to SQLite tests")));
		expect(steerMsg.options).toEqual({ triggerTurn: true, deliverAs: "steer" });

		await peersCmd.handler("ask omp-cmd-b Ready for merge?", a.ctx);
		const askMsg = await waitFor(() => b.sent.find((s) => s.message.content.includes("Ready for merge?")));
		expect(askMsg.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		await peersCmd.handler("send omp-cmd-b Just logging status", a.ctx);
		const noteMsg = await waitFor(() => b.sent.find((s) => s.message.content.includes("Just logging status")));
		expect(noteMsg.options).toEqual({ deliverAs: "nextTurn" });

		await peersCmd.handler("label auditing v1.5 tests", a.ctx);
		const sess = await waitFor(async () => {
			const row = (await store.findSessions("omp-cmd-a"))[0];
			return row?.label === "auditing v1.5 tests" ? row : undefined;
		});
		expect(sess.label).toBe("auditing v1.5 tests");

		// Mute and listen round-trip
		await b.commands.get("peers")!.handler("mute", b.ctx);
		expect(b.notifications.some((n) => n.message.includes("muted"))).toBe(true);
		await b.commands.get("peers")!.handler("listen", b.ctx);
		expect(b.notifications.some((n) => n.message.includes("resumed"))).toBe(true);
	});

	test("peer_label sets label and channel subscriptions independently", async () => {
		const dir = makeTempDir();
		const { store, connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const a = createMockPi("omp-lbl-a", join(dir, "svc"));
		peerBus(a.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await a.emit("session_shutdown");
		});
		await a.emit("session_start");

		const labelTool = a.tools.get("peer_label")!;
		await labelTool.execute("l1", { label: "working on auth" });
		await labelTool.execute("l2", { channels: ["auth", "releases"] });

		const row = await waitFor(async () => {
			const s = (await store.findSessions("omp-lbl-a"))[0];
			return s?.label === "working on auth" && s.channels?.length === 2 ? s : undefined;
		});
		expect(row.label).toBe("working on auth");
		expect(row.channels).toEqual(["auth", "releases"]);
	});

	test("session_shutdown resolves pending peer_ask waiters cleanly and marks session offline", async () => {
		const dir = makeTempDir();
		const { store, connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const asker = createMockPi("omp-shut-a", join(dir, "alpha"));
		const target = createMockPi("omp-shut-b", join(dir, "beta"));
		peerBus(asker.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(target.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await target.emit("session_shutdown");
		});

		await asker.emit("session_start");
		await target.emit("session_start");

		const askPromise = asker.tools.get("peer_ask")!.execute("s1", {
			to: "omp-shut-b",
			question: "Will this abort cleanly?",
			timeout_seconds: 60,
		});
		await new Promise((r) => setTimeout(r, 40));
		const t0 = Date.now();
		await asker.emit("session_shutdown");
		const result = await askPromise;
		expect(Date.now() - t0).toBeLessThan(2000);
		expect(result.content[0]!.text).toContain("No reply");

		const gone = await waitFor(async () => {
			const liveMatches = await store.findSessions("omp-shut-a");
			const st = await store.stats();
			return liveMatches.length === 0 && st.live === 1 ? st : undefined;
		});
		expect(gone.live).toBe(1);
	});

	test("quiet mode registers session on roster without injecting messages", async () => {
		const dir = makeTempDir();
		const { store, connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const quietPeer = createMockPi("omp-quiet", join(dir, "silent"));
		const sender = createMockPi("omp-loud", join(dir, "loud"));
		peerBus(quietPeer.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, quiet: true, autoSpawnDaemon: false });
		peerBus(sender.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await quietPeer.emit("session_shutdown");
			await sender.emit("session_shutdown");
		});

		await quietPeer.emit("session_start");
		await sender.emit("session_start");
		await sender.tools.get("peer_send")!.execute("q1", { to: "omp-quiet", kind: "steer", text: "Should stay queued" });
		await new Promise((r) => setTimeout(r, 120));

		expect(quietPeer.sent).toHaveLength(0);
		const row = (await store.findSessions("omp-quiet"))[0];
		expect(row?.id).toBe("omp-quiet");
	});

	test("CLI `peer-bus steer` sends steer, schedules with --in, and rejects conflicting --kind", () => {
		const dir = makeTempDir();
		const dbPath = join(dir, "cli-steer.sqlite");
		const busBin = resolve("dist/bus.js");

		const sent = spawnSync(
			process.execPath,
			[busBin, "steer", "all", "Abort migration now", "--channel", "ops", "--backend", "sqlite", "--path", dbPath],
			{ encoding: "utf8" },
		);
		expect(sent.status).toBe(0);
		expect(sent.stdout).toContain("steer ->");

		const sched = spawnSync(
			process.execPath,
			[
				busBin,
				"steer",
				"all",
				"Scheduled redirect",
				"--in",
				"10m",
				"--json",
				"--backend",
				"sqlite",
				"--path",
				dbPath,
			],
			{ encoding: "utf8" },
		);
		expect(sched.status).toBe(0);
		const parsed = JSON.parse(sched.stdout) as { kind: string; status: string };
		expect(parsed.kind).toBe("steer");
		expect(parsed.status).toBe("pending");

		const badKind = spawnSync(
			process.execPath,
			[busBin, "steer", "all", "Oops", "--kind", "note", "--backend", "sqlite", "--path", dbPath],
			{ encoding: "utf8" },
		);
		expect(badKind.status).not.toBe(0);
		expect(badKind.stderr).toContain("cannot be combined with --kind");
	});

	test("omp heartbeat skips boilerplate prompt headers and tiny follow-ups when deriving session activity", async () => {
		const dir = makeTempDir();
		const { store, engine, connectSocket } = await startTestDaemon(join(dir, "bus.sqlite"));

		const subagent = createMockPi("omp-subagent", join(dir, "earwig"));
		let subagentEntries: unknown[] = [
			{
				type: "message",
				message: {
					role: "user",
					content: "Complete assignment thoroughly:\nBuild unified Earwig navigation shell and test routes",
				},
			},
		];
		subagent.ctx.sessionManager.getEntries = () => subagentEntries;

		const interactive = createMockPi("omp-interactive", join(dir, "earwig"));
		let interactiveEntries: unknown[] = [
			{
				type: "message",
				message: { role: "user", content: "Refactor Postgres connection pool retry handling for Neon" },
			},
			{
				type: "message",
				message: { role: "user", content: "[Wait interrupted by message]" },
			},
			{
				type: "message",
				message: { role: "user", content: "try again" },
			},
			{
				type: "message",
				message: { role: "user", content: ".." },
			},
		];
		interactive.ctx.sessionManager.getEntries = () => interactiveEntries;

		peerBus(subagent.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		peerBus(interactive.pi, { connectSocket, coalesceMs: 15, beatMs: 60_000, autoSpawnDaemon: false });
		cleanups.push(async () => {
			await subagent.emit("session_shutdown");
			await interactive.emit("session_shutdown");
		});

		await subagent.emit("session_start");
		await interactive.emit("session_start");
		await subagent.emit("agent_start");
		await interactive.emit("agent_start");
		await new Promise((r) => setTimeout(r, 40));
		await engine.publishRegistry();

		const subRow = (await store.findSessions("omp-subagent"))[0];
		const intRow = (await store.findSessions("omp-interactive"))[0];
		expect(subRow?.activity).toBe("Build unified Earwig navigation shell and test routes");
		expect(intRow?.activity).toBe("Refactor Postgres connection pool retry handling for Neon");

		// If the session only has a short prompt, still fall back to it cleanly
		subagentEntries = [{ type: "message", message: { role: "user", content: "status" } }];
		await subagent.emit("agent_end");
		await new Promise((r) => setTimeout(r, 40));
		await engine.publishRegistry();
		const subRow2 = (await store.findSessions("omp-subagent"))[0];
		expect(subRow2?.activity).toBe("status");
	});
});
