import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDaemonEngine, type AttachedSession } from "../src/daemon-engine.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
	type DbClient,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const SCHEMA_SQL_PATH = fileURLToPath(new URL("../schema.sql", import.meta.url));
const require = createRequire(import.meta.url);

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-ch-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function runChannelStoreSuite(label: string, factory: () => BusStore): void {
	describe(`${label} channels, threads, labels & subscriptions`, () => {
		test("channel addressing, validation, multi-hop thread propagation, pruned root survival, and listChannels", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alice", host, pid: process.pid };
				const b = { id: "sess-b", name: "bob", host, pid: process.pid };
				await store.heartbeat(a);
				await store.heartbeat(b);

				// Reject malformed channel, conflicting #ch vs opts.channel, and nonexistent replyTo
				await expect(store.send(a, "#Bad//Slash", "note", "nope")).rejects.toThrow(BusError);
				await expect(
					store.send(a, "#auth", "note", "conflict", { channel: "billing" }),
				).rejects.toMatchObject({ code: "validation_error" });
				await expect(
					store.send(a, "all", "reply", "ghost", { replyTo: 999 }),
				).rejects.toMatchObject({ code: "validation_error" });

				// Root message in #auth/api with labels
				const m1 = await store.send(a, "#auth/api", "note", "Token refresh race found", {
					labels: { kind: "bug", prio: "p0" },
				});
				expect(m1.broadcast).toBe(true);
				const r1 = await store.getMessage(m1.id);
				expect(r1?.channel).toBe("auth/api");
				expect(r1?.thread_id).toBeNull();
				expect(r1?.labels).toEqual({ kind: "bug", prio: "p0" });

				// Reply #2 inherits channel and gets thread_id = m1.id
				const m2 = await store.send(b, "all", "reply", "Reproduced on staging", { replyTo: m1.id });
				const r2 = await store.getMessage(m2.id);
				expect(r2?.thread_id).toBe(m1.id);
				expect(r2?.channel).toBe("auth/api");

				// Reply #3 to #2 propagates root thread_id = m1.id
				const m3 = await store.send(a, "#auth/api", "reply", "Fix ready", { replyTo: m2.id });
				const r3 = await store.getMessage(m3.id);
				expect(r3?.thread_id).toBe(m1.id);
				expect(r3?.channel).toBe("auth/api");

				// getThread resolves from root or any descendant
				expect((await store.getThread(m1.id)).map((m) => m.id)).toEqual([m1.id, m2.id, m3.id]);
				expect((await store.getThread(m3.id)).map((m) => m.id)).toEqual([m1.id, m2.id, m3.id]);

				// Another channel
				await store.send(a, "channel:frontend", "note", "CSS updated", { labels: { kind: "ui" } });

				const channels = await store.listChannels();
				expect(channels.map((c) => c.channel)).toEqual(["frontend", "auth/api"]);
				expect(channels.find((c) => c.channel === "auth/api")?.count).toBe(3);

				// Filtering via recent()
				expect((await store.recent(b.id, 20, { channel: "auth" })).map((m) => m.id)).toEqual([m3.id, m2.id, m1.id]);
				expect((await store.recent(b.id, 20, { labels: { kind: "bug" } })).map((m) => m.id)).toEqual([m1.id]);
				expect((await store.recent(b.id, 20, { search: "STAGING" })).map((m) => m.id)).toEqual([m2.id]);
			} finally {
				await store.close();
			}
		});

		test("channel subscriptions filter send() recipients & poll(), preserve across heartbeat, and always deliver DMs + unchannelled all", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alice", host, pid: process.pid };
				const b = { id: "sess-b", name: "bob", host, pid: process.pid };
				const c = { id: "sess-c", name: "charlie", host, pid: process.pid };
				await store.heartbeat(a, { label: "coord" });
				await store.heartbeat(b, { label: "auth-dev" });
				await store.heartbeat(c, { label: "general" });

				await store.setSessionChannels(b.id, ["auth"]);
				// Subsequent heartbeat MUST preserve channels subscription (critical on Markdown!)
				await store.heartbeat(b, { status: "working" });
				const roster = await store.listSessions();
				expect(roster.find((s) => s.id === b.id)?.channels).toEqual(["auth"]);
				expect(roster.find((s) => s.id === b.id)?.label).toBe("auth-dev");

				await store.initCursor("r", b.id);
				await store.initCursor("r", c.id);

				// 1. #frontend -> excluded from B's recipients & poll, included for C (null subs)
				const fe = await store.send(a, "#frontend", "note", "frontend update");
				expect(fe.recipients.map((r) => r.id)).toEqual([c.id]);

				// 2. #auth/api -> prefix-matches B's ["auth"] subscription
				const auth = await store.send(a, "#auth/api", "note", "auth api update");
				expect(auth.recipients.map((r) => r.id).sort()).toEqual([b.id, c.id].sort());

				// 3. Unchannelled `all` -> always delivered to both B and C
				const globalBc = await store.send(a, "all", "note", "global announcement");
				expect(globalBc.recipients.map((r) => r.id).sort()).toEqual([b.id, c.id].sort());

				// 4. Direct DM -> always delivered to B even if tagged #frontend
				const dm = await store.send(a, "bob", "ask", "direct question", { channel: "frontend" });
				expect(dm.recipients.map((r) => r.id)).toEqual([b.id]);

				const bPolled = await store.poll("r", b.id, 20);
				expect(bPolled.map((m) => m.id)).toEqual([auth.id, globalBc.id, dm.id]);

				const cPolled = await store.poll("r", c.id, 20);
				expect(cPolled.map((m) => m.id)).toEqual([fe.id, auth.id, globalBc.id]);
			} finally {
				await store.close();
			}
		});
	});
}

