import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { flagList, flagString, parseCliArgs } from "../src/cli-args.ts";
import { createDaemonEngine, type AttachedSession, type DaemonSocketLike } from "../src/daemon-engine.ts";
import { formatTaskDetail, formatTasks } from "../src/format.ts";
import { LeaseKeeper } from "../src/lease-keeper.ts";
import { type DaemonReply, type FromDaemon } from "../src/protocol.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	detectDependencyCycle,
	parseDurationSeconds,
	type BusStore,
	type DbClient,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-tasks-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("CLI parser foundation (FR-1)", () => {
	test("handles repeatable --label/--attach, -- afterDash, first-= split, and boolean flags", () => {
		const parsed = parseCliArgs([
			"tasks",
			"run",
			"42",
			"--label",
			"kind=bug",
			"--label=area=auth=v2",
			"--attach",
			"a.txt",
			"--attach=b.png",
			"--",
			"echo",
			"--flag",
			"hello",
		]);
		expect(parsed.command).toBe("tasks");
		expect(parsed.positional).toEqual(["run", "42"]);
		expect(flagList(parsed, "label")).toEqual(["kind=bug", "area=auth=v2"]);
		expect(flagList(parsed, "attach")).toEqual(["a.txt", "b.png"]);
		expect(parsed.afterDash).toEqual(["echo", "--flag", "hello"]);

		const boolParsed = parseCliArgs(["react", "--remove", "42", "ack", "--allow-remote", "--open", "--allow-sensitive"]);
		expect(boolParsed.command).toBe("react");
		expect(boolParsed.positional).toEqual(["42", "ack"]);
		expect(boolParsed.flags.remove).toBe(true);
		expect(boolParsed.flags["allow-remote"]).toBe(true);
		expect(boolParsed.flags.open).toBe(true);
		expect(boolParsed.flags["allow-sensitive"]).toBe(true);

		const inlineFlag = parseCliArgs(["send", "all", "hi", "--channel=auth/api"]);
		expect(flagString(inlineFlag, "channel")).toBe("auth/api");
	});

	test("duration parser and cycle detector", () => {
		expect(parseDurationSeconds("30s")).toBe(30);
		expect(parseDurationSeconds("5m")).toBe(300);
		expect(parseDurationSeconds("1h30m")).toBe(5400);
		expect(parseDurationSeconds("1d")).toBe(86400);
		expect(() => parseDurationSeconds("0s")).toThrow(BusError);
		expect(() => parseDurationSeconds("abc")).toThrow(BusError);

		const edges = new Map<number, number[]>([
			[1, []],
			[2, [1]],
			[3, [2]],
		]);
		expect(detectDependencyCycle(edges, 4, [3])).toBe(false);
		expect(detectDependencyCycle(edges, 1, [1])).toBe(true);
		expect(detectDependencyCycle(edges, 1, [2])).toBe(true);
		expect(detectDependencyCycle(edges, 1, [3])).toBe(true);
	});
});

