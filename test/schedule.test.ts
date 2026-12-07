import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgySidecarTick } from "../src/agy.ts";
import { createDaemonEngine, type AttachedSession } from "../src/daemon-engine.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
	type DbClient,
	type PollOptions,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-sched-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function runScheduleSuite(label: string, factory: () => BusStore): void {
	describe(`${label} scheduled messages`, () => {
		test("cursor-skip regression: scheduled S1 materializes AFTER immediate M1 with fresh id > M1.id", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alice", host, pid: process.pid };
				const b = { id: "sess-b", name: "bob", host, pid: process.pid };
				await store.heartbeat(a);
				await store.heartbeat(b);
				await store.initCursor("r", b.id);

				const t0 = Date.now();
				const s1 = await store.scheduleMessage(a, {
					to: "bob",
					kind: "note",
					text: "deferred CI check",
					deliverInSeconds: 2,
					nowMs: t0,
				});
				expect(s1.status).toBe("pending");
				expect(s1.to_ref).toBe(b.id);

				// Immediate message M1 arrives and Bob polls (advancing cursor past M1)
				const m1 = await store.send(a, "bob", "note", "immediate ping");
				const firstPoll = await store.poll("r", b.id, 20, { nowMs: t0 + 500 });
				expect(firstPoll.map((m) => m.id)).toEqual([m1.id]);

				// At t0 + 2500ms, S1 matures with a fresh id > m1.id and is NOT skipped by Bob's cursor
				const secondPoll = await store.poll("r", b.id, 20, { nowMs: t0 + 2500 });
				expect(secondPoll).toHaveLength(1);
				expect(secondPoll[0]!.id).toBeGreaterThan(m1.id);
				expect(secondPoll[0]!.text).toBe("deferred CI check");
			} finally {
				await store.close();
			}
		});

		test("10-way concurrent materializeDue() delivers exactly once", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alice", host, pid: process.pid };
				const b = { id: "sess-b", name: "bob", host, pid: process.pid };
				await store.heartbeat(a);
				await store.heartbeat(b);

				const t0 = Date.now();
				await store.scheduleMessage(a, {
					to: "bob",
					kind: "ask",
					text: "exactly once check",
					deliverInSeconds: 5,
					nowMs: t0,
				});

				const batches = await Promise.all(
					Array.from({ length: 10 }, () => store.materializeDue(t0 + 6000)),
				);
				const allDelivered = batches.flat();
				expect(allDelivered).toHaveLength(1);
				expect(allDelivered[0]!.text).toBe("exactly once check");

				const recent = await store.recent(b.id, 20);
				expect(recent).toHaveLength(1);
				const scheds = await store.listScheduled({ status: "all" });
				expect(scheds).toHaveLength(1);
				expect(scheds[0]!.status).toBe("delivered");
				expect(scheds[0]!.delivered_message_id).toBe(allDelivered[0]!.id);
			} finally {
				await store.close();
			}
		});

		test("UTC canonicalization of offset --at, eager 'last' resolution, cancellation, validation, and pruneAll preservation", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alice", host, pid: process.pid };
				const b = { id: "sess-b", name: "bob", host, pid: process.pid };
				const c = { id: "sess-c", name: "charlie", host, pid: process.pid };
				await store.heartbeat(a);
				await store.heartbeat(b);
				await store.heartbeat(c);

				// Validation checks
				await expect(
					store.scheduleMessage(a, { to: "bob", text: "both", deliverInSeconds: 5, deliverAt: new Date(Date.now() + 5000).toISOString() }),
				).rejects.toThrow(BusError);
				await expect(store.scheduleMessage(a, { to: "bob", text: "none" })).rejects.toThrow(BusError);
				await expect(store.scheduleMessage(a, { to: "bob", text: "too short", deliverInSeconds: 0 })).rejects.toThrow(BusError);
				await expect(
					store.scheduleMessage(a, { to: "bob", text: "too long", deliverInSeconds: 31 * 86400 }),
				).rejects.toThrow(BusError);
				await expect(
					store.scheduleMessage(a, { to: "ghost-session", text: "fail fast", deliverInSeconds: 10 }),
				).rejects.toThrow(BusError);

				// Offset timestamp canonicalizes to UTC millisecond ISO
				const baseMs = Date.parse("2026-12-07T12:00:00.000Z");
				const offsetSched = await store.scheduleMessage(a, {
					to: "bob",
					text: "offset tz",
					deliverAt: "2026-12-07T08:00:00-05:00", // = 13:00:00.000Z
					nowMs: baseMs,
				});
				expect(offsetSched.deliver_at).toBe("2026-12-07T13:00:00.000Z");
				// Does NOT fire at 12:30Z, DOES fire at 13:00Z
				expect(await store.materializeDue(Date.parse("2026-12-07T12:30:00.000Z"))).toHaveLength(0);
				expect(await store.materializeDue(Date.parse("2026-12-07T13:00:00.000Z"))).toHaveLength(1);

				// Eager 'last' resolution: Bob talks to Alice -> Alice schedules to 'last' -> Charlie talks to Alice -> matures to Bob!
				await store.send(b, "alice", "note", "hi from bob");
				const now = Date.now();
				const eager = await store.scheduleMessage(a, {
					to: "last",
					text: "follow up for bob",
					deliverInSeconds: 5,
					nowMs: now,
				});
				expect(eager.to_ref).toBe(b.id);
				await store.send(c, "alice", "note", "hi from charlie");
				// Even if Bob goes offline before deliver_at, message delivers to Bob's session id
				await store.setStatus(b.id, "offline");
				const mat = await store.materializeDue(now + 6000);
				expect(mat).toHaveLength(1);
				expect(mat[0]!.to_id).toBe(b.id);

				// Cancel prevents materialization; pruneAll preserves pending future schedules
				const toCancel = await store.scheduleMessage(a, {
					to: "#ops",
					text: "cancel me",
					deliverInSeconds: 5,
					nowMs: now,
				});
				const cancelled = await store.cancelScheduled(toCancel.id, a);
				expect(cancelled.status).toBe("cancelled");
				expect(await store.materializeDue(now + 10_000)).toHaveLength(0);

				const futurePending = await store.scheduleMessage(a, {
					to: "#ops",
					text: "future reminder",
					deliverInSeconds: 3600,
					nowMs: now,
				});
				expect((await store.stats()).pending_scheduled).toBe(1);
				await store.pruneAll(0);
				const stillPending = await store.listScheduled({ status: "pending" });
				expect(stillPending.map((s) => s.id)).toEqual([futurePending.id]);
			} finally {
				await store.close();
			}
		});
	});
}

