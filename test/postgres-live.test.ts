/**
 * Real Postgres integration test suite.
 *
 * Runs automatically in CI (against the `postgres:16-alpine` service container)
 * and locally whenever `PEER_BUS_TEST_PG_URL` is exported under Bun (`Bun.SQL`).
 * Cleanly skips under Node or when `PEER_BUS_TEST_PG_URL` is unset.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { PostgresBusStore } from "../src/store/postgres.ts";

const pgUrl = process.env.PEER_BUS_TEST_PG_URL?.trim();
const hasBunSql =
	typeof globalThis === "object" &&
	globalThis !== null &&
	"Bun" in globalThis &&
	typeof (globalThis as { Bun?: { SQL?: unknown } }).Bun?.SQL === "function";

const describeLivePg = pgUrl && hasBunSql ? describe : describe.skip;

describeLivePg("Real Postgres integration suite (PEER_BUS_TEST_PG_URL)", () => {
	let store: PostgresBusStore;

	beforeAll(async () => {
		store = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 10 });
		await store.migrate();
	});

	beforeEach(async () => {
		// Reset test tables between tests (dedicated CI/ephemeral test DB only)
		const SQLCtor = (globalThis as unknown as { Bun: { SQL: new (url: string) => { unsafe(q: string): Promise<unknown>; close(): Promise<void> } } }).Bun.SQL;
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

	test("sessions, channels, threads, labels, reactions, schedules, and stats round-trip on real Postgres", async () => {
		const alice = { id: "pg-alice", name: "alice@ci#1111", host: "ci", agent: "claude-code", cwd: "/tmp/a" };
		const bob = { id: "pg-bob", name: "bob@ci#2222", host: "ci", agent: "codex", cwd: "/tmp/b" };
		await store.heartbeat(alice, { status: "working", label: "building api" });
		await store.heartbeat(bob, { status: "idle", label: "reviewing" });
		await store.setSessionChannels(bob.id, ["auth"]);

		const sessions = await store.listSessions(20);
		expect(sessions.map((s) => s.id).sort()).toEqual(["pg-alice", "pg-bob"]);

		const root = await store.send(alice, "#auth/jwt", "ask", "Verify token expiry?", {
			labels: { kind: "review" },
		});
		const reply = await store.send(bob, "#auth/jwt", "reply", "Looks solid", { replyTo: root.id });
		const thread = await store.getThread(root.id);
		expect(thread.map((m) => m.id)).toEqual([root.id, reply.id]);

		// Non-waking reaction
		const rx = await store.addReaction(root.id, bob, "ack");
		expect(rx.reaction).toBe("ack");
		const rxMap = await store.listReactions([root.id]);
		expect(rxMap[root.id]?.length).toBe(1);

		// Scheduled message materialization
		const now = Date.now();
		const sched = await store.scheduleMessage(alice, {
			to: bob.id,
			kind: "note",
			text: "Check staging",
			deliverInSeconds: 10,
			nowMs: now,
		});
		expect(sched.status).toBe("pending");
		const materialized = await store.materializeDue(now + 15_000);
		expect(materialized).toHaveLength(1);
		expect(materialized[0]!.text).toBe("Check staging");

		const stats = await store.stats();
		expect(stats.sessions).toBe(2);
		expect(stats.messages).toBeGreaterThanOrEqual(3);
	});

	test("claimTask under 10 concurrent claimers locks only candidate rows (no double-claims, no false blocked)", async () => {
		const lead = { id: "pg-lead", name: "lead@ci#0001" };
		const dep = await store.createTask(lead, { title: "Prerequisite" });
		const depClaim = await store.claimTask(lead, { id: dep.id });
		expect(depClaim).not.toBeNull();
		await store.completeTask(dep.id, depClaim!.epoch, lead, "done");

		const target = await store.createTask(lead, { title: "Dependent task", needs: [dep.id] });
		const extra = await store.createTask(lead, { title: "Second ready task", needs: [dep.id] });

		// 10 independent concurrent PostgresBusStore instances competing for `target`
		const clients = Array.from({ length: 10 }, () => new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 }));
		try {
			const results = await Promise.allSettled(
				clients.map((c, idx) =>
					c.claimTask({ id: `worker-${idx}`, name: `w${idx}@ci#000${idx}` }, { id: target.id, leaseSeconds: 120 }),
				),
			);
			const winners = results.filter((r) => r.status === "fulfilled" && r.value !== null);
			expect(winners).toHaveLength(1);
		} finally {
			await Promise.all(clients.map((c) => c.close()));
		}

		// Verify `extra` is still immediately claimable (completed prerequisite was NOT hidden)
		const second = await store.claimTask({ id: "worker-extra", name: "extra@ci#9999" });
		expect(second?.id).toBe(extra.id);
	});

	test("human approval gates (hold -> waiting_human -> approve/reject) work atomically on real Postgres", async () => {
		const worker = { id: "pg-w", name: "w@ci#1", agent: "agy" };
		const reviewer = { id: "pg-rev", name: "rev@ci#2", agent: "cli" };
		const t = await store.createTask(worker, { title: "Drop legacy PG table" });
		const c = await store.claimTask(worker, { id: t.id });
		const held = await store.holdTask(t.id, c!.epoch, worker, "Approve DROP TABLE?");
		expect(held.status).toBe("waiting_human");
		expect(held.epoch).toBe(2);

		await expect(store.claimTask(reviewer, { id: t.id })).rejects.toMatchObject({ code: "invalid_state" });
		await expect(store.completeTask(t.id, held.epoch, worker, "nope")).rejects.toMatchObject({ code: "invalid_state" });
		await expect(store.approveTask(t.id, worker)).rejects.toMatchObject({ code: "permission_denied" });

		// 2 concurrent reviewers try to approve simultaneously -> strictly 1 succeeds, 1 gets invalid_state
		const c1 = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 });
		const c2 = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 });
		try {
			const settled = await Promise.allSettled([
				c1.approveTask(t.id, reviewer, { note: "r1" }),
				c2.approveTask(t.id, { id: "pg-rev-2", name: "rev2@ci#3", agent: "cli" }, { note: "r2" }),
			]);
			const ok = settled.filter((r) => r.status === "fulfilled");
			const err = settled.filter((r) => r.status === "rejected");
			expect(ok).toHaveLength(1);
			expect(err).toHaveLength(1);
		} finally {
			await Promise.all([c1.close(), c2.close()]);
		}
	});

	test("CAS message labels, structured data, single-CTE heartbeat transitions, and events stream work on real Postgres", async () => {
		const alice = { id: "pg-ev-a", name: "alice@ci#1", host: "ci", agent: "claude-code" };
		const bob = { id: "pg-ev-b", name: "bob@ci#2", host: "ci", agent: "codex" };
		const charlie = { id: "pg-ev-c", name: "charlie@ci#3", host: "ci", agent: "agy" };

		await store.heartbeat(alice, { status: "idle" });
		await store.heartbeat(alice, { status: "idle" });
		await store.heartbeat(alice); // steady beat -> 0 extra events
		await store.heartbeat(alice, { status: "busy" });
		await store.setStatus(alice.id, "busy"); // same status -> 0 extra events
		await store.setStatus(alice.id, "idle");

		const statusEvents = await store.listEvents({ sinceSeq: 0, types: ["session.status_changed"] });
		expect(statusEvents.map((e) => e.payload.status)).toEqual(["idle", "busy", "idle"]);

		await store.heartbeat(bob, { status: "idle" });
		const sent = await store.send(alice, "#triage", "note", "Investigate latency", {
			labels: { status: "open" },
			data: { severity: 2, endpoints: ["/v1/login"] },
		});
		const loaded = await store.getMessage(sent.id);
		expect(loaded?.meta.data).toEqual({ severity: 2, endpoints: ["/v1/login"] });

		// Atomic CAS label updates under contention
		const c1 = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 });
		const c2 = new PostgresBusStore(pgUrl, undefined, undefined, { maxConnections: 1 });
		try {
			const settled = await Promise.allSettled([
				c1.updateMessageLabels(sent.id, alice, { set: { status: "claimed", owner: "alice" }, ifMatch: { status: "open" } }),
				c2.updateMessageLabels(sent.id, bob, { set: { status: "claimed", owner: "bob" }, ifMatch: { status: "open" } }),
			]);
			expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(settled.filter((r) => r.status === "rejected")).toHaveLength(1);
		} finally {
			await Promise.all([c1.close(), c2.close()]);
		}

		// DM isolation in listEvents
		await store.send(alice, bob.id, "note", "secret pg dm");
		const publicEvents = await store.listEvents({ sinceSeq: 0, types: ["message"] });
		expect(publicEvents.some((e) => e.payload.text === "secret pg dm")).toBe(false);
		const charlieEvents = await store.listEvents({ sinceSeq: 0, types: ["message"], visibleToId: charlie.id });
		expect(charlieEvents.some((e) => e.payload.text === "secret pg dm")).toBe(false);
		const bobEvents = await store.listEvents({ sinceSeq: 0, types: ["message"], visibleToId: bob.id });
		expect(bobEvents.some((e) => e.payload.text === "secret pg dm")).toBe(true);

		const latest = await store.latestEventSeq();
		expect(latest).toBeGreaterThan(0);
	});
});
