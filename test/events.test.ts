import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { prepareAttachments } from "../src/attachments.ts";
import { createDaemonEngine, type AttachedSession, type DaemonSocketLike } from "../src/daemon-engine.ts";
import { formatMessage } from "../src/format.ts";
import { type FromDaemon } from "../src/protocol.ts";
import {
	MAX_MESSAGE_DATA_BYTES,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusEventRow,
	type BusStore,
	type DbClient,
} from "../src/store/index.ts";
import { createUiHandler } from "../src/ui.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const DIST_MCP_BIN = fileURLToPath(new URL("../dist/mcp.js", import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-events-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const BACKENDS: Array<{
	name: string;
	create: (dir: string) => BusStore;
}> = [
	{ name: "sqlite", create: (dir) => new SqliteBusStore(join(dir, "bus.sqlite")) },
	{ name: "md-dir", create: (dir) => new MarkdownBusStore(join(dir, "bus-dir")) },
	{ name: "md-single-file", create: (dir) => new MarkdownBusStore(join(dir, "team.md")) },
];

describe("Atomic CAS message labels & structured data parity (SQLite, MD dir, MD single-file)", () => {
	for (const backend of BACKENDS) {
		test(`${backend.name}: CAS match/conflict/absence, overlap, MAX_LABELS, and DM privacy`, async () => {
			const dir = makeTempDir(`peer-bus-cas-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const host = localHost();
				const alice = { id: "s-alice", name: "alice@h#1", host, agent: "claude-code", pid: process.pid };
				const bob = { id: "s-bob", name: "bob@h#2", host, agent: "codex", pid: process.pid };
				const charlie = { id: "s-charlie", name: "charlie@h#3", host, agent: "agy", pid: process.pid };
				await store.heartbeat(alice, { status: "idle" });
				await store.heartbeat(bob, { status: "idle" });
				await store.heartbeat(charlie, { status: "idle" });

				// Public channel message
				const sent = await store.send(alice, "#triage", "note", "Investigate bug #42", {
					labels: { status: "new" },
				});

				// Assert absence via "" and null
				const claimed = await store.updateMessageLabels(sent.id, bob, {
					set: { status: "claimed", owner: "bob" },
					ifMatch: { status: "new", owner: "" },
				});
				expect(claimed.labels).toEqual({ status: "claimed", owner: "bob" });

				// Stale CAS fails with conflict and leaves labels untouched
				await expect(
					store.updateMessageLabels(sent.id, charlie, {
						set: { status: "claimed", owner: "charlie" },
						ifMatch: { status: "new" },
					}),
				).rejects.toMatchObject({ code: "conflict" });
				expect((await store.getMessage(sent.id))?.labels).toEqual({ status: "claimed", owner: "bob" });

				// Absence condition fails when key exists (null and "")
				await expect(
					store.updateMessageLabels(sent.id, charlie, {
						set: { owner: "charlie" },
						ifMatch: { owner: null },
					}),
				).rejects.toMatchObject({ code: "conflict" });

				// Unset + set in one atomic mutation
				const resolved = await store.updateMessageLabels(sent.id, bob, {
					set: { status: "done" },
					unset: ["owner"],
					ifMatch: { status: "claimed", owner: "bob" },
				});
				expect(resolved.labels).toEqual({ status: "done" });

				// Overlap between set and unset -> validation_error
				await expect(
					store.updateMessageLabels(sent.id, bob, {
						set: { status: "x" },
						unset: ["status"],
					}),
				).rejects.toMatchObject({ code: "validation_error" });

				// Post-merge > 16 labels -> validation_error and labels unchanged
				const seventeen: Record<string, string> = {};
				for (let i = 1; i <= 16; i++) seventeen[`k${i}`] = `v${i}`;
				await expect(
					store.updateMessageLabels(sent.id, bob, { set: seventeen }),
				).rejects.toMatchObject({ code: "validation_error" });
				expect((await store.getMessage(sent.id))?.labels).toEqual({ status: "done" });

				// DM privacy: non-participant gets not_found; participants succeed
				const dm = await store.send(alice, bob.id, "note", "private triage item", {
					labels: { stage: "draft" },
				});
				await expect(
					store.updateMessageLabels(dm.id, charlie, { set: { stage: "pwned" } }),
				).rejects.toMatchObject({ code: "not_found" });
				const dmUpdated = await store.updateMessageLabels(dm.id, bob, {
					set: { stage: "reviewed" },
					ifMatch: { stage: "draft" },
				});
				expect(dmUpdated.labels).toEqual({ stage: "reviewed" });

				// Missing message -> not_found
				await expect(
					store.updateMessageLabels(999_999, alice, { set: { a: "b" } }),
				).rejects.toMatchObject({ code: "not_found" });
			} finally {
				await store.close();
			}
		});

		test(`${backend.name}: bounded structured data validation, formatting, and scheduled materialization`, async () => {
			const dir = makeTempDir(`peer-bus-data-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const alice = { id: "d-a", name: "alice@h#1", host: localHost(), pid: process.pid };
				const bob = { id: "d-b", name: "bob@h#2", host: localHost(), pid: process.pid };
				await store.heartbeat(alice);
				await store.heartbeat(bob);

				// Reject non-plain-object data
				await expect(
					store.send(alice, "#dev", "note", "bad array", {
						data: ["not", "object"] as unknown as Record<string, unknown>,
					}),
				).rejects.toMatchObject({ code: "validation_error" });
				await expect(
					store.send(alice, "#dev", "note", "bad string", {
						data: "oops" as unknown as Record<string, unknown>,
					}),
				).rejects.toMatchObject({ code: "validation_error" });

				// Reject > 16_384 UTF-8 bytes
				const oversized = { blob: "x".repeat(MAX_MESSAGE_DATA_BYTES) };
				await expect(
					store.send(alice, "#dev", "note", "too big", { data: oversized }),
				).rejects.toMatchObject({ code: "validation_error" });

				// Exact 16_384 bytes accepted
				const prefix = '{"v":"';
				const suffix = '"}';
				const exactData = { v: "a".repeat(MAX_MESSAGE_DATA_BYTES - Buffer.byteLength(prefix + suffix, "utf8")) };
				expect(Buffer.byteLength(JSON.stringify(exactData), "utf8")).toBe(MAX_MESSAGE_DATA_BYTES);
				const okExact = await store.send(alice, "#dev", "note", "exact limit", { data: exactData });
				expect((await store.getMessage(okExact.id))?.meta.data).toEqual(exactData);

				// Small structured payload formats cleanly
				const okSmall = await store.send(alice, "#dev", "note", "metrics ready", {
					data: { p99_ms: 42, ok: true },
				});
				const msg = (await store.getMessage(okSmall.id))!;
				expect(formatMessage(msg)).toContain("[data: {\"p99_ms\":42,\"ok\":true}]");

				// Scheduled message preserves data across materialization
				const now = Date.now();
				await store.scheduleMessage(alice, {
					to: bob.id,
					kind: "note",
					text: "deferred payload",
					deliverInSeconds: 5,
					data: { step: 2, retry: false },
					nowMs: now,
				});
				const materialized = await store.materializeDue(now + 10_000);
				expect(materialized).toHaveLength(1);
				expect(materialized[0]!.meta.data).toEqual({ step: 2, retry: false });
			} finally {
				await store.close();
			}
		});

		test(`${backend.name}: unified events log, monotonic seq, heartbeat suppression, data_base64 strip, DM privacy, and pruneAll`, async () => {
			const dir = makeTempDir(`peer-bus-evlog-${backend.name}-`);
			const store = backend.create(dir);
			try {
				await store.migrate();
				const host = localHost();
				const alice = { id: "e-a", name: "alice@h#1", host, agent: "claude-code", pid: process.pid };
				const bob = { id: "e-b", name: "bob@h#2", host, agent: "codex", pid: process.pid };
				const charlie = { id: "e-c", name: "charlie@h#3", host, agent: "agy", pid: process.pid };

				// Steady heartbeats MUST NOT spam events
				await store.heartbeat(alice, { status: "idle" });
				await store.heartbeat(alice, { status: "idle" });
				await store.heartbeat(alice);
				await store.heartbeat(alice, { status: "busy" });
				await store.setStatus(alice.id, "busy");
				await store.setStatus(alice.id, "idle");

				const statusEvs = await store.listEvents({ sinceSeq: 0, types: ["session.status_changed"] });
				expect(statusEvs.map((e) => e.payload.status)).toEqual(["idle", "busy", "idle"]);

				await store.heartbeat(bob, { status: "idle" });
				await store.heartbeat(charlie, { status: "idle" });

				// Message with attachment: data_base64 MUST be stripped from event payload
				const atts = prepareAttachments([{ text: "super secret attachment body", name: "note.txt" }]);
				const pubMsg = await store.send(alice, "#auth/api", "note", "public announcement", {
					labels: { kind: "info" },
					attachments: atts,
				});
				await store.updateMessageLabels(pubMsg.id, bob, { set: { reviewed: "yes" } });

				// DM between alice and bob
				const dmMsg = await store.send(alice, bob.id, "note", "private dm body");
				await store.updateMessageLabels(dmMsg.id, bob, { set: { seen: "1" } });

				// Full task lifecycle
				const t1 = await store.createTask(alice, { title: "Ship v1.5", channel: "auth/api" });
				const c1 = (await store.claimTask(bob, { id: t1.id }))!;
				await store.renewTask(t1.id, c1.epoch, bob, 600); // renew should NOT spam event log
				const h1 = await store.holdTask(t1.id, c1.epoch, bob, "Approve deploy?");
				const a1 = await store.approveTask(t1.id, alice, { note: "lgtm" });
				await store.completeTask(t1.id, a1.epoch, bob, "shipped");

				const t2 = await store.createTask(alice, { title: "Rollback test" });
				const c2 = (await store.claimTask(bob, { id: t2.id }))!;
				await store.releaseTask(t2.id, c2.epoch, bob);
				const c2b = (await store.claimTask(bob, { id: t2.id }))!;
				await store.holdTask(t2.id, c2b.epoch, bob, "Try risky?");
				await store.rejectTask(t2.id, alice, { note: "no", reopen: false });

				const t3 = await store.createTask(alice, { title: "Cancel me" });
				await store.cancelTask(t3.id, alice);
				await store.cancelTask(t3.id, alice); // idempotent cancel should not emit duplicate

				// Verify strictly monotonic seq
				const allForBob = await store.listEvents({ sinceSeq: 0, visibleToId: bob.id, limit: 500 });
				for (let i = 1; i < allForBob.length; i++) {
					expect(allForBob[i]!.seq).toBeGreaterThan(allForBob[i - 1]!.seq);
				}

				// Verify attachment data_base64 stripped
				const pubEv = allForBob.find((e) => e.type === "message.created" && e.entity_id === String(pubMsg.id))!;
				expect(pubEv).toBeDefined();
				expect(JSON.stringify(pubEv.payload)).not.toContain("data_base64");
				const evAtts = (pubEv.payload.meta as { attachments?: Array<Record<string, unknown>> })?.attachments;
				expect(evAtts?.[0]?.name).toBe("note.txt");
				expect(evAtts?.[0]?.data_base64).toBeUndefined();

				// Verify DM privacy: null viewer and charlie NEVER see DM created or labels_updated
				const anonEvents = await store.listEvents({ sinceSeq: 0, visibleToId: null, limit: 500 });
				expect(anonEvents.some((e) => e.type.startsWith("message.") && e.entity_id === String(dmMsg.id))).toBe(false);
				const charlieEvents = await store.listEvents({ sinceSeq: 0, visibleToId: charlie.id, limit: 500 });
				expect(charlieEvents.some((e) => e.type.startsWith("message.") && e.entity_id === String(dmMsg.id))).toBe(false);
				expect(
					allForBob.filter((e) => e.type.startsWith("message.") && e.entity_id === String(dmMsg.id)).map((e) => e.type),
				).toEqual(["message.created", "message.labels_updated"]);

				// Verify types category prefix + exact match + channel prefix filtering
				const taskHeld = await store.listEvents({ sinceSeq: 0, types: ["task.held"] });
				expect(taskHeld).toHaveLength(2);
				const authTaskEvs = await store.listEvents({ sinceSeq: 0, types: ["task"], channel: "auth" });
				expect(authTaskEvs.map((e) => e.type)).toEqual([
					"task.created",
					"task.claimed",
					"task.held",
					"task.approved",
					"task.completed",
				]);

				// Verify --since resumption
				const midSeq = allForBob[Math.floor(allForBob.length / 2)]!.seq;
				const tail = await store.listEvents({ sinceSeq: midSeq, visibleToId: bob.id, limit: 500 });
				expect(tail.every((e) => e.seq > midSeq)).toBe(true);
				expect(tail.length).toBe(allForBob.filter((e) => e.seq > midSeq).length);

				// Verify pruneAll(0) prunes aged events and seq NEVER regresses
				const beforePruneMax = await store.latestEventSeq();
				// Sleep 2ms so cutoff (now - 0 days) is strictly after existing event timestamps, or use negative days?
				// Use days = -1 (cutoff = tomorrow) to deterministically prune all existing events!
				const report = await store.pruneAll(-1);
				expect(report.events).toBeGreaterThan(0);
				const afterPrune = await store.listEvents({ sinceSeq: 0, visibleToId: bob.id });
				expect(afterPrune).toHaveLength(0);

				// Next event MUST have seq > beforePruneMax!
				await store.send(alice, "#auth", "note", "after prune");
				const newest = await store.listEvents({ sinceSeq: 0 });
				expect(newest).toHaveLength(1);
				expect(newest[0]!.seq).toBeGreaterThan(beforePruneMax);
			} finally {
				await store.close();
			}
		});
	}
});

