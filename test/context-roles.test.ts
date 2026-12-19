import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetOutput, detectEnvironmentMeta, detectGitContext } from "../src/context.ts";
import { formatRoster } from "../src/format.ts";
import {
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type BusStore,
	type DbClient,
} from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-ctx-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Slice 1: Git/Rex context detection, roles/capabilities anycast, persistent seats, and output budgeting", () => {
	test("detectGitContext handles standard repos and linked git worktrees without spawning git", () => {
		const dir = makeTempDir();
		const repoDir = join(dir, "my-service");
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/feat/roles\n");
		writeFileSync(
			join(repoDir, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:acme/my-service.git\n',
		);

		const sub = join(repoDir, "src", "api");
		mkdirSync(sub, { recursive: true });
		const ctx = detectGitContext(sub);
		expect(ctx.repo).toBe("acme/my-service");
		expect(ctx.branch).toBe("feat/roles");
		expect(ctx.rootDir).toBe(repoDir);

		// Linked worktree (.git file pointing to gitdir + commondir)
		const wtGitDir = join(repoDir, ".git", "worktrees", "wt1");
		const wtDir = join(dir, "wt1");
		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(wtDir, { recursive: true });
		writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
		writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/fix/wt-branch\n");
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");

		const wtCtx = detectGitContext(wtDir);
		expect(wtCtx.repo).toBe("acme/my-service");
		expect(wtCtx.branch).toBe("fix/wt-branch");

		const envMeta = detectEnvironmentMeta(wtDir, {
			REX_BLOCK: "block:1234",
			REX_SESSION: "session:abcd",
		});
		expect(envMeta).toEqual({
			repo: "acme/my-service",
			branch: "fix/wt-branch",
			rex_block: "block:1234",
			rex_session: "session:abcd",
		});
	});

	test("budgetOutput preserves short text untouched and truncates huge outputs with SHA-256 digest", () => {
		expect(budgetOutput("hello world", { maxBytes: 1024 })).toBe("hello world");
		const big = Array.from({ length: 120 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join("\n");
		const clipped = budgetOutput(big, { maxBytes: 1024, hint: "filter by channel" });
		expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(1024);
		expect(clipped).toMatch(/truncated: showed <=1024\/\d+ bytes, digest=sha256:[0-9a-f]{16}; filter by channel/);
	});

	for (const kind of ["sqlite", "md"] as const) {
		test(`${kind}: role:<role> anycast prefers idle peers, seat:<seat> transfers exclusively with channel inheritance`, async () => {
			const dir = makeTempDir();
			const store: BusStore =
				kind === "sqlite"
					? new SqliteBusStore(join(dir, "bus.sqlite"))
					: new MarkdownBusStore(join(dir, "md-bus"));
			await store.migrate();
			try {
				const host = localHost();
				const chief = { id: "s-chief", name: "chief@h#01", host, agent: "omp", pid: process.pid };
				const revBusy = { id: "s-rev-busy", name: "rev1@h#02", host, agent: "codex", pid: process.pid };
				const revIdle = { id: "s-rev-idle", name: "rev2@h#03", host, agent: "claude-code", pid: process.pid };
				const replacement = { id: "s-new-seat", name: "rev3@h#04", host, agent: "agy", pid: process.pid };

				await store.heartbeat(chief, { status: "working", label: "coordinating", meta: { repo: "acme/app", branch: "main" } });
				await store.heartbeat(revBusy, { status: "working", label: "reviewing PR #1" });
				await store.heartbeat(revIdle, { status: "idle", label: "waiting for PRs" });
				await store.heartbeat(replacement, { status: "idle", label: "fresh after /clear" });

				await store.setSessionProfile(revBusy.id, { role: "reviewer", capabilities: ["security", "ts"], seat: "review" });
				await store.setSessionChannels(revBusy.id, ["prs", "security"]);
				await store.setSessionProfile(revIdle.id, { role: "reviewer", capabilities: ["postgres"] });

				// role:reviewer anycast picks the IDLE reviewer over the working one!
				const sentByRole = await store.send(chief, "role:reviewer", "ask", "Please check PR #2");
				expect(sentByRole.recipients).toHaveLength(1);
				expect(sentByRole.recipients[0]!.id).toBe(revIdle.id);

				// role:security matches capability on revBusy
				const sentByCap = await store.send(chief, "role:security", "ask", "Audit token validation");
				expect(sentByCap.recipients[0]!.id).toBe(revBusy.id);

				// seat:review routes to revBusy initially
				const sentSeat1 = await store.send(chief, "seat:review", "note", "Pinned seat note 1");
				expect(sentSeat1.recipients[0]!.id).toBe(revBusy.id);

				// Replacement claims seat:review -> exclusively transferred + inherits #prs/#security channels!
				const claimed = await store.setSessionProfile(replacement.id, { seat: "review", role: "reviewer" });
				expect(claimed?.seat).toBe("review");
				expect(claimed?.channels).toEqual(["prs", "security"]);

				const sentSeat2 = await store.send(chief, "seat:review", "note", "Handoff after /clear");
				expect(sentSeat2.recipients[0]!.id).toBe(replacement.id);

				// Previous holder no longer holds seat:review
				const oldHolder = (await store.findSessions(revBusy.id))[0];
				expect(oldHolder?.seat ?? null).toBeNull();

				// formatRoster renders role, seat, repo@branch cleanly
				const roster = formatRoster(await store.listSessions(20), chief.id);
				expect(roster).toContain("role:reviewer");
				expect(roster).toContain("seat:review");
				expect(roster).toContain("acme/app@main");
			} finally {
				await store.close();
			}
		});
	}

	test("SQLite tolerates Sentinel integer epoch-ms timestamps on read without NaN", async () => {
		const dir = makeTempDir();
		const dbPath = join(dir, "sentinel-interop.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		try {
			// Inject a Sentinel-shaped numeric timestamp directly into SQLite
			const nowMs = Date.now();
			const db = (store as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db;
			db.prepare(
				"INSERT INTO sessions (id, name, host, status, started_at, last_seen, meta) VALUES (?1, ?2, ?3, 'idle', ?4, ?4, '{}')",
			).run("sentinel:1", "sensor@spark#1", "spark", nowMs);
			const rows = await store.listSessions(20);
			const found = rows.find((r) => r.id === "sentinel:1");
			expect(found).toBeDefined();
			expect(found?.age_seconds).toBeLessThan(10);
			expect(found?.last_seen).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		} finally {
			await store.close();
		}
	});

	test("PostgresBusStore.setSessionProfile transfers seat atomically with FOR UPDATE", async () => {
		const queries: string[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
				const norm = sql.replace(/\s+/g, " ").trim();
				queries.push(norm);
				if (/from bus\.sessions where id = \$1 for update/i.test(norm)) {
					return [
						{
							id: "pg-s2",
							name: "s2@h#2",
							host: "h",
							agent: "codex",
							cwd: "/repo",
							model: null,
							label: null,
							activity: null,
							status: "idle",
							pid: null,
							version: null,
							meta: {},
							started_at: "2026-12-19T00:00:00.000Z",
							last_seen: "2026-12-19T00:00:00.000Z",
							age_seconds: 1,
						} as T,
					];
				}
				if (/lower\(coalesce\(meta->>'seat'/i.test(norm)) {
					return [{ id: "pg-s1", meta: { seat: "backend", channels: ["api"] } } as T];
				}
				if (/update bus\.sessions set meta = \$2/i.test(norm)) {
					return [
						{
							id: "pg-s2",
							name: "s2@h#2",
							host: "h",
							agent: "codex",
							cwd: "/repo",
							model: null,
							label: null,
							activity: null,
							status: "idle",
							pid: null,
							version: null,
							meta: { seat: "backend", role: "engineer", channels: ["api"] },
							started_at: "2026-12-19T00:00:00.000Z",
							last_seen: "2026-12-19T00:00:00.000Z",
							age_seconds: 1,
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
		const updated = await pg.setSessionProfile("pg-s2", { seat: "backend", role: "engineer" });
		expect(updated?.seat).toBe("backend");
		expect(updated?.role).toBe("engineer");
		expect(updated?.channels).toEqual(["api"]);
		expect(queries.some((q) => /meta - 'seat'/i.test(q))).toBe(true);
	});
});