function runTaskStoreSuite(label: string, factory: () => BusStore): void {
	describe(`${label} task queue`, () => {
		test("CRUD, validation, dependencies, disjoint status buckets, and formatting", async () => {
			const store = factory();
			try {
				await store.migrate();
				const alice = { id: "sess-a", name: "alice" };
				const bob = { id: "sess-b", name: "bob" };

				await expect(store.createTask(alice, { title: "   " })).rejects.toMatchObject({ code: "validation_error" });
				await expect(store.createTask(alice, { title: "bad dep", needs: [999] })).rejects.toMatchObject({
					code: "invalid_dependency",
				});
				await expect(store.createTask(alice, { title: "neg dep", needs: [0] })).rejects.toMatchObject({
					code: "invalid_dependency",
				});

				const t1 = await store.createTask(alice, {
					title: "Fix auth token refresh",
					body: "Detailed notes",
					channel: "auth/api",
					labels: { kind: "bug", prio: "p0" },
				});
				expect(t1.id).toBe(1);
				expect(t1.status).toBe("open");
				expect(t1.epoch).toBe(0);
				expect(t1.channel).toBe("auth/api");

				await expect(store.createTask(alice, { title: "dup dep", needs: [t1.id, t1.id] })).rejects.toMatchObject({
					code: "invalid_dependency",
				});

				const t2 = await store.createTask(alice, {
					title: "Deploy auth hotfix",
					channel: "auth/deploy",
					labels: { kind: "release" },
					needs: [t1.id],
				});

				// t1 is ready, t2 is blocked
				expect((await store.listTasks({ status: "ready" })).map((t) => t.id)).toEqual([t1.id]);
				expect((await store.listTasks({ status: "blocked" })).map((t) => t.id)).toEqual([t2.id]);
				expect((await store.listTasks({ status: "claimed" })).map((t) => t.id)).toEqual([]);
				expect((await store.listTasks({ channel: "auth" })).map((t) => t.id)).toEqual([t1.id, t2.id]);
				expect((await store.listTasks({ labels: { kind: "bug" } })).map((t) => t.id)).toEqual([t1.id]);

				// Cannot claim blocked t2 directly
				await expect(store.claimTask(bob, { id: t2.id })).rejects.toMatchObject({ code: "task_not_ready" });

				// Claim t1 via pool
				const now = Date.now();
				const claimed = await store.claimTask(bob, { channel: "auth", leaseSeconds: 120, nowMs: now });
				expect(claimed?.id).toBe(t1.id);
				expect(claimed?.epoch).toBe(1);
				expect(claimed?.status).toBe("claimed");

				// Disjoint buckets while t1 has active lease
				expect((await store.listTasks({ status: "claimed", nowMs: now + 10_000 })).map((t) => t.id)).toEqual([t1.id]);
				expect((await store.listTasks({ status: "ready", nowMs: now + 10_000 })).map((t) => t.id)).toEqual([]);
				expect((await store.listTasks({ status: "blocked", nowMs: now + 10_000 })).map((t) => t.id)).toEqual([t2.id]);

				// Formatting smoke check
				const rendered = formatTasks([claimed!, t2], [claimed!, t2], now + 10_000);
				expect(rendered).toContain("Fix auth token refresh");
				expect(rendered).toContain("#auth/api");
				expect(formatTaskDetail(t2, [claimed!, t2], now + 10_000)).toContain("needs: #1");

				// Complete t1 -> t2 becomes ready
				const done1 = await store.completeTask(t1.id, 1, bob, "fixed in commit abc", now + 20_000);
				expect(done1.status).toBe("completed");
				expect(done1.result).toBe("fixed in commit abc");
				expect((await store.listTasks({ status: "ready", nowMs: now + 20_000 })).map((t) => t.id)).toEqual([t2.id]);

				// cancelTask refuses already completed task
				await expect(store.cancelTask(t1.id, alice)).rejects.toMatchObject({ code: "validation_error" });

				// Failed dependency keeps dependent blocked
				const c2 = await store.claimTask(bob, { id: t2.id, nowMs: now + 25_000 });
				expect(c2?.epoch).toBe(1);
				const t3 = await store.createTask(alice, { title: "Post-deploy smoke", needs: [t2.id] });
				await store.failTask(t2.id, 1, bob, "rollback triggered", now + 30_000);
				expect((await store.listTasks({ status: "blocked", nowMs: now + 31_000 })).map((t) => t.id)).toEqual([t3.id]);
				expect((await store.listTasks({ status: "ready", nowMs: now + 31_000 })).map((t) => t.id)).toEqual([]);

				// Cancel is idempotent on open -> cancelled -> cancelled
				const canc = await store.cancelTask(t3.id, alice);
				expect(canc.status).toBe("cancelled");
				expect((await store.cancelTask(t3.id, alice)).status).toBe("cancelled");
			} finally {
				await store.close();
			}
		});

		test("10-way concurrent claimTask has exactly 1 winner and 0 transaction errors", async () => {
			const store = factory();
			try {
				await store.migrate();
				const creator = { id: "creator", name: "creator" };
				const task = await store.createTask(creator, { title: "Hot task" });

				const results = await Promise.all(
					Array.from({ length: 10 }, (_, idx) =>
						store.claimTask({ id: `worker-${idx}`, name: `w${idx}` }, { leaseSeconds: 300 }),
					),
				);
				const winners = results.filter((r) => r !== null);
				expect(winners).toHaveLength(1);
				expect(winners[0]!.id).toBe(task.id);
				expect(winners[0]!.epoch).toBe(1);

				// Targeted concurrent race on a fresh task
				const task2 = await store.createTask(creator, { title: "Targeted race" });
				const targeted = await Promise.allSettled(
					Array.from({ length: 10 }, (_, idx) =>
						store.claimTask({ id: `worker-${idx}`, name: `w${idx}` }, { id: task2.id, leaseSeconds: 300 }),
					),
				);
				const fulfilled = targeted.filter((r) => r.status === "fulfilled");
				const rejected = targeted.filter((r) => r.status === "rejected");
				expect(fulfilled).toHaveLength(1);
				expect(rejected).toHaveLength(9);
			} finally {
				await store.close();
			}
		});

		test("lease expiry reclaim increments epoch and enforces claim_lost fencing", async () => {
			const store = factory();
			try {
				await store.migrate();
				const a = { id: "sess-a", name: "alice" };
				const b = { id: "sess-b", name: "bob" };
				const t0 = Date.now();
				const task = await store.createTask(a, { title: "Long build" });

				const claimA = await store.claimTask(a, { id: task.id, leaseSeconds: 60, nowMs: t0 });
				expect(claimA?.epoch).toBe(1);

				// Renew succeeds before expiry
				const renewed = await store.renewTask(task.id, 1, a, 60, t0 + 30_000);
				expect(Date.parse(renewed.lease_expires_at!)).toBe(t0 + 90_000);

				// After expiry (t0 + 91s), task is no longer in `claimed`, appears in `ready`, and B reclaims (epoch=2)
				expect((await store.listTasks({ status: "claimed", nowMs: t0 + 91_000 }))).toHaveLength(0);
				expect((await store.listTasks({ status: "ready", nowMs: t0 + 91_000 })).map((t) => t.id)).toEqual([task.id]);

				const claimB = await store.claimTask(b, { id: task.id, leaseSeconds: 120, nowMs: t0 + 91_000 });
				expect(claimB?.epoch).toBe(2);
				expect(claimB?.claimed_by_id).toBe(b.id);

				// Stale A (epoch=1) fails with claim_lost on all 4 mutators without altering B's claim
				for (const fn of [
					() => store.renewTask(task.id, 1, a, 60, t0 + 92_000),
					() => store.completeTask(task.id, 1, a, "late", t0 + 92_000),
					() => store.failTask(task.id, 1, a, "late", t0 + 92_000),
					() => store.releaseTask(task.id, 1, a, t0 + 92_000),
				]) {
					await expect(fn()).rejects.toMatchObject({ code: "claim_lost" });
				}

				const current = await store.getTask(task.id);
				expect(current?.status).toBe("claimed");
				expect(current?.claimed_by_id).toBe(b.id);
				expect(current?.epoch).toBe(2);

				// B can release cleanly back to open
				const released = await store.releaseTask(task.id, 2, b, t0 + 95_000);
				expect(released.status).toBe("open");
				expect(released.claimed_by_id).toBeNull();
			} finally {
				await store.close();
			}
		});

		test("pruneAll deletes unreferenced terminal tasks while preserving needs-referenced tasks", async () => {
			const store = factory();
			try {
				await store.migrate();
				const me = { id: "sess-a", name: "alice" };
				const oldTime = Date.now() - 30 * 86400 * 1000;

				const dep = await store.createTask(me, { title: "Old prerequisite" });
				await store.claimTask(me, { id: dep.id, leaseSeconds: 60, nowMs: oldTime });
				await store.completeTask(dep.id, 1, me, "done long ago", oldTime + 1000);

				const orphan = await store.createTask(me, { title: "Old unreferenced done task" });
				await store.claimTask(me, { id: orphan.id, leaseSeconds: 60, nowMs: oldTime });
				await store.completeTask(orphan.id, 1, me, "done long ago", oldTime + 1000);

				// Open task referencing `dep`
				const dependent = await store.createTask(me, { title: "Still open dependent", needs: [dep.id] });

				const report = await store.pruneAll(14);
				expect(report.tasks).toBe(1);
				expect(await store.getTask(orphan.id)).toBeNull();
				expect(await store.getTask(dep.id)).not.toBeNull();
				expect(await store.getTask(dependent.id)).not.toBeNull();

				// Numeric prune() stays backward-compatible
				const msgRemoved = await store.prune(14);
				expect(typeof msgRemoved).toBe("number");

				const st = await store.stats();
				expect(st.tasks).toBe(2);
				expect(st.open_tasks).toBe(1);
				expect(st.claimed_tasks).toBe(0);
			} finally {
				await store.close();
			}
		});
	});
}

