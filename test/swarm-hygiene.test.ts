import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { shouldPushAgyMessage } from "../src/agy.ts";
import { formatMessage } from "../src/format.ts";
import { MarkdownBusStore } from "../src/store/md.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";
import type { Identity, MessageRow, SessionRow, TaskRow } from "../src/store/types.ts";
import {
	analyzeThreadChatter,
	formatWatchdogReport,
	inspectSwarmHealth,
	isHandoffV1Data,
	isMessagePinned,
	isPoliteNoopText,
	renderHandoffV1Compact,
	validateHandoffV1,
	type HandoffV1Packet,
} from "../src/swarm.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-swarm-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const ALICE: Identity = { id: "s-alice", name: "alice@hades", host: "hades", agent: "codex", cwd: "/repo" };
const BOB: Identity = { id: "s-bob", name: "bob@sparks", host: "sparks", agent: "claude-code", cwd: "/repo" };

function validHandoff(overrides: Partial<HandoffV1Packet> = {}): HandoffV1Packet {
	return {
		schema: "handoff/v1",
		id: "auth_refactor_h1",
		version: 1,
		task: {
			id: "T-42",
			title: "Migrate JWT verification to EdDSA",
			from_agent: "alice@hades",
			to_agent: "bob@sparks",
			next_action: "Run integration tests against staging JWKS",
		},
		status: "ready_for_review",
		facts: [
			{ key: "jwt_alg_old", value: "HS256", status: "superseded" },
			{ key: "jwt_alg", value: "EdDSA", status: "active", supersedes: "jwt_alg_old" },
			{ key: "strict_aud", value: true, status: "active" },
		],
		decisions: [{ id: "D-1", summary: "Use Ed25519 keys via node:crypto", status: "accepted" }],
		blockers: [],
		files: [{ path: "src/auth/verify.ts", action: "modified" }],
		checks: [{ name: "unit", outcome: "pass" }],
		...overrides,
	};
}

describe("handoff/v1 typed packet validation & dual compact rendering", () => {
	it("accepts valid handoff/v1 and separates active vs retired facts in compact render", () => {
		const raw = validHandoff();
		expect(isHandoffV1Data(raw)).toBe(true);
		const validated = validateHandoffV1(raw);
		expect(validated.id).toBe("auth_refactor_h1");

		const rendered = renderHandoffV1Compact(validated);
		expect(rendered).toContain("[handoff/v1 auth_refactor_h1@v1 status=ready_for_review task=T-42");
		expect(rendered).toContain('facts(active): jwt_alg="EdDSA"; strict_aud=true');
		expect(rendered).toContain('facts(do-not-use): jwt_alg_old[superseded]="HS256"');
		expect(rendered).toContain("files: modified:src/auth/verify.ts");
		expect(rendered).toContain("checks: unit=pass");

		// formatMessage automatically uses renderHandoffV1Compact for handoff/v1 payloads
		const msg: MessageRow = {
			id: 7,
			ts: new Date().toISOString(),
			from_id: ALICE.id,
			from_name: ALICE.name,
			to_id: BOB.id,
			kind: "note",
			text: "Handing off EdDSA migration",
			reply_to: null,
			meta: { data: validated },
		};
		const formatted = formatMessage(msg, BOB.id);
		expect(formatted).toContain("facts(do-not-use)");
		expect(formatted).not.toContain('"schema":"handoff/v1"');
	});

	it("enforces sig-dsl-kit semantic invariants (blocked, done, supersedes, path traversal)", () => {
		expect(() => validateHandoffV1(validHandoff({ status: "blocked", blockers: [] }))).toThrow(
			/status='blocked' requires at least 1 unresolved blocker/,
		);
		expect(() =>
			validateHandoffV1(
				validHandoff({
					status: "done",
					checks: [{ name: "e2e", outcome: "fail" }],
				}),
			),
		).toThrow(/status='done' forbids unresolved blockers and failed checks/);
		expect(() =>
			validateHandoffV1(
				validHandoff({
					facts: [{ key: "a", value: 1, status: "active", supersedes: "missing_key" }],
				}),
			),
		).toThrow(/supersedes 'missing_key'/);
		expect(() =>
			validateHandoffV1(
				validHandoff({
					files: [{ path: "../secrets.env", action: "read" }],
				}),
			),
		).toThrow(/invalid file entry/);
		expect(() =>
			validateHandoffV1(
				validHandoff({
					files: [{ path: "/etc/passwd", action: "read" }],
				}),
			),
		).toThrow(/invalid file entry/);
	});
});

