import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBoardCompatServer } from "../src/board-compat.ts";
import { formatTaskDetail, formatTasks } from "../src/format.ts";
import {
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	extractTaskProvenance,
	formatTaskProvenanceView,
	normalizeAssignee,
	validateNeedsCycle,
	type BusStore,
	type DbClient,
	type TaskRow,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const SRC_BUS_BIN = fileURLToPath(new URL("../bin/bus.ts", import.meta.url));
const CLI_BUS_BIN = existsSync(DIST_BUS_BIN) ? DIST_BUS_BIN : SRC_BUS_BIN;
const SRC_MCP_BIN = fileURLToPath(new URL("../bin/mcp.ts", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-task-prov-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function createMockPostgresTaskStore(): { store: PostgresBusStore; tasks: Map<number, TaskRow> } {
	const tasks = new Map<number, TaskRow>();
	let nextId = 1;
	let eventSeq = 0;

	const cloneTask = (t: TaskRow): TaskRow => ({
		...t,
		labels: { ...t.labels },
		needs: [...t.needs],
		meta: JSON.parse(JSON.stringify(t.meta)) as Record<string, unknown>,
	});

	const mockClient: DbClient = {
		async unsafe<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
			const norm = sql.replace(/\s+/g, " ").trim();
			if (/select id from bus\.tasks where id = any/i.test(norm)) {
				const ids = JSON.parse(String(params[0])) as number[];
				return ids.filter((id) => tasks.has(id)).map((id) => ({ id: String(id) })) as T[];
			}
			if (/insert into bus\.tasks/i.test(norm)) {
				const id = nextId++;
				const now = "2026-12-19T23:00:00.000Z";
				const row: TaskRow = {
					id,
					ts: now,
					updated_at: now,
					title: String(params[0]),
					body: String(params[1]),
					channel: params[2] === null ? null : String(params[2]),
					labels: JSON.parse(String(params[3])) as Record<string, string>,
					status: "open",
					created_by_id: String(params[4]),
					created_by_name: String(params[5]),
					claimed_by_id: null,
					claimed_by_name: null,
					lease_expires_at: null,
					epoch: 0,
					needs: JSON.parse(String(params[6])) as number[],
					result: null,
					meta: JSON.parse(String(params[7])) as Record<string, unknown>,
				};
				tasks.set(id, row);
				return [cloneTask(row) as unknown as T];
			}
			if (/select id, status from bus\.tasks where status = 'completed'/i.test(norm)) {
				return [...tasks.values()]
					.filter((t) => t.status === "completed")
					.map((t) => ({ id: t.id, status: t.status })) as T[];
			}
			if (/select \* from bus\.tasks where id = \$1/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				return t ? ([cloneTask(t)] as unknown as T[]) : ([] as T[]);
			}
			if (/select \* from bus\.tasks where status = 'open'/i.test(norm)) {
				const nowMs = Date.parse(String(params[0]));
				return [...tasks.values()]
					.filter(
						(t) =>
							t.status === "open" ||
							(t.status === "claimed" && (!t.lease_expires_at || Date.parse(t.lease_expires_at) <= nowMs)),
					)
					.sort((a, b) => a.id - b.id)
					.map(cloneTask) as unknown as T[];
			}
			if (/select \* from bus\.tasks/i.test(norm)) {
				return [...tasks.values()].sort((a, b) => a.id - b.id).map(cloneTask) as unknown as T[];
			}
			if (/update bus\.tasks set title = \$2, body = \$3, needs = \$4::text::jsonb, meta = \$5::text::jsonb/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.title = String(params[1]);
				t.body = String(params[2]);
				t.needs = JSON.parse(String(params[3])) as number[];
				t.meta = JSON.parse(String(params[4])) as Record<string, unknown>;
				t.updated_at = String(params[5]);
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set status = 'open', claimed_by_id = null, claimed_by_name = null, lease_expires_at = null, epoch = epoch \+ 1, meta = \$2::text::jsonb/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.status = "open";
				t.claimed_by_id = null;
				t.claimed_by_name = null;
				t.lease_expires_at = null;
				t.epoch += 1;
				t.meta = JSON.parse(String(params[1])) as Record<string, unknown>;
				t.updated_at = String(params[2]);
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set status = 'open', claimed_by_id = null, claimed_by_name = null, lease_expires_at = null, meta = \$2::text::jsonb/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.status = "open";
				t.claimed_by_id = null;
				t.claimed_by_name = null;
				t.lease_expires_at = null;
				t.meta = JSON.parse(String(params[1])) as Record<string, unknown>;
				t.updated_at = String(params[2]);
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set meta = \$2::text::jsonb, updated_at = \$3::timestamptz where id = \$1/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.meta = JSON.parse(String(params[1])) as Record<string, unknown>;
				t.updated_at = String(params[2]);
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set status = 'claimed'/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.status = "claimed";
				t.claimed_by_id = String(params[1]);
				t.claimed_by_name = String(params[2]);
				t.lease_expires_at = String(params[3]);
				t.epoch += 1;
				t.updated_at = String(params[4]);
				if (params.length >= 6 && typeof params[5] === "string" && params[5].startsWith("{")) {
					t.meta = { ...t.meta, reservation: JSON.parse(params[5]) };
				}
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set status = 'waiting_human'/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.status = "waiting_human";
				t.lease_expires_at = null;
				t.epoch += 1;
				if (/jsonb_set/i.test(norm)) {
					t.meta = { ...t.meta, approval: JSON.parse(String(params[4])) };
					t.updated_at = String(params[3]);
				} else {
					t.meta = JSON.parse(String(params[1])) as Record<string, unknown>;
					t.updated_at = String(params[2]);
				}
				return [cloneTask(t) as unknown as T];
			}
			if (/update bus\.tasks set status = 'cancelled'/i.test(norm)) {
				const t = tasks.get(Number(params[0]));
				if (!t) return [] as T[];
				t.status = "cancelled";
				t.claimed_by_id = null;
				t.claimed_by_name = null;
				t.lease_expires_at = null;
				t.epoch += 1;
				t.updated_at = String(params[1]);
				return [cloneTask(t) as unknown as T];
			}
			if (/insert into bus\.events/i.test(norm)) {
				eventSeq++;
				return [{ seq: eventSeq } as T];
			}
			return [] as T[];
		},
		async begin<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
			return await fn(mockClient);
		},
		async close() {},
	};

	return { store: new PostgresBusStore(undefined, undefined, mockClient), tasks };
}

describe("Task provenance helpers & legacy compatibility (FR-4)", () => {
	test("legacy pre-v1.8 task rows without meta.provenance return null without fabricating creator", () => {
		const legacyTask: Pick<TaskRow, "meta"> = {
			meta: { brief: { sha256: "abc", rev: 1, original_author_id: "cli:dan" } },
		};
		expect(extractTaskProvenance(legacyTask.meta)).toBeNull();
		expect(formatTaskProvenanceView(legacyTask)).toEqual({
			for: null,
			assigned_by: null,
			released_by: null,
			needs_by: null,
		});
	});

	test("normalizeAssignee & validateNeedsCycle reject invalid assignees, self-deps, cancelled deps & cycles", () => {
		expect(normalizeAssignee(null)).toBeNull();
		expect(normalizeAssignee("   ")).toBeNull();
		expect(normalizeAssignee(" fixer ")).toBe("fixer");
		expect(() => normalizeAssignee("bad\nname")).toThrow(/control characters/);
		expect(() => normalizeAssignee("x".repeat(129))).toThrow(/exceeds/);

		const graph = [
			{ id: 1, status: "open" as const, needs: [2] },
			{ id: 2, status: "open" as const, needs: [3] },
			{ id: 3, status: "open" as const, needs: [] },
			{ id: 4, status: "cancelled" as const, needs: [] },
		];
		expect(() => validateNeedsCycle(1, [1], graph)).toThrow(/cannot depend on itself/);
		expect(() => validateNeedsCycle(3, [99], graph)).toThrow(/does not exist/);
		expect(() => validateNeedsCycle(3, [4], graph)).toThrow(/cancelled/);
		expect(() => validateNeedsCycle(3, [1], graph)).toThrow(/cycle detected/);
		// Valid non-cyclic dependency
		expect(() => validateNeedsCycle(1, [3], graph)).not.toThrow();
	});
});

describe("Task provenance 3-backend conformance (FR-5)", () => {
	const backends: Array<{
		name: string;
		create: () => Promise<{
			store: BusStore;
			reopen?: () => Promise<BusStore>;
		}>;
	}> = [
		{
			name: "sqlite",
			async create() {
				const dir = makeTempDir("pb-tp-sqlite-");
				const store = new SqliteBusStore(join(dir, "bus.sqlite"));
				await store.migrate();
				return { store };
			},
		},
		{
			name: "md",
			async create() {
				const dir = makeTempDir("pb-tp-md-");
				const store = new MarkdownBusStore(dir);
				await store.migrate();
				return {
					store,
					reopen: async () => {
						const fresh = new MarkdownBusStore(dir);
						await fresh.migrate();
						return fresh;
					},
				};
			},
		},
		{
			name: "postgres (mock)",
			async create() {
				return { store: createMockPostgresTaskStore().store };
			},
		},
	];

	for (const backend of backends) {
		test(`[${backend.name}] tracks assigned_by (incl. pool returns), released_by, needs_by & claim targeting`, async () => {
			const ctx = await backend.create();
			const { store } = ctx;
			const dan = { id: "cli:dan", name: "dan@hades", host: "hades", agent: "cli" };
			const fixer = { id: "claude:fixer", name: "fixer", host: "hades", agent: "claude" };
			const bob = { id: "codex:bob", name: "bob@hades", host: "hades", agent: "codex" };

			// 1. Open-pool creation records assigned_by = creator even when for === null
			const t1 = await store.createTask(dan, { title: "Prerequisite task" });
			const p1 = extractTaskProvenance(t1.meta);
			expect(p1?.for).toBeNull();
			expect(p1?.created_by.id).toBe("cli:dan");
			expect(p1?.assigned_by?.id).toBe("cli:dan");
			expect(p1?.assigned_by?.trust).toBe("human_supervisor");
			expect(p1?.released_by).toBeNull();
			expect(p1?.needs_by).toBeNull();

			// 2. Targeted creation with needs records for, assigned_by, and needs_by
			const t2 = await store.createTask(dan, {
				title: "Targeted fix",
				for: "fixer",
				needs: [t1.id],
			});
			const p2 = extractTaskProvenance(t2.meta);
			expect(p2?.for).toBe("fixer");
			expect(p2?.assigned_by?.id).toBe("cli:dan");
			expect(p2?.needs_by?.id).toBe("cli:dan");

			// 3. Unchanged title-only update preserves assigned_by, released_by, needs_by byte-for-byte
			const t2Renamed = await store.updateTask(t2.id, dan, { title: "Targeted fix v2" });
			expect(extractTaskProvenance(t2Renamed.meta)).toEqual(p2);

			// 4. Same needs written by bob does NOT overwrite needs_by
			const t2SameNeeds = await store.updateTask(t2.id, bob, { needs: [t1.id] });
			expect(extractTaskProvenance(t2SameNeeds.meta)?.needs_by?.id).toBe("cli:dan");

			// 5. Changing needs by bob updates needs_by; clearing needs clears needs_by to null
			const t3 = await store.createTask(dan, { title: "Independent work" });
			const t2NewNeeds = await store.updateTask(t2.id, bob, { needs: [t1.id, t3.id] });
			expect(t2NewNeeds.needs).toEqual([t1.id, t3.id]);
			expect(extractTaskProvenance(t2NewNeeds.meta)?.needs_by?.id).toBe("codex:bob");

			// Cycle check: t3 -> t2 -> t3 MUST fail with invalid_dependency
			await expect(store.updateTask(t3.id, dan, { needs: [t2.id] })).rejects.toMatchObject({
				code: "invalid_dependency",
			});
			// Cancelled dependency check
			const tCancelled = await store.createTask(dan, { title: "Cancelled dep" });
			await store.cancelTask(tCancelled.id, dan);
			await expect(store.updateTask(t3.id, dan, { needs: [tCancelled.id] })).rejects.toMatchObject({
				code: "invalid_dependency",
			});

			// Clear needs on t2 -> needs_by becomes null, now t2 is ready!
			const t2Cleared = await store.updateTask(t2.id, bob, { needs: [] });
			expect(t2Cleared.needs).toEqual([]);
			expect(extractTaskProvenance(t2Cleared.meta)?.needs_by).toBeNull();

			// 6. Targeted claim enforcement: bob cannot claim t2 (assigned to fixer)
			await expect(store.claimTask(bob, { id: t2.id })).rejects.toMatchObject({ code: "permission_denied" });
			// Pool claim by bob skips t2 (if t1/t3 are claimed first or filtered by label)
			const tTargetedOnly = await store.createTask(dan, {
				title: "Only for fixer",
				for: "fixer",
				labels: { queue: "special" },
			});
			expect(await store.claimTask(bob, { labels: { queue: "special" } })).toBeNull();
			const claimedByFixer = await store.claimTask(fixer, { labels: { queue: "special" } });
			expect(claimedByFixer?.id).toBe(tTargetedOnly.id);

			// 7. Non-owner peer cannot return fixer's claimed task to pool via assignTask
			await expect(store.assignTask(tTargetedOnly.id, bob, { for: null })).rejects.toMatchObject({
				code: "permission_denied",
			});

			// 8. Returning claimed task to pool via releaseTask updates assigned_by & released_by to fixer
			const released = await store.releaseTask(tTargetedOnly.id, claimedByFixer!.epoch, fixer);
			const pRel = extractTaskProvenance(released.meta);
			expect(released.status).toBe("open");
			expect(pRel?.for).toBeNull();
			expect(pRel?.assigned_by?.id).toBe("claude:fixer");
			expect(pRel?.released_by?.id).toBe("claude:fixer");
			// Now bob CAN claim it from the pool because for === null!
			const bobClaimed = await store.claimTask(bob, { labels: { queue: "special" } });
			expect(bobClaimed?.id).toBe(tTargetedOnly.id);

			// 9. Human supervisor can return bob's claimed task to pool via assignTask(for: null)
			const supReturned = await store.assignTask(tTargetedOnly.id, dan, { for: null });
			expect(supReturned.status).toBe("open");
			expect(supReturned.epoch).toBe(bobClaimed!.epoch + 1);
			expect(extractTaskProvenance(supReturned.meta)?.assigned_by?.id).toBe("cli:dan");
			expect(extractTaskProvenance(supReturned.meta)?.released_by?.id).toBe("cli:dan");

			// 10. Returning an open targeted task (t2, for: "fixer") to pool via bob records bob as assigned_by & released_by
			const bobPooled = await store.assignTask(t2.id, bob, { for: null });
			const pBobPool = extractTaskProvenance(bobPooled.meta);
			expect(pBobPool?.for).toBeNull();
			expect(pBobPool?.assigned_by?.id).toBe("codex:bob");
			expect(pBobPool?.released_by?.id).toBe("codex:bob");

			// 11. rejectTask({ reopen: true }) updates assigned_by & released_by to rejector
			const tHoldClaim = await store.claimTask(bob, { id: t2.id });
			await store.holdTask(t2.id, tHoldClaim!.epoch, bob, "Need review");
			const reopened = await store.rejectTask(t2.id, dan, { note: "Retry differently", reopen: true });
			expect(reopened.status).toBe("open");
			expect(extractTaskProvenance(reopened.meta)?.assigned_by?.id).toBe("cli:dan");
			expect(extractTaskProvenance(reopened.meta)?.released_by?.id).toBe("cli:dan");

			// 12. External bridge / untrusted rejected on assignTask and updateTask(for/needs)
			const bridge = { id: "connect:github", name: "connect:github", agent: "external-bridge" };
			await expect(store.assignTask(t2.id, bridge, { for: null })).rejects.toMatchObject({
				code: "permission_denied",
			});
			await expect(store.updateTask(t2.id, bridge, { needs: [t1.id] })).rejects.toMatchObject({
				code: "permission_denied",
			});

			// Formatter includes provenance annotations cleanly
			expect(formatTasks([bobPooled])).toContain("pool←bob@hades");
			expect(formatTaskDetail(bobPooled)).toContain("released_by: bob@hades");

			// Markdown persistence reload check
			if (ctx.reopen) {
				const fresh = await ctx.reopen();
				const persisted = await fresh.getTask(t2.id);
				expect(extractTaskProvenance(persisted?.meta)?.released_by?.id).toBe("cli:dan");
				await fresh.close();
			}

			await store.close();
		});
	}
});

describe("board-compat, MCP & CLI task provenance + stdin polish (FR-6)", () => {
	test("board-compat exposes task_provenance capability, POST /tasks/:id/assign & additive provenance fields", async () => {
		const dir = makeTempDir("pb-tp-http-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		const server = await startBoardCompatServer(store, { port: 0, token: "tok" });
		const hdrs = (id: string, name: string) => ({
			"Content-Type": "application/json",
			Authorization: "Bearer tok",
			"X-Peer-Bus-Actor-Id": id,
			"X-Peer-Bus-Actor-Name": name,
		});

		try {
			const info = (await (
				await fetch(`${server.url}/api/v1/info`, { headers: { Authorization: "Bearer tok" } })
			).json()) as { capabilities: string[] };
			expect(info.capabilities).toContain("task_provenance");

			// Create targeted task
			const cRes = await fetch(`${server.url}/tasks`, {
				method: "POST",
				headers: hdrs("cli:dan", "dan"),
				body: JSON.stringify({ title: "Review PR", for: "fixer" }),
			});
			expect(cRes.status).toBe(201);
			const created = (await cRes.json()) as {
				task: TaskRow & { for: string | null; assigned_by: { id: string } | null; released_by: { id: string } | null };
			};
			expect(created.task.for).toBe("fixer");
			expect(created.task.assigned_by?.id).toBe("cli:dan");
			expect(created.task.released_by).toBeNull();

			// Return to open pool via POST /tasks/:id/assign { pool: true }
			const aRes = await fetch(`${server.url}/tasks/${created.task.id}/assign`, {
				method: "POST",
				headers: hdrs("codex:ada", "ada"),
				body: JSON.stringify({ pool: true }),
			});
			expect(aRes.status).toBe(200);
			const assigned = (await aRes.json()) as {
				task: TaskRow & { for: string | null; assigned_by: { id: string } | null; released_by: { id: string } | null };
			};
			expect(assigned.task.for).toBeNull();
			expect(assigned.task.assigned_by?.id).toBe("codex:ada");
			expect(assigned.task.released_by?.id).toBe("codex:ada");

			// Create dep & PATCH /tasks/:id with needs
			const depRes = await fetch(`${server.url}/tasks`, {
				method: "POST",
				headers: hdrs("cli:dan", "dan"),
				body: JSON.stringify({ title: "Base dep" }),
			});
			const dep = ((await depRes.json()) as { task: TaskRow }).task;

			const pRes = await fetch(`${server.url}/tasks/${created.task.id}`, {
				method: "PATCH",
				headers: hdrs("codex:ada", "ada"),
				body: JSON.stringify({ needs: [dep.id] }),
			});
			expect(pRes.status).toBe(200);
			const patched = (await pRes.json()) as {
				task: TaskRow & { needs_by: { id: string } | null };
			};
			expect(patched.task.needs).toEqual([dep.id]);
			expect(patched.task.needs_by?.id).toBe("codex:ada");
		} finally {
			await server.close();
			await store.close();
		}
	});

	test("MCP peer_tasks supports assign + for/needs while keeping strictly 8 tools", async () => {
		const dir = makeTempDir("pb-tp-mcp-");
		const dbPath = join(dir, "bus.sqlite");
		const proc = spawn(process.execPath, [SRC_MCP_BIN, "--backend", "sqlite", "--path", dbPath, "--name", "m3"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PEER_BUS_URL: "", NEON_URL: "" },
		});
		let buf = "";
		let nextReqId = 1;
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
					const id = typeof parsed.id === "number" ? parsed.id : -1;
					const w = waiters.get(id);
					if (w) {
						waiters.delete(id);
						w(parsed);
					}
				}
				idx = buf.indexOf("\n");
			}
		});
		const rpc = (method: string, params: Record<string, unknown> = {}) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const id = nextReqId++;
				const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000);
				waiters.set(id, (res) => {
					clearTimeout(t);
					resolve(res);
				});
				proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		try {
			await rpc("initialize", { protocolVersion: "2025-03-26" });
			const listed = await rpc("tools/list");
			expect((listed.result as { tools: unknown[] }).tools).toHaveLength(8);

			const t1 = await rpc("tools/call", {
				name: "peer_tasks",
				arguments: { action: "create", title: "Dep 1" },
			});
			expect((t1.result as { isError?: boolean }).isError).not.toBe(true);

			const t2 = await rpc("tools/call", {
				name: "peer_tasks",
				arguments: { action: "create", title: "Work 2", for: "fixer" },
			});
			expect((t2.result as { isError?: boolean }).isError).not.toBe(true);

			const upd = await rpc("tools/call", {
				name: "peer_tasks",
				arguments: { action: "update", id: 2, needs: [1] },
			});
			expect((upd.result as { isError?: boolean }).isError).not.toBe(true);

			const pooled = await rpc("tools/call", {
				name: "peer_tasks",
				arguments: { action: "assign", id: 2, pool: true },
			});
			expect((pooled.result as { isError?: boolean }).isError).not.toBe(true);
			expect((pooled.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("open pool");

			const detail = await rpc("tools/call", {
				name: "peer_tasks",
				arguments: { action: "get", id: 2 },
			});
			const txt = (detail.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
			expect(txt).toContain("for: open pool");
			expect(txt).toContain("released_by:");
			expect(txt).toContain("needs_by:");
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
	});

	test("CLI tasks assign, update --needs/--clear-needs & stdin '-' for --reason/--note/--body/complete work cleanly", async () => {
		const dir = makeTempDir("pb-tp-cli-");
		const dbPath = join(dir, "bus.sqlite");
		const seed = new SqliteBusStore(dbPath);
		await seed.migrate();
		await seed.heartbeat(
			{ id: "codex:worker", name: "worker@hades", host: "hades", agent: "codex" },
			{ status: "idle" },
		);
		await seed.close();

		const runCli = (args: string[], input?: string) =>
			spawnSync(process.execPath, [CLI_BUS_BIN, "--backend", "sqlite", "--path", dbPath, ...args], {
				encoding: "utf8",
				input,
				env: { ...process.env, PEER_BUS_URL: "", NEON_URL: "" },
			});

		// Create dep & targeted task
		const c0 = runCli(["tasks", "create", "Base dep", "--json"]);
		expect(c0.status).toBe(0);
		const t0 = JSON.parse(c0.stdout) as TaskRow;

		const c1 = runCli(["tasks", "create", "Ship v1.8", "--for", "fixer", "--json"]);
		expect(c1.status).toBe(0);
		const t1 = JSON.parse(c1.stdout) as TaskRow;
		expect(extractTaskProvenance(t1.meta)?.for).toBe("fixer");

		// Update --needs and then --clear-needs
		const u1 = runCli(["tasks", "update", String(t1.id), "--needs", String(t0.id), "--json"]);
		expect(u1.status).toBe(0);
		const t1Needs = JSON.parse(u1.stdout) as TaskRow;
		expect(t1Needs.needs).toEqual([t0.id]);
		expect(extractTaskProvenance(t1Needs.meta)?.needs_by).not.toBeNull();

		const u2 = runCli(["tasks", "update", String(t1.id), "--clear-needs", "--json"]);
		expect(u2.status).toBe(0);
		const t1Cleared = JSON.parse(u2.stdout) as TaskRow;
		expect(t1Cleared.needs).toEqual([]);
		expect(extractTaskProvenance(t1Cleared.meta)?.needs_by).toBeNull();

		// Return to pool via `tasks assign --pool <id>` (verifying --pool is boolean and does not swallow <id>)
		const a1 = runCli(["tasks", "assign", "--pool", String(t1.id), "--json"]);
		expect(a1.status).toBe(0);
		const t1Pooled = JSON.parse(a1.stdout) as TaskRow;
		expect(extractTaskProvenance(t1Pooled.meta)?.for).toBeNull();
		expect(extractTaskProvenance(t1Pooled.meta)?.released_by).not.toBeNull();

		// Claim as worker@hades, hold with --reason - from stdin, approve with --note - from stdin, complete with - from stdin
		const cl = runCli(["tasks", "claim", String(t1.id), "--as", "worker@hades", "--json"]);
		expect(cl.status).toBe(0);
		const claimed = JSON.parse(cl.stdout) as TaskRow;

		const held = runCli(
			["tasks", "hold", String(t1.id), "--epoch", String(claimed.epoch), "--reason", "-", "--as", "worker@hades", "--json"],
			"Line 1 reason\nLine 2 reason\n",
		);
		expect(held.status, held.stderr).toBe(0);
		const heldTask = JSON.parse(held.stdout) as TaskRow;
		expect((heldTask.meta.approval as { prompt: string }).prompt).toBe("Line 1 reason\nLine 2 reason");

		const app = runCli(
			["tasks", "approve", String(t1.id), "--note", "-", "--json"],
			"Approved line 1\nApproved line 2\n",
		);
		expect(app.status, app.stderr).toBe(0);
		const approvedTask = JSON.parse(app.stdout) as TaskRow;
		expect((approvedTask.meta.approval as { note: string }).note).toBe("Approved line 1\nApproved line 2");

		const done = runCli(
			["tasks", "complete", String(t1.id), "--epoch", String(approvedTask.epoch), "-", "--as", "worker@hades", "--json"],
			"result line one\nresult line two\n",
		);
		expect(done.status, done.stderr).toBe(0);
		const doneTask = JSON.parse(done.stdout) as TaskRow;
		expect(doneTask.result).toBe("result line one\nresult line two");

		// Reserve with --body - from stdin (use PEER_BUS_PATH env since reserve also reads --path)
		const resv = spawnSync(
			process.execPath,
			[CLI_BUS_BIN, "--backend", "sqlite", "tasks", "reserve", "src/foo.ts", "--body", "-", "--json"],
			{
				encoding: "utf8",
				input: "Reserved for refactor\nStep 2\n",
				env: { ...process.env, PEER_BUS_PATH: dbPath, PEER_BUS_URL: "", NEON_URL: "" },
			},
		);
		expect(resv.status, resv.stderr).toBe(0);
		const resvTask = JSON.parse(resv.stdout) as TaskRow;
		expect(resvTask.body).toBe("Reserved for refactor\nStep 2");
	}, 30_000);
});