runChannelStoreSuite("SQLite", () => new SqliteBusStore(join(makeTempDir(), "bus.sqlite")));
runChannelStoreSuite("Markdown", () => new MarkdownBusStore(join(makeTempDir(), "md")));

describe("v1.3.0 upgrade fixtures & pruned-root threads (FR-8, FR-10)", () => {
	test("SQLite upgrades authentic v1.3.0 database cleanly (tables -> ALTER -> indexes) and survives pruned thread root", async () => {
		const dir = makeTempDir("peer-bus-v130-sqlite-");
		const dbPath = join(dir, "legacy.sqlite");

		// Build a genuine v1.3.0 schema (no channel, thread_id, labels, tasks)
		const openRaw = () => {
			if ("Bun" in globalThis) {
				const { Database } = require("bun:sqlite") as { Database: new (p: string) => { exec(s: string): void; close(): void } };
				return new Database(dbPath);
			}
			const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
			return new DatabaseSync(dbPath);
		};
		const rawDb = openRaw();
		rawDb.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, cwd TEXT, model TEXT,
				label TEXT, activity TEXT, status TEXT NOT NULL DEFAULT 'idle', pid INTEGER, version TEXT,
				started_at TEXT NOT NULL, last_seen TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
			);
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, from_id TEXT NOT NULL,
				from_name TEXT NOT NULL, to_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
				reply_to INTEGER, meta TEXT NOT NULL DEFAULT '{}'
			);
			CREATE TABLE cursors (
				reader TEXT NOT NULL, session_id TEXT NOT NULL, last_id INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL, PRIMARY KEY (reader, session_id)
			);
			INSERT INTO messages (ts, from_id, from_name, to_id, kind, text, reply_to, meta)
			VALUES ('2025-01-01T00:00:00.000Z', 'old-a', 'old-alice', NULL, 'note', 'legacy v1.3.0 root', NULL, '{}');
		`);
		rawDb.close();

		const store = new SqliteBusStore(dbPath);
		try {
			await store.migrate();
			const legacy = await store.getMessage(1);
			expect(legacy?.text).toBe("legacy v1.3.0 root");
			expect(legacy?.channel).toBeNull();
			expect(legacy?.thread_id).toBeNull();
			expect(legacy?.labels).toEqual({});

			// Reply to old message, then prune the 2025 root -> thread still survives via thread_id=1!
			const r2 = await store.send({ id: "b", name: "bob" }, "#ops", "reply", "recent reply 1", { replyTo: 1 });
			const r3 = await store.send({ id: "a", name: "alice" }, "#ops", "reply", "recent reply 2", { replyTo: r2.id });
			const pruned = await store.prune(14);
			expect(pruned).toBe(1);
			expect(await store.getMessage(1)).toBeNull();
			expect((await store.getThread(r3.id)).map((m) => m.id)).toEqual([r2.id, r3.id]);
		} finally {
			await store.close();
		}
	});

	test("Markdown upgrades authentic v1.3.0 directory without channel/thread_id/labels/tasks.md", async () => {
		const dir = makeTempDir("peer-bus-v130-md-");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "messages.md"),
			[
				"# peer-bus messages",
				"",
				"## #1 | 2026-12-01T00:00:00.000Z | note | legacy-a -> all",
				'<!-- bus:{"id":1,"ts":"2026-12-01T00:00:00.000Z","from_id":"legacy-a","from_name":"legacy-a","to_id":null,"kind":"note","reply_to":null,"meta":{}} -->',
				"",
				"hello from v1.3.0",
				"",
				"<!-- /bus -->",
				"",
			].join("\n"),
		);
		writeFileSync(join(dir, "sessions.md"), "# peer-bus sessions\n\n");
		writeFileSync(join(dir, "cursors.md"), "# peer-bus cursors\n\n");

		const store = new MarkdownBusStore(dir);
		try {
			await store.migrate();
			const legacy = await store.getMessage(1);
			expect(legacy?.text).toBe("hello from v1.3.0");
			expect(legacy?.channel).toBeNull();
			expect(legacy?.thread_id).toBeNull();
			expect(legacy?.labels).toEqual({});
			const sent = await store.send({ id: "b", name: "bob" }, "#dev", "reply", "upgraded reply", {
				replyTo: 1,
				labels: { kind: "note" },
			});
			expect((await store.getThread(sent.id)).map((m) => m.id)).toEqual([1, sent.id]);
		} finally {
			await store.close();
		}
	});

	test("Postgres schema.sql defines thread_id without ON DELETE SET NULL and mock DbClient supports subscriptions & channels", async () => {
		const ddl = readFileSync(SCHEMA_SQL_PATH, "utf8");
		expect(ddl).toMatch(/thread_id\s+bigint\b/i);
		expect(ddl).not.toMatch(/thread_id\s+bigint\s+references/i);

		const queries: string[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/group by channel/i.test(norm)) {
					return [{ channel: "auth/api", count: "2", last_ts: "2026-12-07T00:00:00.000Z", last_id: "5" } as T];
				}
				return [] as T[];
			},
			async close() {},
		};
		const pg = new PostgresBusStore(undefined, undefined, mockClient);
		await pg.setSessionChannels("s1", ["auth"]);
		expect(queries.some((q) => /jsonb_set.*channels/i.test(q))).toBe(true);
		await pg.setSessionChannels("s1", null);
		expect(queries.some((q) => /meta - 'channels'/i.test(q))).toBe(true);
		const chs = await pg.listChannels();
		expect(chs).toEqual([{ channel: "auth/api", count: 2, last_ts: "2026-12-07T00:00:00.000Z", last_id: 5 }]);
	});
});

describe("Daemon instant-push channel filtering & DM thread isolation (FR-10, FR-11)", () => {
	test("daemon filters local instant pushes by channel subscription and enforces DM isolation on thread inbox", async () => {
		const dir = makeTempDir("peer-bus-daemon-ch-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const engine = createDaemonEngine(store);
			const makeMock = () => {
				const frames: Record<string, unknown>[] = [];
				return {
					frames,
					socket: {
						write(chunk: string) {
							for (const line of chunk.split("\n").filter(Boolean)) {
								frames.push(JSON.parse(line) as Record<string, unknown>);
							}
						},
						destroy() {},
						end() {},
					},
				};
			};

			const aSock = makeMock();
			const bSock = makeMock();
			const cSock = makeMock();
			let aConn: AttachedSession | null = null;
			let bConn: AttachedSession | null = null;
			let cConn: AttachedSession | null = null;

			aConn = (
				await engine.dispatchFrame(aSock.socket, aConn, {
					t: "hello",
					session: { id: "omp-a", name: "alice", host: "h", agent: "omp", pid: process.pid },
				})
			).conn;
			bConn = (
				await engine.dispatchFrame(bSock.socket, bConn, {
					t: "hello",
					session: { id: "omp-b", name: "bob", host: "h", agent: "omp", pid: process.pid },
					label: "auth-work",
				})
			).conn;
			cConn = (
				await engine.dispatchFrame(cSock.socket, cConn, {
					t: "hello",
					session: { id: "omp-c", name: "charlie", host: "h", agent: "omp", pid: process.pid },
				})
			).conn;

			// Bob subscribes to ["auth"] via beat without wiping label
			await engine.dispatchFrame(bSock.socket, bConn, {
				t: "beat",
				channels: ["auth"],
				channelsSet: true,
			});
			expect(bConn?.label).toBe("auth-work");
			expect(bConn?.channels).toEqual(["auth"]);

			// Alice posts to #frontend -> Bob must NOT receive instant push; Charlie DOES
			await engine.dispatchFrame(aSock.socket, aConn, {
				t: "send",
				n: 1,
				to: "#frontend",
				kind: "note",
				text: "css tweak",
			});
			expect(bSock.frames.filter((f) => f.t === "msg")).toHaveLength(0);
			expect(cSock.frames.filter((f) => f.t === "msg")).toHaveLength(1);

			// Alice posts to #auth/api -> Bob DOES receive instant push
			await engine.dispatchFrame(aSock.socket, aConn, {
				t: "send",
				n: 2,
				to: "#auth/api",
				kind: "note",
				text: "oauth fix",
			});
			expect(bSock.frames.filter((f) => f.t === "msg")).toHaveLength(1);

			// Alice sends private DM to Bob; Charlie tries to read thread via inbox(threadId) -> rejected!
			await engine.dispatchFrame(aSock.socket, aConn, {
				t: "send",
				n: 3,
				to: "bob",
				kind: "note",
				text: "secret dm",
			});
			const dmReply = aSock.frames.find((f) => f.t === "reply" && f.n === 3) as { messageId: number };
			await engine.dispatchFrame(cSock.socket, cConn, {
				t: "inbox",
				n: 10,
				threadId: dmReply.messageId,
			});
			const cRes = cSock.frames.find((f) => f.t === "reply" && f.n === 10) as { ok: boolean; error?: string };
			expect(cRes.ok).toBe(false);
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))("CLI channels, thread, subscribe, reply, and inbox filters work on dist/bus.js", () => {
		const dir = makeTempDir("peer-bus-cli-ch-");
		const dbPath = join(dir, "bus.sqlite");
		const base = [DIST_BUS_BIN, "--backend", "sqlite", "--path", dbPath];

		const s1 = spawnSync(
			process.execPath,
			[...base, "send", "#auth/api", "root post", "--label", "kind=bug", "--name", "alice"],
			{ encoding: "utf8" },
		);
		expect(s1.status).toBe(0);
		expect(s1.stdout).toContain("sent #1");

		// CLI reply to channel broadcast stays in #auth/api
		const s2 = spawnSync(process.execPath, [...base, "reply", "1", "channel reply", "--name", "bob"], {
			encoding: "utf8",
		});
		expect(s2.status).toBe(0);
		expect(s2.stdout).toContain("#auth/api");

		const chOut = spawnSync(process.execPath, [...base, "channels", "--json"], { encoding: "utf8" });
		expect(chOut.status).toBe(0);
		const chJson = JSON.parse(chOut.stdout) as { channel: string; count: number }[];
		expect(chJson).toHaveLength(1);
		expect(chJson[0]!.channel).toBe("auth/api");
		expect(chJson[0]!.count).toBe(2);

		const thOut = spawnSync(process.execPath, [...base, "thread", "2", "--json"], { encoding: "utf8" });
		expect(thOut.status).toBe(0);
		expect((JSON.parse(thOut.stdout) as { id: number }[]).map((m) => m.id)).toEqual([1, 2]);

		const inOut = spawnSync(
			process.execPath,
			[...base, "inbox", "--channel", "auth", "--label", "kind=bug", "--search", "ROOT"],
			{ encoding: "utf8" },
		);
		expect(inOut.status).toBe(0);
		expect(inOut.stdout).toContain("root post");
		expect(inOut.stdout).not.toContain("channel reply");
	});
});
