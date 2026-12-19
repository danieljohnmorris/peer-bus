import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClaudePreToolUseFast } from "../src/claude.ts";
import {
	buildReservationsBySession,
	checkLocalReservationCollision,
	extractEditedPathsFromToolInput,
	pathsOverlap,
	syncLocalReservationCache,
} from "../src/reservations.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
	type DbClient,
} from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-res-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Slice 2: Advisory file / path reservation leases & <2ms PreToolUse collision guard", () => {
	test("pathsOverlap accurately handles exact paths, directory prefixes, and globs without false positives", () => {
		expect(pathsOverlap("src/auth.ts", "src/auth.ts")).toBe(true);
		expect(pathsOverlap("src/auth/", "src/auth/login.ts")).toBe(true);
		expect(pathsOverlap("src/auth/login.ts", "src/auth/")).toBe(true);
		expect(pathsOverlap("src/*.ts", "src/auth.ts")).toBe(true);
		expect(pathsOverlap("src/*.ts", "src/sub/auth.ts")).toBe(false);
		expect(pathsOverlap("src/*.ts", "src/*.md")).toBe(false);
		expect(pathsOverlap("src/**", "src/deep/nested/file.ts")).toBe(true);
		expect(pathsOverlap("src/auth/", "src/billing/")).toBe(false);
		expect(pathsOverlap("src/auth.ts", "src/auth2.ts")).toBe(false);
	});

	test("extractEditedPathsFromToolInput handles Claude Edit/Write/MultiEdit and Codex apply_patch", () => {
		expect(extractEditedPathsFromToolInput("Edit", { file_path: "src/a.ts" })).toEqual(["src/a.ts"]);
		expect(
			extractEditedPathsFromToolInput("MultiEdit", {
				edits: [{ file_path: "src/a.ts" }, { file_path: "src/b.ts" }],
			}),
		).toEqual(["src/a.ts", "src/b.ts"]);
		expect(
			extractEditedPathsFromToolInput("apply_patch", {
				input: "*** Begin Patch\n*** Update File: src/store/sqlite.ts\n*** Add File: src/new.ts\n*** End Patch",
			}),
		).toEqual(["src/store/sqlite.ts", "src/new.ts"]);
		expect(extractEditedPathsFromToolInput("Read", { file_path: "src/a.ts" })).toEqual([]);
	});

	for (const kind of ["sqlite", "md"] as const) {
		test(`${kind}: exclusive reservations reject overlaps atomically, allow shared/disjoint/expired/re-entry`, async () => {
			const dir = makeTempDir();
			const store: BusStore =
				kind === "sqlite"
					? new SqliteBusStore(join(dir, "bus.sqlite"))
					: new MarkdownBusStore(join(dir, "md-bus"));
			await store.migrate();
			try {
				const t0 = 1_800_000_000_000;
				const alice = { id: "s-alice", name: "alice@h#1" };
				const bob = { id: "s-bob", name: "bob@h#2" };

				// 1. Alice reserves src/auth/ exclusively
				const r1 = await store.reserveTask(alice, {
					paths: ["src/auth/"],
					repo: "acme/app",
					leaseSeconds: 60,
					nowMs: t0,
				});
				expect(r1.status).toBe("claimed");
				expect(r1.epoch).toBe(1);

				// 2. Bob attempting overlapping file in same repo fails with BusError("conflict")
				await expect(
					store.reserveTask(bob, {
						paths: ["src/auth/login.ts"],
						repo: "acme/app",
						leaseSeconds: 60,
						nowMs: t0 + 1000,
					}),
				).rejects.toMatchObject({ code: "conflict" });

				// 3. Bob reserving same path in DIFFERENT repo succeeds!
				const otherRepo = await store.reserveTask(bob, {
					paths: ["src/auth/login.ts"],
					repo: "acme/other-service",
					leaseSeconds: 60,
					nowMs: t0 + 1000,
				});
				expect(otherRepo.status).toBe("claimed");

				// 4. Bob reserving disjoint directory in same repo succeeds!
				const disjoint = await store.reserveTask(bob, {
					paths: ["src/billing/"],
					repo: "acme/app",
					leaseSeconds: 60,
					nowMs: t0 + 1000,
				});
				expect(disjoint.status).toBe("claimed");

				// 5. buildReservationsBySession maps holders cleanly for peer_sessions
				const map = buildReservationsBySession(await store.listTasks({ status: "all", nowMs: t0 + 2000 }), t0 + 2000);
				expect(map[alice.id]).toEqual(["src/auth/"]);
				expect(map[bob.id]).toContain("src/billing/");

				// 6. After Alice's lease expires, Bob can claim the overlapping path cleanly!
				const takeover = await store.reserveTask(bob, {
					paths: ["src/auth/login.ts"],
					repo: "acme/app",
					leaseSeconds: 60,
					nowMs: t0 + 65_000,
				});
				expect(takeover.claimed_by_id).toBe(bob.id);
			} finally {
				await store.close();
			}
		});
	}

	test("SQLite 10-way concurrent reserveTask race allows strictly 1 winner and 9 conflicts", async () => {
		const dir = makeTempDir();
		const dbPath = join(dir, "race.sqlite");
		const init = new SqliteBusStore(dbPath);
		await init.migrate();
		await init.close();

		const stores = Array.from({ length: 10 }, () => new SqliteBusStore(dbPath));
		try {
			const results = await Promise.allSettled(
				stores.map((s, i) =>
					s.reserveTask(
						{ id: `w-${i}`, name: `worker-${i}@h#${i}` },
						{ paths: ["src/store/sqlite.ts"], repo: "acme/peer-bus", leaseSeconds: 120 },
					),
				),
			);
			const winners = results.filter((r) => r.status === "fulfilled");
			const conflicts = results.filter(
				(r) => r.status === "rejected" && r.reason instanceof BusError && r.reason.code === "conflict",
			);
			expect(winners).toHaveLength(1);
			expect(conflicts).toHaveLength(9);
		} finally {
			await Promise.all(stores.map((s) => s.close()));
		}
	});

	test("Zero-DB <2ms PreToolUse reservation guard warns by default and denies under PEER_BUS_RESERVATION_MODE=enforce", async () => {
		const dir = makeTempDir();
		const stateDir = join(dir, "state");
		const repoDir = join(dir, "repo");
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(repoDir, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/repo.git\n');

		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		try {
			const codex = { id: "codex:1", name: "codex@h#1" };
			await store.reserveTask(codex, { paths: ["src/auth/"], repo: "acme/repo", leaseSeconds: 600 });
			syncLocalReservationCache(await store.listTasks({ status: "all" }), stateDir);

			// Direct check matches nested file under src/auth/
			const hit = checkLocalReservationCollision(join(repoDir, "src/auth/jwt.ts"), repoDir, "claude:sess-2", stateDir);
			expect(hit?.holder_name).toBe("codex@h#1");

			// Holder editing its own reserved file sees zero collision!
			expect(checkLocalReservationCollision(join(repoDir, "src/auth/jwt.ts"), repoDir, "codex:1", stateDir)).toBeNull();

			// Claude PreToolUse emits non-blocking additionalContext by default
			const warnOut = handleClaudePreToolUseFast(
				{
					hook_event_name: "PreToolUse",
					session_id: "sess-2",
					cwd: repoDir,
					tool_name: "Edit",
					tool_input: { file_path: join(repoDir, "src/auth/jwt.ts") },
				},
				{ stateDir, env: {} },
			) as { hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string } };
			expect(warnOut.hookSpecificOutput?.additionalContext).toContain("ADVISORY LOCK");
			expect(warnOut.hookSpecificOutput?.additionalContext).toContain("codex@h#1");
			expect(warnOut.hookSpecificOutput?.permissionDecision).toBeUndefined();

			// Enforce mode denies colliding edit!
			const denyOut = handleClaudePreToolUseFast(
				{
					hook_event_name: "PreToolUse",
					session_id: "sess-2",
					cwd: repoDir,
					tool_name: "Edit",
					tool_input: { file_path: join(repoDir, "src/auth/jwt.ts") },
				},
				{ stateDir, env: { PEER_BUS_RESERVATION_MODE: "enforce" } },
			) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
			expect(denyOut.hookSpecificOutput?.permissionDecision).toBe("deny");
			expect(denyOut.hookSpecificOutput?.permissionDecisionReason).toContain("codex@h#1");
		} finally {
			await store.close();
		}
	});

	test("PostgresBusStore.reserveTask uses per-repo pg_advisory_xact_lock and rejects overlaps", async () => {
		const queries: string[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/where status in \('claimed', 'waiting_human'\)/i.test(norm)) {
					return [
						{
							id: 7,
							ts: "2026-12-19T00:00:00.000Z",
							updated_at: "2026-12-19T00:00:00.000Z",
							title: "Reserve src/auth/",
							body: "",
							channel: null,
							labels: {},
							status: "claimed",
							created_by_id: "alice",
							created_by_name: "alice@h#1",
							claimed_by_id: "alice",
							claimed_by_name: "alice@h#1",
							lease_expires_at: new Date(Date.now() + 600_000).toISOString(),
							epoch: 1,
							needs: [],
							result: null,
							meta: { reservation: { repo: "acme/app", paths: ["src/auth/"], exclusive: true } },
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
		await expect(
			pg.reserveTask({ id: "bob", name: "bob@h#2" }, { paths: ["src/auth/login.ts"], repo: "acme/app" }),
		).rejects.toMatchObject({ code: "conflict" });
		expect(queries.some((q) => /pg_advisory_xact_lock/i.test(q))).toBe(true);
	});
});
