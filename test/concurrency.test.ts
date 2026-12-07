/**
 * Concurrency & chaos stress suite across SQLite, Markdown, lock-free spool
 * directories, and real Postgres (`PEER_BUS_TEST_PG_URL` under Bun).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { drainSpoolMessages, enqueueSpoolMessages, type SpoolMessage } from "../src/spool.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
} from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-chaos-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const LOCAL_BACKENDS: Array<{ name: string; create: (dir: string) => BusStore }> = [
	{ name: "sqlite", create: (dir) => new SqliteBusStore(join(dir, "bus.sqlite")) },
	{ name: "md", create: (dir) => new MarkdownBusStore(join(dir, "bus-md")) },
];

describe("Local storage concurrency & chaos stress (SQLite & Markdown)", () => {
	for (const backend of LOCAL_BACKENDS) {
		test(`${backend.name}: 10-way claimTask contention yields strictly 1 winner and 0 false blocked dependents`, async () => {
			const dir = makeTempDir(`peer-bus-claim10-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const lead = { id: "lead", name: "lead@h#0" };
				const prereq = await store.createTask(lead, { title: "Prereq" });
				const claimedPrereq = (await store.claimTask(lead, { id: prereq.id }))!;
				await store.completeTask(prereq.id, claimedPrereq.epoch, lead, "ok");

				const target = await store.createTask(lead, { title: "Contested job", needs: [prereq.id] });

				const results = await Promise.all(
					Array.from({ length: 10 }, (_, i) =>
						store.claimTask({ id: `w-${i}`, name: `w${i}@h#${i}` }, { leaseSeconds: 120 }),
					),
				);
				const winners = results.filter((r) => r !== null);
				expect(winners).toHaveLength(1);
				expect(winners[0]!.id).toBe(target.id);
				expect(winners[0]!.epoch).toBe(1);
			} finally {
				await store.close();
			}
		});

		test(`${backend.name}: 10-way CAS updateMessageLabels with identical ifMatch yields strictly 1 winner and 9 conflicts`, async () => {
			const dir = makeTempDir(`peer-bus-cas10-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const lead = { id: "lead", name: "lead@h#0", host: localHost(), pid: process.pid };
				await store.heartbeat(lead);
				const msg = await store.send(lead, "#triage", "note", "race item", { labels: { status: "open" } });

				const settled = await Promise.allSettled(
					Array.from({ length: 10 }, (_, i) =>
						store.updateMessageLabels(msg.id, { id: `w-${i}`, name: `w${i}@h#${i}` }, {
							set: { status: "claimed", owner: `w-${i}` },
							ifMatch: { status: "open" },
						}),
					),
				);
				const ok = settled.filter((r) => r.status === "fulfilled");
				const conflicts = settled.filter(
					(r) => r.status === "rejected" && r.reason instanceof BusError && r.reason.code === "conflict",
				);
				expect(ok).toHaveLength(1);
				expect(conflicts).toHaveLength(9);

				const finalMsg = (await store.getMessage(msg.id))!;
				expect(finalMsg.labels?.status).toBe("claimed");
				expect(finalMsg.labels?.owner).toMatch(/^w-\d$/);
			} finally {
				await store.close();
			}
		});

		test(`${backend.name}: concurrent holdTask vs completeTask/renewTask and 2-way approveTask races are strictly epoch-fenced`, async () => {
			const dir = makeTempDir(`peer-bus-holdrace-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const worker = { id: "w-1", name: "worker@h#1" };
				const rev1 = { id: "r-1", name: "rev1@h#2", agent: "cli" };
				const rev2 = { id: "r-2", name: "rev2@h#3", agent: "cli" };

				// Race 1: holdTask vs completeTask on same epoch -> strictly 1 succeeds, 1 gets invalid_state or claim_lost
				const t1 = await store.createTask(worker, { title: "Race hold vs complete" });
				const c1 = (await store.claimTask(worker, { id: t1.id }))!;
				const r1 = await Promise.allSettled([
					store.holdTask(t1.id, c1.epoch, worker, "Need approval?"),
					store.completeTask(t1.id, c1.epoch, worker, "finished"),
				]);
				expect(r1.filter((x) => x.status === "fulfilled")).toHaveLength(1);
				expect(r1.filter((x) => x.status === "rejected")).toHaveLength(1);
				const rej1 = r1.find((x): x is PromiseRejectedResult => x.status === "rejected")!;
				expect(["invalid_state", "claim_lost"]).toContain((rej1.reason as BusError).code);

				// Race 2: 2 concurrent reviewers approving the same waiting_human task -> strictly 1 wins
				const t2 = await store.createTask(worker, { title: "Race 2-way approve" });
				const c2 = (await store.claimTask(worker, { id: t2.id }))!;
				await store.holdTask(t2.id, c2.epoch, worker, "Approve deploy?");
				const r2 = await Promise.allSettled([
					store.approveTask(t2.id, rev1, { note: "r1" }),
					store.approveTask(t2.id, rev2, { note: "r2" }),
				]);
				expect(r2.filter((x) => x.status === "fulfilled")).toHaveLength(1);
				const rej2 = r2.find((x): x is PromiseRejectedResult => x.status === "rejected")!;
				expect((rej2.reason as BusError).code).toBe("invalid_state");
			} finally {
				await store.close();
			}
		});
	}

	test("50-op concurrent lock-free spool directory write/drain stress drops 0 messages and produces 0 torn JSON", async () => {
		const dir = makeTempDir("peer-bus-spool50-");
		const totalMessages = 50;
		const consumed = new Set<number>();

		// Interleave 50 writers and 25 concurrent drainers across both steer and pending buckets
		const writers = Array.from({ length: totalMessages }, (_, idx) =>
			Promise.resolve().then(async () => {
				if (idx % 3 === 0) await new Promise((r) => setTimeout(r, idx % 5));
				const msg: SpoolMessage = {
					id: idx + 1,
					ts: new Date().toISOString(),
					kind: idx % 2 === 0 ? "steer" : "note",
					from_name: `peer-${idx}`,
					direct: true,
					text: `payload-${idx + 1}`,
				};
				enqueueSpoolMessages(dir, idx % 2 === 0 ? "steer" : "pending", "stress-session", [msg], 200);
			}),
		);
		const drainers = Array.from({ length: 25 }, (_, idx) =>
			Promise.resolve().then(async () => {
				await new Promise((r) => setTimeout(r, idx % 6));
				for (const m of drainSpoolMessages(dir, "steer", "stress-session")) consumed.add(m.id);
				for (const m of drainSpoolMessages(dir, "pending", "stress-session")) consumed.add(m.id);
			}),
		);

		await Promise.all([...writers, ...drainers]);
		// Final sweep after all writers finish
		for (const m of drainSpoolMessages(dir, "steer", "stress-session")) consumed.add(m.id);
		for (const m of drainSpoolMessages(dir, "pending", "stress-session")) consumed.add(m.id);

		expect(consumed.size).toBe(totalMessages);
		for (let id = 1; id <= totalMessages; id++) {
			expect(consumed.has(id)).toBe(true);
		}
	});
});

// ── Real Postgres Concurrency & Commit-Order Events Stress ──────────────────

const pgUrl = process.env.PEER_BUS_TEST_PG_URL?.trim();
const hasBunSql =
	typeof globalThis === "object" &&
	globalThis !== null &&
	"Bun" in globalThis &&
	typeof (globalThis as { Bun?: { SQL?: unknown } }).Bun?.SQL === "function";

const describeLivePgChaos = pgUrl && hasBunSql ? describe : describe.skip;

describeLivePgChaos("Real Postgres concurrency & commit-order events stress", () => {
	let store: PostgresBusStore;

	beforeAll(async () => {
		store = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 10 });
		await store.migrate();
	});

	beforeEach(async () => {
		const SQLCtor = (
			globalThis as unknown as {
				Bun: { SQL: new (url: string) => { unsafe(q: string): Promise<unknown>; close(): Promise<void> } };
			}
		).Bun.SQL;
		const admin = new SQLCtor(pgUrl!);
		try {
			await admin.unsafe(
				"TRUNCATE bus.events, bus.reactions, bus.scheduled_messages, bus.tasks, bus.cursors, bus.messages, bus.sessions RESTART IDENTITY CASCADE",
			);
		} finally {
			await admin.close();
		}
	});

	afterAll(async () => {
		await store?.close();
	});

	test("10 independent Postgres connections racing CAS updateMessageLabels & commit-order events produce 0 seq gaps", async () => {
		const lead = { id: "pg-lead", name: "lead@pg#0", host: "ci" };
		await store.heartbeat(lead);
		const msg = await store.send(lead, "#triage", "note", "pg cas race", { labels: { status: "open" } });

		const clients = Array.from(
			{ length: 10 },
			() => new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 }),
		);
		try {
			const settled = await Promise.allSettled(
				clients.map((c, i) =>
					c.updateMessageLabels(msg.id, { id: `pg-w-${i}`, name: `w${i}@pg#${i}` }, {
						set: { status: "claimed", owner: `pg-w-${i}` },
						ifMatch: { status: "open" },
					}),
				),
			);
			expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(
				settled.filter(
					(r) => r.status === "rejected" && r.reason instanceof BusError && r.reason.code === "conflict",
				),
			).toHaveLength(9);

			// 20 concurrent message sends across 10 independent connections while a tailer polls with sinceSeq
			const observedSeqs: number[] = [];
			let cursor = 0;
			let polling = true;
			const tailer = (async () => {
				while (polling) {
					const batch = await store.listEvents({ sinceSeq: cursor, limit: 100 });
					for (const ev of batch) {
						observedSeqs.push(ev.seq);
						cursor = Math.max(cursor, ev.seq);
					}
					await new Promise((r) => setTimeout(r, 10));
				}
				const finalBatch = await store.listEvents({ sinceSeq: cursor, limit: 500 });
				for (const ev of finalBatch) {
					observedSeqs.push(ev.seq);
					cursor = Math.max(cursor, ev.seq);
				}
			})();

			await Promise.all(
				clients.flatMap((c, i) => [
					c.send({ id: `pg-w-${i}`, name: `w${i}@pg#${i}` }, "#stress", "note", `msg-${i}-a`),
					c.send({ id: `pg-w-${i}`, name: `w${i}@pg#${i}` }, "#stress", "note", `msg-${i}-b`),
				]),
			);
			polling = false;
			await tailer;

			// Verify strictly increasing seq with ZERO skipped events compared to a full scan!
			const fullScan = await store.listEvents({ sinceSeq: 0, limit: 500 });
			expect(observedSeqs).toEqual(fullScan.map((e) => e.seq));
		} finally {
			await Promise.all(clients.map((c) => c.close()));
		}
	});
});