runScheduleSuite("SQLite", () => new SqliteBusStore(join(makeTempDir(), "bus.sqlite")));
runScheduleSuite("Markdown", () => new MarkdownBusStore(join(makeTempDir(), "md")));

describe("Postgres schedule mock, single-per-tick daemon/sidecar & CLI (FR-15..FR-17)", () => {
	test("Postgres mock DbClient uses FOR UPDATE SKIP LOCKED in materializeDue()", async () => {
		const queries: string[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/from bus\.scheduled_messages.*for update skip locked/i.test(norm)) {
					return [
						{
							id: "1",
							created_at: "2026-12-07T00:00:00.000Z",
							deliver_at: "2026-12-07T00:01:00.000Z",
							from_id: "pg-a",
							from_name: "alice",
							to_ref: "pg-b",
							kind: "note",
							text: "pg scheduled",
							reply_to: null,
							channel: null,
							labels: {},
							meta: {},
							status: "pending",
							delivered_message_id: null,
							error: null,
						} as T,
					];
				}
				if (/insert into bus\.messages/i.test(norm)) {
					return [
						{
							id: "42",
							ts: "2026-12-07T00:01:00.000Z",
							from_id: "pg-a",
							from_name: "alice",
							to_id: "pg-b",
							kind: "note",
							text: "pg scheduled",
							reply_to: null,
							channel: null,
							thread_id: null,
							labels: {},
							meta: { scheduled_id: 1 },
						} as T,
					];
				}
				return [] as T[];
			},
			async begin<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
				return await fn(mockClient);
			},
			async close() {},
		};
		const pg = new PostgresBusStore(undefined, undefined, mockClient);
		const delivered = await pg.materializeDue(Date.parse("2026-12-07T00:02:00.000Z"));
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.id).toBe(42);
		expect(queries.some((q) => /bus\.scheduled_messages.*for update skip locked/i.test(q))).toBe(true);
	});

	test("daemon.pump() and agy-sidecar invoke materializeDue() ONCE per tick (0 when idle) and wake due agy session", async () => {
		const dir = makeTempDir("peer-bus-tick-spy-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		const stateDir = join(dir, "state");
		const binDir = join(dir, "bin");
		const logPath = join(dir, "agentapi.log");
		mkdirSync(binDir, { recursive: true });
		const mockAgentApi = join(binDir, "agentapi");
		writeFileSync(mockAgentApi, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`, { mode: 0o755 });
		chmodSync(mockAgentApi, 0o755);

		try {
			await store.migrate();
			let matCalls = 0;
			const pollMatFlags: Array<boolean | undefined> = [];
			const origMat = store.materializeDue.bind(store);
			const origPoll = store.poll.bind(store);
			store.materializeDue = async (nowMs?: number) => {
				matCalls++;
				return await origMat(nowMs);
			};
			store.poll = async (reader: string, sessionId: string, limit?: number, options?: PollOptions) => {
				pollMatFlags.push(options?.materialize);
				return await origPoll(reader, sessionId, limit, options);
			};

			// 1. Daemon with 0 attached -> 0 materializeDue() calls
			const engine = createDaemonEngine(store);
			await engine.pump();
			expect(matCalls).toBe(0);

			// Attach 3 sessions -> 1 pump() calls materializeDue() ONCE and passes { materialize: false } to all 3 polls
			const mkSock = () => ({ write() {}, destroy() {}, end() {} });
			for (let i = 1; i <= 3; i++) {
				let conn: AttachedSession | null = null;
				conn = (
					await engine.dispatchFrame(mkSock(), conn, {
						t: "hello",
						session: { id: `omp-${i}`, name: `s${i}`, host: localHost(), agent: "omp", pid: process.pid },
					})
				).conn;
				expect(conn).not.toBeNull();
			}
			await engine.pump();
			expect(matCalls).toBe(1);
			expect(pollMatFlags).toEqual([false, false, false]);

			// 2. agy-sidecar tick with 2 local agy sessions -> 1 materializeDue() call and wakes target agy via agentapi!
			matCalls = 0;
			pollMatFlags.length = 0;
			const host = localHost();
			const agy1 = { id: "agy:11111111-aaaa", name: "p1@h#1111", host, agent: "agy", pid: process.pid };
			const agy2 = { id: "agy:22222222-bbbb", name: "p2@h#2222", host, agent: "agy", pid: process.pid };
			await store.heartbeat(agy1);
			await store.heartbeat(agy2);
			await store.initCursor("agy", agy1.id);
			await store.initCursor("agy", agy2.id);

			// Schedule due message 1s in past relative to now by scheduling at now-2s for +1s
			const schedBase = Date.now() - 2000;
			await store.scheduleMessage(
				{ id: "omp-1", name: "s1" },
				{ to: agy1.id, kind: "ask", text: "wake agy on schedule", deliverInSeconds: 1, nowMs: schedBase },
			);

			await runAgySidecarTick(store, mockAgentApi, host, stateDir, false);
			expect(matCalls).toBe(1);
			expect(pollMatFlags).toEqual([false, false]);
			expect(existsSync(logPath)).toBe(true);
			expect(readFileSync(logPath, "utf8")).toContain("wake agy on schedule");
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))("CLI schedule, send --in, scheduled list, and scheduled cancel work on dist/bus.js", () => {
		const dir = makeTempDir("peer-bus-cli-sched-");
		const dbPath = join(dir, "bus.sqlite");
		const base = [DIST_BUS_BIN, "--backend", "sqlite", "--path", dbPath];

		const r1 = spawnSync(
			process.execPath,
			[...base, "schedule", "#dev", "check CI", "--in", "5m", "--name", "alice", "--json"],
			{ encoding: "utf8" },
		);
		expect(r1.status).toBe(0);
		const s1 = JSON.parse(r1.stdout) as { id: number; status: string };
		expect(s1.status).toBe("pending");

		const r2 = spawnSync(
			process.execPath,
			[...base, "send", "#dev", "second reminder", "--in", "10m", "--name", "alice"],
			{ encoding: "utf8" },
		);
		expect(r2.status).toBe(0);
		expect(r2.stdout).toContain("scheduled #2");

		const listOut = spawnSync(process.execPath, [...base, "scheduled", "list", "--json"], { encoding: "utf8" });
		expect(listOut.status).toBe(0);
		expect((JSON.parse(listOut.stdout) as unknown[]).length).toBe(2);

		const cancelOut = spawnSync(process.execPath, [...base, "scheduled", "cancel", String(s1.id)], {
			encoding: "utf8",
		});
		expect(cancelOut.status).toBe(0);
		expect(cancelOut.stdout).toContain(`cancelled scheduled #${s1.id}`);

		const listAfter = spawnSync(process.execPath, [...base, "scheduled", "list", "--json"], { encoding: "utf8" });
		expect((JSON.parse(listAfter.stdout) as { id: number }[]).map((s) => s.id)).toEqual([2]);
	});
});
