import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDaemonEngine, type DaemonSocketLike } from "../src/daemon-engine.ts";
import { formatMessage } from "../src/format.ts";
import type { FromDaemon, PeerPush } from "../src/protocol.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
	type DbClient,
	type Identity,
	type ReactionRow,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const SCHEMA_SQL = fileURLToPath(new URL("../schema.sql", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-reactions-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makePeer(id: string, name: string): Identity {
	return { id, name, host: localHost(), agent: "omp", cwd: "/tmp", pid: process.pid };
}

for (const backend of ["sqlite", "md"] as const) {
	describe(`Non-Waking Reactions (${backend}, FR-22..FR-23)`, () => {
		async function makeStore(): Promise<{ store: BusStore; dir: string; path: string }> {
			const dir = makeTempDir(`peer-bus-rx-${backend}-`);
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const store = backend === "sqlite" ? new SqliteBusStore(path) : new MarkdownBusStore(path);
			await store.migrate();
			return { store, dir, path };
		}

		test("addReaction is idempotent, supports removeReaction, validates tokens, and rejects nonexistent messages", async () => {
			const { store } = await makeStore();
			try {
				const alice = makePeer("alice-1", "alice@h#1");
				const bob = makePeer("bob-1", "bob@h#2");
				await store.heartbeat(alice, { status: "idle" });
				await store.heartbeat(bob, { status: "idle" });

				const msg = await store.send(alice, "#dev", "note", "Shipped fix");

				// Idempotent add
				const r1 = await store.addReaction(msg.id, bob, "  ack  ");
				const r2 = await store.addReaction(msg.id, bob, "ack");
				expect(r1.reaction).toBe("ack");
				expect(r2.reaction).toBe("ack");
				await store.addReaction(msg.id, alice, "ack");
				await store.addReaction(msg.id, bob, "eyes");
				await store.addReaction(msg.id, alice, "👍");

				const map = await store.listReactions([msg.id]);
				const list = map[msg.id] ?? [];
				expect(list).toHaveLength(4);
				expect(list.filter((r) => r.reaction === "ack")).toHaveLength(2);

				// Format message renders `[reactions: ...]` cleanly & preserves backward compat when omitted
				const row = (await store.getMessage(msg.id))!;
				expect(formatMessage(row, alice.id)).not.toContain("[reactions:");
				const formatted = formatMessage(row, alice.id, { reactions: list });
				expect(formatted).toContain("[reactions: ack(2), eyes(1), 👍(1)]");

				// Validation failures
				await expect(store.addReaction(msg.id, bob, "")).rejects.toThrow(BusError);
				await expect(store.addReaction(msg.id, bob, "   ")).rejects.toThrow(BusError);
				await expect(store.addReaction(msg.id, bob, "x".repeat(25))).rejects.toThrow(BusError);
				await expect(store.addReaction(msg.id, bob, "ack\nboom")).rejects.toThrow(BusError);
				await expect(store.addReaction(msg.id, bob, "ack\x00")).rejects.toThrow(BusError);
				await expect(store.addReaction(msg.id, bob, "ack\x7f")).rejects.toThrow(BusError);
				await expect(store.addReaction(999999, bob, "ack")).rejects.toThrow(BusError);

				// Remove
				expect(await store.removeReaction(msg.id, bob.id, "eyes")).toBe(true);
				expect(await store.removeReaction(msg.id, bob.id, "eyes")).toBe(false);
				const after = (await store.listReactions([msg.id]))[msg.id] ?? [];
				expect(after).toHaveLength(3);
				expect(after.some((r) => r.reaction === "eyes")).toBe(false);

				// Markdown reactions file permissions = 0600
				if (store instanceof MarkdownBusStore) {
					expect(statSync(store.reactionsFile).mode & 0o777).toBe(0o600);
				}
			} finally {
				await store.close();
			}
		});

		test("pruneAll cascades / cleans up orphaned reactions when old messages are deleted", async () => {
			const { store, path } = await makeStore();
			try {
				const alice = makePeer("alice-p", "alice@h#p");
				await store.heartbeat(alice, { status: "idle" });
				const oldMsg = await store.send(alice, "all", "note", "old message");
				const newMsg = await store.send(alice, "all", "note", "new message");

				await store.addReaction(oldMsg.id, alice, "ack");
				await store.addReaction(oldMsg.id, { id: "bob-p", name: "bob@h#p" }, "done");
				await store.addReaction(newMsg.id, alice, "eyes");

				// Backdate oldMsg to 30 days ago
				const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
				if (backend === "sqlite") {
					// Backdate via a direct SQLite handle on the same file
					const sqlStore = store as unknown as {
						db: { prepare(sql: string): { run(...args: unknown[]): unknown } };
					};
					sqlStore.db.prepare("UPDATE messages SET ts = ?1 WHERE id = ?2").run(oldIso, oldMsg.id);
				} else {
					const content = readFileSync(path, "utf8");
					const updated = content.replace(
						new RegExp(`("id":${oldMsg.id},"ts":")[^"]+(")`),
						`$1${oldIso}$2`,
					);
					writeFileSync(path, updated, "utf8");
				}

				const report = await store.pruneAll(14);
				expect(report.messages).toBe(1);
				expect(report.reactions).toBe(2);

				const remaining = await store.listReactions([oldMsg.id, newMsg.id]);
				expect(remaining[oldMsg.id]).toBeUndefined();
				expect(remaining[newMsg.id]).toHaveLength(1);
			} finally {
				await store.close();
			}
		});
	});
}

describe("Reactions: Postgres mock, Daemon non-waking & DM isolation, CLI (FR-22..FR-23)", () => {
	test("Postgres schema.sql and PostgresBusStore upsert/delete/list reactions cleanly", async () => {
		const sql = readFileSync(SCHEMA_SQL, "utf8");
		expect(sql).toMatch(/create table if not exists bus\.reactions/i);
		expect(sql).toMatch(/references bus\.messages \(id\) on delete cascade/i);

		const reactions: ReactionRow[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
				const norm = query.replace(/\s+/g, " ").trim().toLowerCase();
				if (norm.startsWith("select id from bus.messages")) {
					return (params[0] === 42 ? [{ id: "42" }] : []) as T[];
				}
				if (norm.startsWith("insert into bus.reactions")) {
					const [mid, sid, sname, rx] = params as [number, string, string, string];
					const row: ReactionRow = {
						message_id: mid,
						session_id: sid,
						session_name: sname,
						reaction: rx,
						ts: "2026-01-01T00:00:00.000Z",
					};
					const idx = reactions.findIndex(
						(r) => r.message_id === mid && r.session_id === sid && r.reaction === rx,
					);
					if (idx >= 0) reactions[idx] = row;
					else reactions.push(row);
					return [row] as T[];
				}
				if (norm.startsWith("delete from bus.reactions")) {
					const [mid, sid, rx] = params as [number, string, string];
					const before = reactions.length;
					for (let i = reactions.length - 1; i >= 0; i--) {
						if (
							reactions[i]!.message_id === mid &&
							reactions[i]!.session_id === sid &&
							reactions[i]!.reaction === rx
						) {
							reactions.splice(i, 1);
						}
					}
					return (reactions.length < before ? [{ message_id: mid }] : []) as T[];
				}
				if (norm.startsWith("select message_id, session_id")) {
					const ids = new Set((JSON.parse(String(params[0])) as string[]).map(Number));
					return reactions.filter((r) => ids.has(r.message_id)) as T[];
				}
				return [] as T[];
			},
			async close() {},
		};

		const pg = new PostgresBusStore("postgres://mock/test", undefined, mockClient);
		await expect(pg.addReaction(999, { id: "a", name: "a" }, "ack")).rejects.toThrow(BusError);
		await pg.addReaction(42, { id: "a", name: "alice" }, "ack");
		await pg.addReaction(42, { id: "a", name: "alice" }, "ack"); // idempotent
		const listed = await pg.listReactions([42]);
		expect(listed[42]).toHaveLength(1);
		expect(await pg.removeReaction(42, "a", "ack")).toBe(true);
		expect(await pg.removeReaction(42, "a", "ack")).toBe(false);
	});

	test("daemon handleReact emits ZERO PeerPush frames and enforces DM isolation", async () => {
		const dir = makeTempDir("peer-bus-rx-daemon-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const engine = createDaemonEngine(store);

			const makeSock = () => {
				const frames: FromDaemon[] = [];
				const sock: DaemonSocketLike = {
					write(chunk: string) {
						for (const line of chunk.split("\n").filter(Boolean)) {
							frames.push(JSON.parse(line) as FromDaemon);
						}
						return true;
					},
					end() {},
					destroy() {},
				};
				return { sock, frames };
			};

			const a = makeSock();
			const b = makeSock();
			const c = makeSock();
			const host = localHost();

			const aHello = await engine.dispatchFrame(a.sock, null, {
				t: "hello",
				session: { id: "alice-d", name: "alice@h#1", host, agent: "omp" },
			});
			const bHello = await engine.dispatchFrame(b.sock, null, {
				t: "hello",
				session: { id: "bob-d", name: "bob@h#2", host, agent: "omp" },
			});
			const cHello = await engine.dispatchFrame(c.sock, null, {
				t: "hello",
				session: { id: "carol-d", name: "carol@h#3", host, agent: "omp" },
			});

			// Alice sends private DM to Bob
			await engine.dispatchFrame(a.sock, aHello.conn, {
				t: "send",
				n: 1,
				to: "bob@h#2",
				kind: "note",
				text: "secret dm",
			});
			const dmId = (a.frames.find((f) => f.t === "reply" && f.n === 1) as { messageId: number }).messageId;

			// Clear frames before reacting
			a.frames.length = 0;
			b.frames.length = 0;
			c.frames.length = 0;

			// Bob reacts to Alice's DM -> ZERO PeerPush frames to Alice (or anyone else), even after pump()!
			await engine.dispatchFrame(b.sock, bHello.conn, {
				t: "react",
				n: 2,
				messageId: dmId,
				reaction: "ack",
			});
			await engine.pump();

			const pushesToAlice = a.frames.filter((f): f is PeerPush => f.t === "msg");
			const pushesToCarol = c.frames.filter((f): f is PeerPush => f.t === "msg");
			expect(pushesToAlice).toHaveLength(0);
			expect(pushesToCarol).toHaveLength(0);
			expect(b.frames.some((f) => f.t === "reply" && f.n === 2 && f.ok && f.text?.includes("non-waking"))).toBe(true);

			// Bystander Carol cannot react to Alice<->Bob DM
			await engine.dispatchFrame(c.sock, cHello.conn, {
				t: "react",
				n: 3,
				messageId: dmId,
				reaction: "eyes",
			});
			const carolReply = c.frames.find((f) => f.t === "reply" && f.n === 3) as { ok: boolean; error?: string };
			expect(carolReply.ok).toBe(false);
			expect(carolReply.error).toContain(`#${dmId}`);

			// Inbox hydrates reactions
			await engine.dispatchFrame(a.sock, aHello.conn, { t: "inbox", n: 4, msgId: dmId });
			const inboxReply = a.frames.find((f) => f.t === "reply" && f.n === 4) as { ok: boolean; text?: string };
			expect(inboxReply.ok).toBe(true);
			expect(inboxReply.text).toContain("[reactions: ack(1)]");
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))("CLI react, inbox, and thread render reactions on dist/bus.js", async () => {
		const dir = makeTempDir("peer-bus-rx-cli-");
		const dbPath = join(dir, "bus.sqlite");
		const setupStore = new SqliteBusStore(dbPath);
		await setupStore.migrate();
		await setupStore.heartbeat(makePeer("carol-live", "carol"), { status: "idle", label: "reviewing" });
		await setupStore.close();

		const run = (args: string[]) =>
			spawnSync(process.execPath, [DIST_BUS_BIN, ...args, "--backend", "sqlite", "--path", dbPath], {
				encoding: "utf8",
			});

		const send = run(["send", "#dev", "deploy finished", "--name", "alice"]);
		expect(send.status).toBe(0);

		const r1 = run(["react", "1", "ack", "--name", "bob"]);
		expect(r1.status).toBe(0);
		expect(r1.stdout).toContain("reacted 'ack' on #1");

		const r2 = run(["react", "1", "eyes", "--as", "carol"]);
		expect(r2.status).toBe(0);

		const inbox = run(["inbox", "--name", "alice"]);
		expect(inbox.status).toBe(0);
		expect(inbox.stdout).toContain("[reactions: ack(1), eyes(1)]");

		const thread = run(["thread", "1"]);
		expect(thread.status).toBe(0);
		expect(thread.stdout).toContain("[reactions: ack(1), eyes(1)]");

		const rm = run(["react", "1", "eyes", "--remove", "--as", "carol"]);
		expect(rm.status).toBe(0);
		expect(rm.stdout).toContain("removed reaction 'eyes' from #1");

		const after = run(["thread", "1"]);
		expect(after.stdout).toContain("[reactions: ack(1)]");
		expect(after.stdout).not.toContain("eyes");
	});
});