describe("Shared CAS Blackboard pins survive prune across SQLite & Markdown", () => {
	for (const kind of ["sqlite", "md"] as const) {
		it(`preserves pinned messages during pruneAll(0) and filters pinnedOnly (${kind})`, async () => {
			const dir = makeTmp();
			const store =
				kind === "sqlite"
					? new SqliteBusStore(join(dir, "bus.sqlite"))
					: new MarkdownBusStore(join(dir, "bus-md"));
			try {
				await store.migrate();
				await store.heartbeat(ALICE, { status: "idle" });
				await store.heartbeat(BOB, { status: "idle" });

				const pinned = await store.send(ALICE, "#arch", "note", "ADR-1: zero runtime deps forever", {
					labels: { pin: "adr" },
				});
				const unpinned = await store.send(ALICE, "#arch", "note", "ephemeral chatter");

				const onlyPins = await store.recent(BOB.id, 20, { pinnedOnly: true });
				expect(onlyPins.map((m) => m.id)).toEqual([pinned.id]);
				expect(isMessagePinned(onlyPins[0]!)).toBe(true);

				// Make both messages appear old enough for pruneAll(0) (wait 15ms so ts < cutoff)
				await new Promise((r) => setTimeout(r, 15));
				const report = await store.pruneAll(0);
				expect(report.messages).toBeGreaterThanOrEqual(1);

				expect(await store.getMessage(pinned.id)).not.toBeNull();
				expect(await store.getMessage(unpinned.id)).toBeNull();
			} finally {
				await store.close();
			}
		});
	}
});

describe("Anti-chatter loop circuit-breaker", () => {
	const mkRow = (id: number, fromId: string, text: string, tsOffsetMs = 0): MessageRow => ({
		id,
		ts: new Date(Date.now() - tsOffsetMs).toISOString(),
		from_id: fromId,
		from_name: fromId,
		to_id: null,
		kind: "reply",
		text,
		reply_to: id > 1 ? id - 1 : null,
		meta: {},
	});

	it("detects polite no-op acks and suppresses wakeups", () => {
		expect(isPoliteNoopText("Thanks!")).toBe(true);
		expect(isPoliteNoopText("LGTM")).toBe(true);
		expect(isPoliteNoopText("Can you check `src/auth.ts`?")).toBe(false);

		const res = analyzeThreadChatter({
			thread: [mkRow(1, BOB.id, "PR #42 merged")],
			senderId: ALICE.id,
			kind: "reply",
			text: "Sounds good!",
		});
		expect(res.tripped).toBe(true);
		expect(res.reason).toBe("polite_noop");
		expect(res.suppressWake).toBe(true);
	});

	it("trips pair_cap after 4 alternating agent turns and resets after human input", () => {
		const thread = [
			mkRow(1, ALICE.id, "Check migration?", 40_000),
			mkRow(2, BOB.id, "Looks ok, check index?", 30_000),
			mkRow(3, ALICE.id, "Index added, check lock?", 20_000),
			mkRow(4, BOB.id, "Lock checked, check tests?", 10_000),
		];
		const tripped = analyzeThreadChatter({
			thread,
			senderId: ALICE.id,
			kind: "reply",
			text: "Tests pass, double check?",
			pairCap: 4,
		});
		expect(tripped.tripped).toBe(true);
		expect(tripped.reason).toBe("pair_cap");
		expect(tripped.suppressWake).toBe(true);

		// Human intervention resets the counter
		const withHuman = [...thread, mkRow(5, "cli:dan", "Carry on with staging deploy", 5_000)];
		const reset = analyzeThreadChatter({
			thread: withHuman,
			senderId: ALICE.id,
			kind: "reply",
			text: "Deploying staging now",
			pairCap: 4,
		});
		expect(reset.tripped).toBe(false);
	});

	it("never suppresses steer kind and suppresses agy push when loop_guard.suppressWake is set", () => {
		const steerRes = analyzeThreadChatter({
			thread: [mkRow(1, BOB.id, "ok")],
			senderId: ALICE.id,
			kind: "steer",
			text: "Thanks!",
		});
		expect(steerRes.tripped).toBe(false);

		const guardedRow = mkRow(10, ALICE.id, "Sounds good");
		guardedRow.kind = "ask";
		guardedRow.to_id = BOB.id;
		guardedRow.meta = { loop_guard: { tripped: true, suppressWake: true, reason: "polite_noop" } };
		expect(shouldPushAgyMessage(guardedRow, BOB.id, null)).toBe(false);
	});
});