describe("Upgrade fixtures (v1.4.x -> v1.5.0)", () => {
	test("pre-v1.5 SQLite database without events table migrates cleanly", async () => {
		const dir = makeTempDir("peer-bus-upgrade-sqlite-");
		const dbPath = join(dir, "legacy.sqlite");
		// Bootstrap a minimal v1.4.x DB without events table, then delete events table if created
		const initial = new SqliteBusStore(dbPath);
		await initial.migrate();
		(initial as unknown as { db: { exec(sql: string): void } }).db.exec("DROP TABLE events;");
		await initial.close();

		const upgraded = new SqliteBusStore(dbPath);
		try {
			await upgraded.migrate();
			await upgraded.send({ id: "u1", name: "u1@h#1" }, "#dev", "note", "post-upgrade");
			const evs = await upgraded.listEvents({ sinceSeq: 0 });
			expect(evs).toHaveLength(1);
			expect(evs[0]!.type).toBe("message.created");
		} finally {
			await upgraded.close();
		}
	});

	test("pre-v1.5 Markdown directory without events.jsonl or events.seq works seamlessly", async () => {
		const dir = makeTempDir("peer-bus-upgrade-md-");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "messages.md"), "# peer-bus messages\n\n", "utf8");
		writeFileSync(join(dir, "sessions.md"), "# peer-bus sessions\n\n", "utf8");
		writeFileSync(join(dir, "cursors.md"), "# peer-bus cursors\n\n", "utf8");

		const store = new MarkdownBusStore(dir);
		expect(await store.latestEventSeq()).toBe(0);
		expect(await store.listEvents({ sinceSeq: 0 })).toEqual([]);
		await store.send({ id: "u1", name: "u1@h#1" }, "#dev", "note", "hello legacy md");
		const evs = await store.listEvents({ sinceSeq: 0 });
		expect(evs).toHaveLength(1);
		expect(evs[0]!.seq).toBe(1);
		expect(existsSync(join(dir, "events.jsonl"))).toBe(true);
		expect(existsSync(join(dir, "events.seq"))).toBe(true);
	});
});