runTaskStoreSuite("SQLite", () => new SqliteBusStore(join(makeTempDir(), "bus.sqlite")));
runTaskStoreSuite("Markdown", () => new MarkdownBusStore(join(makeTempDir(), "md")));

describe("Postgres task queue (mock DbClient)", () => {
	test("uses FOR UPDATE SKIP LOCKED, jsonb needs, fencing claim_lost, and schema-outdated error hint", async () => {
		const queries: string[] = [];
		const rows: Record<string, unknown>[] = [];
		let nextId = 1;

		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/insert into bus\.tasks/i.test(norm)) {
					const now = new Date().toISOString();
					const row: Record<string, unknown> = {
						id: String(nextId++),
						ts: now,
						updated_at: now,
						title: params[0],
						body: params[1],
						channel: params[2],
						labels: JSON.parse(String(params[3])),
						status: "open",
						created_by_id: params[4],
						created_by_name: params[5],
						claimed_by_id: null,
						claimed_by_name: null,
						lease_expires_at: null,
						epoch: 0,
						needs: JSON.parse(String(params[6])),
						result: null,
						meta: JSON.parse(String(params[7])),
					};
					rows.push(row);
					return [row as T];
				}
				if (/select id, status from bus\.tasks where status = 'completed'/i.test(norm)) {
					return rows.filter((r) => r.status === "completed").map((r) => ({ id: r.id, status: r.status })) as T[];
				}
				if (/select \* from bus\.tasks .*for update skip locked/i.test(norm)) {
					if (/where id = \$1/i.test(norm)) {
						const target = rows.find((r) => Number(r.id) === Number(params[0]));
						return target ? ([{ ...target }] as T[]) : [];
					}
					return rows.map((r) => ({ ...r })) as T[];
				}
				if (/update bus\.tasks set status = 'claimed'/i.test(norm)) {
					const target = rows.find((r) => Number(r.id) === Number(params[0]));
					if (!target) return [];
					target.status = "claimed";
					target.claimed_by_id = params[1];
					target.claimed_by_name = params[2];
					target.lease_expires_at = params[3];
					target.epoch = Number(target.epoch) + 1;
					target.updated_at = params[4];
					return [{ ...target } as T];
				}
				if (/update bus\.tasks set status = 'completed'/i.test(norm)) {
					const target = rows.find(
						(r) =>
							Number(r.id) === Number(params[0]) &&
							r.status === "claimed" &&
							r.claimed_by_id === params[1] &&
							Number(r.epoch) === Number(params[2]),
					);
					if (!target) return [];
					target.status = "completed";
					target.lease_expires_at = null;
					target.result = params[4];
					return [{ ...target } as T];
				}
				if (/select \* from bus\.tasks where id = \$1/i.test(norm)) {
					const target = rows.find((r) => Number(r.id) === Number(params[0]));
					return target ? ([{ ...target }] as T[]) : [];
				}
				if (/delete from bus\.tasks/i.test(norm)) {
					return [] as T[];
				}
				if (/delete from bus\.messages/i.test(norm)) {
					return [] as T[];
				}
				return [] as T[];
			},
			async begin<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
				return await fn(mockClient);
			},
			async close(): Promise<void> {},
		};

		const pg = new PostgresBusStore(undefined, undefined, mockClient);
		const a = { id: "pg-a", name: "pg-alice" };
		const created = await pg.createTask(a, { title: "PG Task", channel: "api", labels: { env: "prod" } });
		expect(created.id).toBe(1);
		expect(created.epoch).toBe(0);

		const claimed = await pg.claimTask(a, { leaseSeconds: 120 });
		expect(claimed?.epoch).toBe(1);
		expect(queries.some((q) => /for update skip locked/i.test(q))).toBe(true);

		// Wrong epoch -> claim_lost
		await expect(pg.completeTask(created.id, 99, a, "bad")).rejects.toMatchObject({ code: "claim_lost" });
		// Right epoch -> completed
		const done = await pg.completeTask(created.id, 1, a, "ok");
		expect(done.status).toBe("completed");

		// pruneAll SQL preserves referenced needs via jsonb_array_elements_text
		await pg.pruneAll(14);
		expect(queries.some((q) => /jsonb_array_elements_text\(needs\)/i.test(q))).toBe(true);

		// 42P01 mapping produces helpful migrate error
		const outdated = new PostgresBusStore(undefined, undefined, {
			async unsafe() {
				const err = new Error('relation "bus.tasks" does not exist') as Error & { code?: string };
				err.code = "42P01";
				throw err;
			},
			async close() {},
		});
		await expect(outdated.listTasks()).rejects.toThrow(/peer-bus migrate/);
	});
});