describe("Swarm Stall Watchdog & Decisions Needed brief", () => {
	it("classifies decisions_needed, orphaned_claims, idle_ready, and deadlocked_dependencies", () => {
		const now = Date.now();
		const ago = (min: number) => new Date(now - min * 60_000).toISOString();
		const ahead = (min: number) => new Date(now + min * 60_000).toISOString();

		const sessions: SessionRow[] = [
			{
				id: ALICE.id,
				name: ALICE.name,
				host: "hades",
				agent: "codex",
				cwd: "/repo",
				model: null,
				pid: 1,
				status: "idle",
				label: null,
				activity: null,
				version: null,
				started_at: ago(60),
				last_seen: ago(0),
				age_seconds: 5,
			},
		];

		const baseTask = (id: number, overrides: Partial<TaskRow>): TaskRow => ({
			id,
			title: `Task ${id}`,
			body: "",
			status: "open",
			channel: "dev",
			labels: {},
			needs: [],
			created_by_id: ALICE.id,
			created_by_name: ALICE.name,
			claimed_by_id: null,
			claimed_by_name: null,
			lease_expires_at: null,
			epoch: 0,
			result: null,
			meta: {},
			ts: ago(30),
			updated_at: ago(20),
			...overrides,
		});

		const tasks: TaskRow[] = [
			baseTask(1, {
				status: "waiting_human",
				claimed_by_id: ALICE.id,
				claimed_by_name: ALICE.name,
				meta: { approval: { prompt: "Approve prod DB migration?" } },
			}),
			baseTask(2, {
				status: "claimed",
				claimed_by_id: "s-dead-worker",
				claimed_by_name: "dead@sparks",
				lease_expires_at: ahead(10),
				epoch: 1,
			}),
			baseTask(3, {
				status: "open",
				updated_at: ago(25),
			}),
			baseTask(4, { status: "failed", result: "oom" }),
			baseTask(5, { status: "open", needs: [4] }),
		];

		const report = inspectSwarmHealth(sessions, tasks, { nowMs: now, staleReadyMinutes: 10 });
		expect(report.decisions_needed.map((i) => i.task_id)).toEqual([1]);
		expect(report.orphaned_claims.map((i) => i.task_id)).toEqual([2]);
		expect(report.idle_ready.map((i) => i.task_id)).toEqual([3]);
		expect(report.deadlocked_dependencies.map((i) => i.task_id)).toEqual([5]);

		const formatted = formatWatchdogReport(report);
		expect(formatted).toContain("DECISIONS NEEDED (waiting_human) (1)");
		expect(formatted).toContain("Approve prod DB migration?");
		expect(formatted).toContain("ORPHANED CLAIMS");
		expect(formatted).toContain("DEADLOCKED DEPENDENCIES");
		expect(formatted).toContain("IDLE UNCLAIMED READY TASKS");
	});
});