describe("Daemon, UI SSE, CLI, MCP, and Postgres mock integration for Slice 3", () => {
	test("daemon engine handles label_msg CAS and SendRequest.data", async () => {
		const dir = makeTempDir("peer-bus-daemon-s3-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const engine = createDaemonEngine(store);
			const frames: FromDaemon[] = [];
			const sock: DaemonSocketLike = {
				write(chunk: string) {
					for (const line of chunk.split("\n").filter(Boolean)) frames.push(JSON.parse(line) as FromDaemon);
				},
				destroy() {},
				end() {},
			};
			let conn: AttachedSession | null = null;
			conn = (
				await engine.dispatchFrame(sock, conn, {
					t: "hello",
					session: { id: "d1", name: "d1@h#1", host: localHost(), agent: "omp", pid: process.pid },
				})
			).conn;

			frames.length = 0;
			await engine.dispatchFrame(sock, conn, {
				t: "send",
				n: 1,
				to: "#ops",
				kind: "note",
				text: "deploy ready",
				labels: { state: "pending" },
				data: { sha: "abc123" },
			});
			const sendReply = frames.find((f) => f.t === "reply" && f.n === 1) as Extract<FromDaemon, { t: "reply" }>;
			expect(sendReply.ok).toBe(true);
			const msgId = sendReply.messageId!;

			frames.length = 0;
			await engine.dispatchFrame(sock, conn, {
				t: "label_msg",
				n: 2,
				messageId: msgId,
				set: { state: "deployed" },
				ifMatch: { state: "pending" },
			});
			const okCas = frames.find((f) => f.t === "reply" && f.n === 2) as Extract<FromDaemon, { t: "reply" }>;
			expect(okCas.ok).toBe(true);
			expect(okCas.message?.labels).toEqual({ state: "deployed" });
			expect(okCas.message?.data).toEqual({ sha: "abc123" });

			frames.length = 0;
			await engine.dispatchFrame(sock, conn, {
				t: "label_msg",
				n: 3,
				messageId: msgId,
				set: { state: "rolled-back" },
				ifMatch: { state: "pending" },
			});
			const badCas = frames.find((f) => f.t === "reply" && f.n === 3) as Extract<FromDaemon, { t: "reply" }>;
			expect(badCas.ok).toBe(false);
			expect(badCas.errorCode).toBe("conflict");
		} finally {
			await store.close();
		}
	});

	test("UI SSE revision hash updates when message labels change via CAS", async () => {
		const dir = makeTempDir("peer-bus-ui-cas-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const alice = { id: "u-a", name: "alice@h#1" };
			const sent = await store.send(alice, "#triage", "note", "triage me", { labels: { status: "new" } });
			const handler = createUiHandler(store, { pollIntervalMs: 40 });
			try {
				const sseReq = new EventEmitter() as unknown as Parameters<typeof handler.handleRequest>[0];
				sseReq.method = "GET";
				sseReq.url = "/api/events";
				sseReq.headers = { host: "127.0.0.1:4173" };
				const events: string[] = [];
				const sseRes = new EventEmitter() as unknown as {
					writeHead: () => unknown;
					write: (chunk: string | Buffer) => boolean;
					end: () => void;
				};
				sseRes.writeHead = () => sseRes;
				sseRes.write = (chunk) => {
					events.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
					return true;
				};
				sseRes.end = () => {};

				await handler.handleRequest(sseReq, sseRes as unknown as Parameters<typeof handler.handleRequest>[1]);
				expect(events.some((e) => e.includes("event: ready"))).toBe(true);
				expect(events.some((e) => e.includes("event: changed"))).toBe(false);

				await store.updateMessageLabels(sent.id, alice, { set: { status: "triaged" }, ifMatch: { status: "new" } });
				for (let i = 0; i < 30 && !events.some((e) => e.includes("event: changed")); i++) {
					await new Promise((r) => setTimeout(r, 30));
				}
				expect(events.some((e) => e.includes("event: changed"))).toBe(true);

				(sseReq as unknown as EventEmitter).emit("close");
			} finally {
				handler.close();
			}
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))(
		"CLI send --data, label-msg --if-label, and tail --json --since --types --once work cleanly",
		async () => {
			const dir = makeTempDir("peer-bus-cli-s3-");
			const dbPath = join(dir, "bus.sqlite");
			const base = [DIST_BUS_BIN, "--backend", "sqlite", "--path", dbPath];

			// Seed two sessions
			const store = new SqliteBusStore(dbPath);
			await store.migrate();
			const alice = { id: "cli-a", name: "alice@h#1", host: localHost(), pid: process.pid };
			const bob = { id: "cli-b", name: "bob@h#2", host: localHost(), pid: process.pid };
			await store.heartbeat(alice, { status: "idle" });
			await store.heartbeat(bob, { status: "idle" });
			await store.close();

			// 1. Send with --data
			const s1 = spawnSync(
				process.execPath,
				[...base, "send", "#triage", "alert triggered", "--as", "alice@h#1", "--label", "status=new", "--data", '{"code":503}'],
				{ encoding: "utf8" },
			);
			expect(s1.status).toBe(0);

			// 2. CAS label-msg with absence + match
			const l1 = spawnSync(
				process.execPath,
				[
					...base,
					"label-msg",
					"1",
					"status=triaged",
					"owner=bob",
					"--if-label",
					"status=new",
					"--if-label",
					"owner=",
					"--as",
					"bob@h#2",
					"--json",
				],
				{ encoding: "utf8" },
			);
			expect(l1.status).toBe(0);
			const updated = JSON.parse(l1.stdout) as { labels: Record<string, string>; meta: { data: Record<string, unknown> } };
			expect(updated.labels).toEqual({ status: "triaged", owner: "bob" });
			expect(updated.meta.data).toEqual({ code: 503 });

			// 3. Conflicting CAS exits non-zero
			const l2 = spawnSync(
				process.execPath,
				[...base, "label-msg", "1", "status=closed", "--if-label", "status=new", "--as", "alice@h#1"],
				{ encoding: "utf8" },
			);
			expect(l2.status).not.toBe(0);
			expect(l2.stderr).toMatch(/precondition failed/i);

			// 4. Send a private DM to bob
			const dm = spawnSync(
				process.execPath,
				[...base, "send", "bob@h#2", "top secret dm", "--as", "alice@h#1"],
				{ encoding: "utf8" },
			);
			expect(dm.status).toBe(0);

			// 5. tail --json --since 0 --once emits pure NDJSON with zero banner text and hides DMs without --as
			const tAnon = spawnSync(
				process.execPath,
				[...base, "tail", "--json", "--since", "0", "--once", "--types", "message"],
				{ encoding: "utf8" },
			);
			expect(tAnon.status).toBe(0);
			const anonLines = tAnon.stdout.trim().split("\n").filter(Boolean);
			expect(anonLines.length).toBe(2); // message.created (#1) + message.labels_updated (#1); DM hidden!
			const anonEvs = anonLines.map((l) => JSON.parse(l) as BusEventRow);
			expect(anonEvs.map((e) => e.type)).toEqual(["message.created", "message.labels_updated"]);

			// 6. tail --json --since 0 --once --as bob@h#2 sees the DM too
			const tBob = spawnSync(
				process.execPath,
				[...base, "tail", "--json", "--since", "0", "--once", "--types", "message", "--as", "bob@h#2"],
				{ encoding: "utf8" },
			);
			expect(tBob.status).toBe(0);
			const bobEvs = tBob.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as BusEventRow);
			expect(bobEvs.some((e) => e.payload.text === "top secret dm")).toBe(true);

			// 7. tail --json --once without --since starts at current max seq -> 0 lines
			const tHead = spawnSync(process.execPath, [...base, "tail", "--json", "--once"], { encoding: "utf8" });
			expect(tHead.status).toBe(0);
			expect(tHead.stdout.trim()).toBe("");
		},
	);

	test.skipIf(!existsSync(DIST_MCP_BIN))(
		"MCP exposes strictly 8 tools and supports peer_send data + peer_label CAS",
		async () => {
			const dir = makeTempDir("peer-bus-mcp-s3-");
			const dbPath = join(dir, "bus.sqlite");
			const proc = spawn(process.execPath, [DIST_MCP_BIN, "--backend", "sqlite", "--path", dbPath, "--name", "m1"], {
				stdio: ["pipe", "pipe", "pipe"],
			});
			let buf = "";
			const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
			proc.stdout.setEncoding("utf8");
			proc.stdout.on("data", (chunk: string) => {
				buf += chunk;
				let idx = buf.indexOf("\n");
				while (idx !== -1) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line) {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						const id = parsed.id as number | undefined;
						if (id !== undefined && waiters.has(id)) {
							const r = waiters.get(id)!;
							waiters.delete(id);
							r(parsed);
						}
					}
					idx = buf.indexOf("\n");
				}
			});
			let nextId = 1;
			const rpc = (method: string, params?: Record<string, unknown>) =>
				new Promise<Record<string, unknown>>((resolve) => {
					const id = nextId++;
					waiters.set(id, resolve);
					proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
				});

			try {
				await rpc("initialize", { protocolVersion: "2025-03-26" });
				const listed = await rpc("tools/list");
				const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
				expect(tools).toHaveLength(8);

				const sent = await rpc("tools/call", {
					name: "peer_send",
					arguments: { to: "#triage", text: "from mcp", labels: { stage: "open" }, data: { score: 99 } },
				});
				expect((sent.result as { isError?: boolean }).isError).not.toBe(true);

				const casOk = await rpc("tools/call", {
					name: "peer_label",
					arguments: { message_id: 1, set: { stage: "done" }, if_match: { stage: "open" } },
				});
				expect((casOk.result as { isError?: boolean }).isError).not.toBe(true);
				expect((casOk.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("stage=done");

				const casFail = await rpc("tools/call", {
					name: "peer_label",
					arguments: { message_id: 1, set: { stage: "bad" }, if_match: { stage: "open" } },
				});
				expect((casFail.result as { isError?: boolean }).isError).toBe(true);
			} finally {
				proc.stdin.end();
				await new Promise<void>((r) => {
					proc.once("exit", () => r());
					setTimeout(() => {
						proc.kill();
						r();
					}, 1500);
				});
			}
		},
	);

	test("PostgresBusStore emits single-CTE heartbeat SQL, pg_advisory_xact_lock events, FOR UPDATE CAS, and maps missing bus.events", async () => {
		const queries: string[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/select id, ts, from_id.*from bus\.messages where id = \$1 for update/i.test(norm)) {
					return [
						{
							id: 5,
							ts: "2026-12-07T00:00:00.000Z",
							from_id: "a",
							from_name: "alice",
							to_id: null,
							kind: "note",
							text: "hi",
							reply_to: null,
							channel: "dev",
							thread_id: 5,
							labels: { status: "open" },
							meta: {},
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
		queries.length = 0;
		await pg.heartbeat({ id: "p1", name: "p1@h#1", host: "h" }, { status: "idle" });
		// Strictly 1 query round-trip using single CTE!
		expect(queries).toHaveLength(1);
		expect(queries[0]).toMatch(/with prev as/i);
		expect(queries[0]).toMatch(/insert into bus\.events/i);
		expect(queries[0]).toMatch(/pg_advisory_xact_lock/i);

		queries.length = 0;
		const updated = await pg.updateMessageLabels(5, { id: "a", name: "alice" }, {
			set: { status: "done" },
			ifMatch: { status: "open" },
		});
		expect(updated.labels).toEqual({ status: "done" });
		expect(queries.some((q) => /for update/i.test(q))).toBe(true);
		expect(queries.some((q) => /pg_advisory_xact_lock/i.test(q))).toBe(true);
		expect(queries.some((q) => /insert into bus\.events/i.test(q))).toBe(true);

		queries.length = 0;
		await pg.pruneAll(14);
		expect(queries.some((q) => /delete from bus\.events/i.test(q))).toBe(true);

		const outdated = new PostgresBusStore(undefined, undefined, {
			async unsafe() {
				throw new Error('relation "bus.events" does not exist');
			},
			async close() {},
		});
		await expect(outdated.latestEventSeq()).rejects.toThrow(/peer-bus migrate/);
	});

	test("schema.sql defines bus.events table, indexes, and lock-free DO-guarded ALTER TABLE migrations", () => {
		const ddl = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
		expect(ddl).toMatch(/create table if not exists bus\.events/i);
		expect(ddl).toMatch(/events_ts_idx/i);
		expect(ddl).toMatch(/events_type_seq_idx/i);
		expect(ddl).not.toMatch(/alter table if exists/i);
		expect(ddl).toMatch(/information_schema\.columns/i);
	});

	test("PostgresBusStore.migrate skips DDL when schema is up-to-date and poll() uses FOR UPDATE + GREATEST()", async () => {
		const queries: string[] = [];
		const upToDateClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/from information_schema\.columns/i.test(norm)) {
					return [
						{ table_name: "sessions", column_name: "agent" },
						{ table_name: "messages", column_name: "channel" },
						{ table_name: "messages", column_name: "thread_id" },
						{ table_name: "messages", column_name: "labels" },
						{ table_name: "cursors", column_name: "last_id" },
						{ table_name: "tasks", column_name: "epoch" },
						{ table_name: "scheduled_messages", column_name: "deliver_at" },
						{ table_name: "reactions", column_name: "reaction" },
						{ table_name: "events", column_name: "seq" },
					] as T[];
				}
				if (/select last_id from bus\.cursors.*for update/i.test(norm)) {
					return [{ last_id: "1" }] as T[];
				}
				if (/from bus\.messages where id > \$1/i.test(norm)) {
					return [
						{
							id: 2,
							ts: "2026-12-19T00:00:00.000Z",
							from_id: "peer-1",
							from_name: "peer@h#1",
							to_id: "me",
							kind: "note",
							text: "hello",
							reply_to: null,
							channel: null,
							thread_id: 2,
							labels: {},
							meta: {},
						} as T,
					];
				}
				return [] as T[];
			},
			async begin<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
				return await fn(upToDateClient);
			},
			async close() {},
		};

		const pg = new PostgresBusStore(undefined, undefined, upToDateClient);
		await pg.migrate();
		// Zero DDL statements sent when schema is already up to date!
		expect(queries).toHaveLength(1);
		expect(queries[0]).toMatch(/information_schema\.columns/i);

		queries.length = 0;
		const polled = await pg.poll("agy", "me", 10, { materialize: false });
		expect(polled).toHaveLength(1);
		expect(queries.some((q) => /select last_id from bus\.cursors.*for update/i.test(q))).toBe(true);
		expect(queries.some((q) => /greatest\(bus\.cursors\.last_id, excluded\.last_id\)/i.test(q))).toBe(true);
	});
});