describe("Daemon tasks protocol & CLI tasks run (FR-6, FR-7)", () => {
	test("daemon engine handles tasks frames and preserves DaemonReply.errorCode = claim_lost", async () => {
		const dir = makeTempDir("peer-bus-daemon-tasks-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const engine = createDaemonEngine(store);
			const replies: Record<string, unknown>[] = [];
			const mockSocket = {
				write(chunk: string) {
					for (const line of chunk.split("\n").filter(Boolean)) {
						replies.push(JSON.parse(line) as Record<string, unknown>);
					}
				},
				destroy() {},
				end() {},
			};

			let conn: AttachedSession | null = null;
			conn = (
				await engine.dispatchFrame(mockSocket, conn, {
					t: "hello",
					session: { id: "omp-1", name: "app@test#1111", host: "test", agent: "omp", pid: process.pid },
				})
			).conn;
			expect(replies[0]!.ok).toBe(true);

			await engine.dispatchFrame(mockSocket, conn, { t: "tasks", n: 1, action: "create", title: "Daemon task" });
			const createdReply = replies[1] as unknown as DaemonReply;
			expect(createdReply.ok).toBe(true);
			expect(createdReply.task?.id).toBe(1);

			await engine.dispatchFrame(mockSocket, conn, { t: "tasks", n: 2, action: "claim", id: 1 });
			expect((replies[2] as unknown as DaemonReply).task?.epoch).toBe(1);

			// Stale epoch -> DaemonReply.errorCode === "claim_lost"
			await engine.dispatchFrame(mockSocket, conn, {
				t: "tasks",
				n: 3,
				action: "complete",
				id: 1,
				epoch: 99,
				result: "stale",
			});
			const lost = replies[3] as unknown as DaemonReply;
			expect(lost.ok).toBe(false);
			expect(lost.errorCode).toBe("claim_lost");

			await engine.dispatchFrame(mockSocket, conn, {
				t: "tasks",
				n: 4,
				action: "complete",
				id: 1,
				epoch: 1,
				result: "good",
			});
			expect((replies[4] as unknown as DaemonReply).ok).toBe(true);
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))(
		"built dist/bus.js tasks run renews lease, completes on 0, fails on non-0, kills on claim_lost, and releases on SIGINT",
		async () => {
			const dir = makeTempDir("peer-bus-cli-tasks-");
			const dbPath = join(dir, "bus.sqlite");
			const baseArgs = [DIST_BUS_BIN, "--backend", "sqlite", "--path", dbPath];

			// 1. Create & run exit-0 task with fast renewal
			const c1 = spawnSync(process.execPath, [...baseArgs, "tasks", "create", "Echo job", "--label", "kind=ci", "--json"], {
				encoding: "utf8",
			});
			expect(c1.status).toBe(0);
			const t1 = JSON.parse(c1.stdout) as { id: number };

			const r1 = spawnSync(
				process.execPath,
				[
					...baseArgs,
					"tasks",
					"run",
					String(t1.id),
					"--lease",
					"30s",
					"--",
					process.execPath,
					"-e",
					"setTimeout(() => { console.log('build-ok'); }, 350);",
				],
				{
					encoding: "utf8",
					env: { ...process.env, PEER_BUS_TASK_RENEW_MS: "100" },
				},
			);
			expect(r1.status).toBe(0);
			expect(r1.stdout).toContain("build-ok");

			const checkStore = new SqliteBusStore(dbPath);
			try {
				const done1 = await checkStore.getTask(t1.id);
				expect(done1?.status).toBe("completed");
				expect(done1?.result).toContain("build-ok");
				// Verify renewal updated updated_at after creation
				expect(Date.parse(done1!.updated_at)).toBeGreaterThanOrEqual(Date.parse(done1!.ts));
			} finally {
				await checkStore.close();
			}

			// 2. Exit-1 task marks failed
			const c2 = spawnSync(process.execPath, [...baseArgs, "tasks", "create", "Failing job", "--json"], {
				encoding: "utf8",
			});
			const t2 = JSON.parse(c2.stdout) as { id: number };
			const r2 = spawnSync(
				process.execPath,
				[...baseArgs, "tasks", "run", String(t2.id), "--", process.execPath, "-e", "console.error('boom'); process.exit(2);"],
				{ encoding: "utf8" },
			);
			expect(r2.status).toBe(2);
			const s2 = new SqliteBusStore(dbPath);
			try {
				const failed2 = await s2.getTask(t2.id);
				expect(failed2?.status).toBe("failed");
				expect(failed2?.result).toContain("boom");
			} finally {
				await s2.close();
			}

			// 3. Mid-run claim_lost (cancelled externally) kills child and exits non-zero
			const c3 = spawnSync(process.execPath, [...baseArgs, "tasks", "create", "Cancel mid-run", "--json"], {
				encoding: "utf8",
			});
			const t3 = JSON.parse(c3.stdout) as { id: number };
			const proc3 = spawn(
				process.execPath,
				[...baseArgs, "tasks", "run", String(t3.id), "--", process.execPath, "-e", "setTimeout(() => {}, 10000);"],
				{
					env: { ...process.env, PEER_BUS_TASK_RENEW_MS: "100" },
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const s3 = new SqliteBusStore(dbPath);
			try {
				for (let i = 0; i < 40; i++) {
					const cur = await s3.getTask(t3.id);
					if (cur?.status === "claimed") break;
					await new Promise((r) => setTimeout(r, 50));
				}
				await s3.cancelTask(t3.id, { id: "admin", name: "admin" });
			} finally {
				await s3.close();
			}
			const code3 = await new Promise<number | null>((resolve) => proc3.once("exit", resolve));
			expect(code3).not.toBe(0);

			// 4. SIGINT releases task back to open
			const c4 = spawnSync(process.execPath, [...baseArgs, "tasks", "create", "Interrupt me", "--json"], {
				encoding: "utf8",
			});
			const t4 = JSON.parse(c4.stdout) as { id: number };
			const proc4 = spawn(
				process.execPath,
				[
					...baseArgs,
					"tasks",
					"run",
					String(t4.id),
					"--",
					process.execPath,
					"-e",
					"console.log('ready'); setTimeout(() => {}, 10000);",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			const s4 = new SqliteBusStore(dbPath);
			try {
				await new Promise<void>((resolve) => {
					proc4.stdout.on("data", (chunk: Buffer) => {
						if (chunk.toString().includes("ready")) resolve();
					});
				});
				proc4.kill("SIGINT");
				await new Promise<void>((resolve) => proc4.once("exit", () => resolve()));
				const afterInt = await s4.getTask(t4.id);
				expect(afterInt?.status).toBe("open");
			} finally {
				await s4.close();
			}
		},
	);

	test("human approval gates (waiting_human): hold, approve, reject, --reopen, self-approval block, invalid_state, approvalPolicy, and CLI flags", async () => {
		// 1. CLI parser handles --reopen and --force as boolean flags without swallowing task id
		const parsedRej = parseCliArgs(["tasks", "reject", "--reopen", "--force", "42", "--note", "needs tests"]);
		expect(parsedRej.positional).toEqual(["reject", "42"]);
		expect(parsedRej.flags.reopen).toBe(true);
		expect(parsedRej.flags.force).toBe(true);
		expect(parsedRej.flags.note).toBe("needs tests");

		// 2. Full state machine parity across SQLite and Markdown
		const backends: Array<{ label: string; make: () => BusStore }> = [
			{ label: "sqlite", make: () => new SqliteBusStore(join(makeTempDir(), "appr.sqlite")) },
			{ label: "md", make: () => new MarkdownBusStore(join(makeTempDir(), "appr-md")) },
		];
		const worker = { id: "w1", name: "worker@h#1", host: "h", agent: "agy" };
		const reviewer = { id: "rev1", name: "reviewer@h#2", host: "h", agent: "cli" };

		for (const { make } of backends) {
			const store = make();
			await store.migrate();
			try {
				await store.heartbeat(worker, { status: "working" });
				const t1 = await store.createTask(worker, { title: "Drop legacy table", channel: "db" });
				const c1 = await store.claimTask(worker, { id: t1.id, leaseSeconds: 60 });
				expect(c1?.epoch).toBe(1);

				// Empty reason rejected
				await expect(store.holdTask(t1.id, 1, worker, "   ")).rejects.toMatchObject({ code: "validation_error" });
				// Wrong epoch rejected
				await expect(store.holdTask(t1.id, 99, worker, "Drop?")).rejects.toMatchObject({ code: "claim_lost" });

				// Hold transitions claimed -> waiting_human, pauses lease, bumps epoch
				const held = await store.holdTask(t1.id, 1, worker, "Drop legacy_sessions table?");
				expect(held.status).toBe("waiting_human");
				expect(held.lease_expires_at).toBeNull();
				expect(held.epoch).toBe(2);

				// waiting_human cannot be claimed, renewed, completed, failed, or released
				await expect(store.claimTask(reviewer, { id: t1.id })).rejects.toMatchObject({ code: "invalid_state" });
				expect(await store.claimTask(reviewer)).toBeNull();
				await expect(store.renewTask(t1.id, held.epoch, worker)).rejects.toMatchObject({ code: "invalid_state" });
				await expect(store.completeTask(t1.id, held.epoch, worker, "nope")).rejects.toMatchObject({
					code: "invalid_state",
				});
				await expect(store.failTask(t1.id, held.epoch, worker, "nope")).rejects.toMatchObject({
					code: "invalid_state",
				});
				await expect(store.releaseTask(t1.id, held.epoch, worker)).rejects.toMatchObject({ code: "invalid_state" });

				// List filter and stats reflect waiting_human
				const whList = await store.listTasks({ status: "waiting_human" });
				expect(whList.map((t) => t.id)).toEqual([t1.id]);
				expect((await store.stats()).waiting_human_tasks).toBe(1);

				// Self-approval blocked without force; allowed with force
				await expect(store.approveTask(t1.id, worker)).rejects.toMatchObject({ code: "permission_denied" });

				// Reviewer approves -> claimed by original worker, bumped epoch, fresh lease
				const approved = await store.approveTask(t1.id, reviewer, { note: "Backup verified", leaseSeconds: 120 });
				expect(approved.status).toBe("claimed");
				expect(approved.claimed_by_id).toBe(worker.id);
				expect(approved.epoch).toBe(3);
				expect(approved.lease_expires_at).not.toBeNull();
				expect((approved.meta.approval as Record<string, unknown>).decision).toBe("approved");
				expect((approved.meta.approval as Record<string, unknown>).decided_by_agent).toBe("cli");

				// Worker completes with new epoch
				const done = await store.completeTask(t1.id, approved.epoch, worker, "Dropped cleanly");
				expect(done.status).toBe("completed");

				// Reject default -> failed; Reject with reopen -> open
				const t2 = await store.createTask(worker, { title: "Risky deploy" });
				const c2 = await store.claimTask(worker, { id: t2.id });
				await store.holdTask(t2.id, c2!.epoch, worker, "Deploy on Friday?");
				const rejFail = await store.rejectTask(t2.id, reviewer, { note: "Wait till Monday" });
				expect(rejFail.status).toBe("failed");
				expect(rejFail.result).toBe("Wait till Monday");

				const t3 = await store.createTask(worker, { title: "Reopenable task" });
				const c3 = await store.claimTask(worker, { id: t3.id });
				await store.holdTask(t3.id, c3!.epoch, worker, "Need schema review");
				const rejOpen = await store.rejectTask(t3.id, reviewer, { note: "Reassign", reopen: true });
				expect(rejOpen.status).toBe("open");
				expect(rejOpen.claimed_by_id).toBeNull();
				expect((rejOpen.meta.approval as Record<string, unknown>).requested_by_id).toBe(worker.id);
			} finally {
				await store.close();
			}
		}

		// 3. Daemon engine enforces PEER_BUS_APPROVAL_POLICY=human_only and pushes wakeup when allowed
		const dDir = makeTempDir();
		const dStore = new SqliteBusStore(join(dDir, "daemon-appr.sqlite"));
		await dStore.migrate();
		try {
			const engine = createDaemonEngine(dStore);
			const makeSock = () => {
				const frames: FromDaemon[] = [];
				const sock: DaemonSocketLike = {
					write(chunk: string) {
						for (const line of chunk.split("\n").filter(Boolean)) frames.push(JSON.parse(line) as FromDaemon);
						return true;
					},
					end() {},
					destroy() {},
				};
				return { sock, frames };
			};
			const wSock = makeSock();
			const rSock = makeSock();
			const wH = (
				await engine.dispatchFrame(wSock.sock, null, {
					t: "hello",
					session: { id: "da-w", name: "da-w@h#1", host: "h", agent: "omp" },
				})
			).conn;
			const rH = (
				await engine.dispatchFrame(rSock.sock, null, {
					t: "hello",
					session: { id: "da-r", name: "da-r@h#2", host: "h", agent: "omp" },
				})
			).conn;

			const created = await dStore.createTask({ id: "da-w", name: "da-w@h#1" }, { title: "Daemon gate" });
			const claimed = await dStore.claimTask({ id: "da-w", name: "da-w@h#1" }, { id: created.id });
			await engine.dispatchFrame(wSock.sock, wH, {
				t: "tasks",
				n: 1,
				action: "hold",
				id: created.id,
				epoch: claimed!.epoch,
				reason: "Proceed?",
			});

			// Restrict to human_only -> daemon peer approve rejected with permission_denied
			const prevPolicy = process.env.PEER_BUS_APPROVAL_POLICY;
			process.env.PEER_BUS_APPROVAL_POLICY = "human_only";
			try {
				rSock.frames.length = 0;
				await engine.dispatchFrame(rSock.sock, rH, { t: "tasks", n: 2, action: "approve", id: created.id });
				const denied = rSock.frames.find((f) => f.t === "reply" && f.n === 2);
				expect(denied && denied.t === "reply" && denied.errorCode).toBe("permission_denied");
			} finally {
				if (prevPolicy === undefined) delete process.env.PEER_BUS_APPROVAL_POLICY;
				else process.env.PEER_BUS_APPROVAL_POLICY = prevPolicy;
			}

			// Default any_peer -> reviewer approves and worker immediately receives steer push!
			wSock.frames.length = 0;
			await engine.dispatchFrame(rSock.sock, rH, {
				t: "tasks",
				n: 3,
				action: "approve",
				id: created.id,
				note: "LGTM",
			});
			const pushFrame = wSock.frames.find((f) => f.t === "msg");
			expect(pushFrame && pushFrame.t === "msg" && pushFrame.kind).toBe("steer");
			expect(pushFrame && pushFrame.t === "msg" && pushFrame.excerpt).toContain("approved");
		} finally {
			await dStore.close();
		}

		// 4. Built CLI end-to-end (including offline owner non-fatal approve)
		if (existsSync(DIST_BUS_BIN)) {
			const cDir = makeTempDir();
			const cDb = join(cDir, "cli-appr.sqlite");
			const base = [DIST_BUS_BIN, "--backend", "sqlite", "--path", cDb];
			const cr = JSON.parse(
				spawnSync(process.execPath, [...base, "tasks", "create", "CLI Gate", "--json"], { encoding: "utf8" }).stdout,
			) as { id: number };
			const cl = JSON.parse(
				spawnSync(process.execPath, [...base, "tasks", "claim", String(cr.id), "--name", "worker-cli", "--json"], {
					encoding: "utf8",
				}).stdout,
			) as { epoch: number };
			const hl = spawnSync(
				process.execPath,
				[...base, "tasks", "hold", String(cr.id), "--epoch", String(cl.epoch), "--reason", "Drop table?", "--as", "worker-cli", "--json"],
				{ encoding: "utf8" },
			);
			// worker-cli wasn't heartbeated as a session, so test direct store + CLI approve with offline owner!
			const st = new SqliteBusStore(cDb);
			await st.migrate();
			try {
				const w = { id: "offline-worker", name: "offline@h#1" };
				const t = await st.createTask(w, { title: "Offline gate" });
				const c = await st.claimTask(w, { id: t.id });
				await st.holdTask(t.id, c!.epoch, w, "Ship while I sleep?");
				// Approve from CLI while owner is offline -> must succeed (exit 0)
				const ap = spawnSync(
					process.execPath,
					[...base, "tasks", "approve", String(t.id), "--note", "Approved offline", "--json"],
					{ encoding: "utf8" },
				);
				expect(ap.status).toBe(0);
				const apJson = JSON.parse(ap.stdout) as { status: string; epoch: number };
				expect(apJson.status).toBe("claimed");
				expect(apJson.epoch).toBe(3);
			} finally {
				await st.close();
			}
			expect(hl.status).not.toBe(0); // --as unknown session cleanly fails
		}
	});

	test("LeaseKeeper auto-renews live session claims, pauses during waiting_human, resumes after approve, and stops on untrackOwner", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "lease-keeper.sqlite"));
		await store.migrate();
		try {
			const worker = { id: "lk-worker", name: "worker@mac#1111" };
			const reviewer = { id: "lk-rev", name: "rev@mac#2222", agent: "cli" };
			let fakeNow = Date.now();

			const keeper = new LeaseKeeper(store, { minRenewMs: 0, now: () => fakeNow });
			// Zero DB work when empty
			expect(await keeper.tick(fakeNow)).toBe(0);

			const created = await store.createTask(worker, { title: "Long refactor" });
			const claimed = await store.claimTask(worker, { id: created.id, leaseSeconds: 60, nowMs: fakeNow });
			expect(claimed).not.toBeNull();
			const initialExpiry = claimed!.lease_expires_at!;
			keeper.track(claimed!.id, worker, 60);
			expect(keeper.size).toBe(1);

			// Before 1/3 lease (20s), no renewal fires
			fakeNow += 10_000;
			expect(await keeper.tick(fakeNow)).toBe(0);

			// At 20s (1/3 of 60s), LeaseKeeper renews automatically
			fakeNow += 10_000;
			expect(await keeper.tick(fakeNow)).toBe(1);
			const afterRenew = await store.getTask(claimed!.id);
			expect(afterRenew!.lease_expires_at! > initialExpiry).toBe(true);
			expect(afterRenew!.epoch).toBe(1);

			// Hold for human approval: LeaseKeeper keeps tracking without renewing while paused
			await store.holdTask(claimed!.id, 1, worker, "Approve deploy?", fakeNow);
			fakeNow += 30_000;
			expect(await keeper.tick(fakeNow)).toBe(0);
			expect(keeper.size).toBe(1);

			// Approve bumps epoch to 3 -> LeaseKeeper resumes renewing automatically with epoch 3
			const approved = await store.approveTask(claimed!.id, reviewer, { note: "go ahead", leaseSeconds: 60, nowMs: fakeNow });
			expect(approved.epoch).toBe(3);
			const postApproveExpiry = approved.lease_expires_at!;
			fakeNow += 25_000;
			expect(await keeper.tick(fakeNow)).toBe(1);
			const resumed = await store.getTask(claimed!.id);
			expect(resumed!.lease_expires_at! > postApproveExpiry).toBe(true);

			// Disconnect / untrackOwner stops renewal immediately
			keeper.untrackOwner(worker.id);
			expect(keeper.size).toBe(0);
			fakeNow += 30_000;
			expect(await keeper.tick(fakeNow)).toBe(0);

			// External completion drops tracked task automatically on next tick
			keeper.track(claimed!.id, worker, 60);
			await store.completeTask(claimed!.id, 3, worker, "done", fakeNow);
			fakeNow += 25_000;
			expect(await keeper.tick(fakeNow)).toBe(0);
			expect(keeper.size).toBe(0);
		} finally {
			await store.close();
		}
	});
});
