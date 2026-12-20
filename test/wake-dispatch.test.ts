import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { shouldPushAgyMessage } from "../src/agy.ts";
import { claudeStateDir, claudeWatchTick, handleClaudeHookEvent } from "../src/claude.ts";
import { codexWatchTick } from "../src/codex.ts";
import { checkLocalReservationCollision } from "../src/reservations.ts";
import { isWakeSuppressed } from "../src/security.ts";
import { drainSpoolMessages } from "../src/spool.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";
import type { Identity, MessageRow } from "../src/store/types.ts";
import { isWakeableUrgentMessage } from "../src/wake.ts";
import {
	dispatchLocalWake,
	syncCrossMachineReservations,
	type ReservationSyncTracker,
} from "../src/wake-dispatch.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-wakedisp-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function mkMsg(overrides: Partial<MessageRow> = {}): MessageRow {
	return {
		id: 42,
		ts: new Date().toISOString(),
		from_id: "s-sender",
		from_name: "sender@sparks",
		to_id: "s-target",
		kind: "ask",
		text: "Can you verify auth tests?",
		reply_to: null,
		labels: {},
		meta: {},
		...overrides,
	};
}

const okRexExec = (_bin: string, args: string[]) => {
	if (args.includes("modes")) return JSON.stringify({ screen: "primary" });
	if (args.includes("program_status")) return JSON.stringify({ records: [{ state: "idle" }] });
	if (args.includes("process")) return JSON.stringify({ foreground: { pid: 99, name: "codex" } });
	return "ok";
};

describe("End-to-end board.author.wake=none & author.wake=none wake suppression", () => {
	it("suppresses wakes uniformly across agy, claude, codex, wait-wake, and dispatchLocalWake", async () => {
		const dir = makeTmp();
		const stateDir = join(dir, "state");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		const sender: Identity = { id: "s-sender", name: "sender@hades", host: "hades", agent: "codex", cwd: dir };
		const claudeId = "claude-wake-1";
		const codexId = "codex-wake-1";
		const claudeIdent: Identity = { id: `claude:${claudeId}`, name: "c@hades", host: "hades", agent: "claude-code", cwd: dir };
		const codexIdent: Identity = { id: `codex:${codexId}`, name: "x@hades", host: "hades", agent: "codex", cwd: dir };

		const boardWakeNone = mkMsg({ id: 101, labels: { "board.author.wake": "none" } });
		const authorWakeNone = mkMsg({ id: 102, labels: { "author.wake": "none" } });
		expect(isWakeSuppressed(boardWakeNone)).toBe(true);
		expect(isWakeSuppressed(authorWakeNone)).toBe(true);
		expect(shouldPushAgyMessage(boardWakeNone, "s-target", null)).toBe(false);
		expect(shouldPushAgyMessage(authorWakeNone, "s-target", null)).toBe(false);
		expect(isWakeableUrgentMessage(boardWakeNone, "s-target")).toBe(false);
		expect(isWakeableUrgentMessage(authorWakeNone, "s-target")).toBe(false);

		try {
			await store.migrate();
			await store.heartbeat(sender, { status: "idle" });
			await store.heartbeat(claudeIdent, { status: "idle" });
			await store.heartbeat(codexIdent, { status: "idle" });

			// Claude: steer with board.author.wake=none goes to passive pending (NOT steer spool) and does NOT block Stop
			await store.send(sender, claudeIdent.id, "steer", "Do not interrupt me", {
				labels: { "board.author.wake": "none" },
			});
			const cTick = await claudeWatchTick(store, claudeIdent, claudeId, stateDir);
			expect(cTick.steers).toBe(0);
			expect(cTick.pending).toBe(1);
			const stopOut = await handleClaudeHookEvent(
				{ hook_event_name: "Stop", session_id: claudeId, cwd: dir, stop_hook_active: false },
				{ store, stateDir, env: {} },
			);
			expect(stopOut).toEqual({});

			// Codex: ask with author.wake=none does NOT enqueue via codex queue or steer spool
			await store.send(sender, codexIdent.id, "steer", "Quiet steer for codex", {
				labels: { "author.wake": "none" },
			});
			const xTick = await codexWatchTick(store, codexIdent, codexId, stateDir, { tryQueue: true });
			expect(xTick.steers).toBe(0);
			expect(xTick.queued).toBe(0);
			expect(xTick.pending).toBe(1);
		} finally {
			await store.close();
		}
	});
});

describe("Unified local wake router (`dispatchLocalWake`)", () => {
	it("routes agy -> agentapi (+ Rex fallback), codex -> codex queue (+ Rex fallback), claude -> spool (+ idle Rex), and honors holds", () => {
		const dir = makeTmp();
		const stateDir = join(dir, "state");
		const msg = mkMsg({ id: 55, to_id: "agy:conv-1" });

		// 1. agy agentapi success
		const agyOk = dispatchLocalWake(
			{ id: "agy:conv-1", agent: "agy", status: "idle", rex_block: "blk_1", meta: {} },
			msg,
			{ pushAgy: () => ({ ok: true }) },
		);
		expect(agyOk).toMatchObject({ dispatched: true, transport: "agentapi" });

		// 2. agy agentapi failure -> safe Rex doorbell fallback
		const agyFallback = dispatchLocalWake(
			{ id: "agy:conv-1", agent: "agy", status: "idle", rex_block: "blk_1", meta: {} },
			msg,
			{
				pushAgy: () => ({ ok: false, error: "agentapi_down" }),
				rexOptions: { exec: okRexExec },
			},
		);
		expect(agyFallback).toMatchObject({ dispatched: true, transport: "rex-doorbell", fallbackTried: "agentapi" });

		// 3. codex queue unsupported -> safe Rex doorbell fallback
		const codexFallback = dispatchLocalWake(
			{ id: "codex:th-1", agent: "codex", status: "idle", rex_block: "blk_2", meta: {} },
			mkMsg({ id: 56, to_id: "codex:th-1" }),
			{
				stateDir,
				codexQueueOptions: {
					exec: () => {
						throw new Error("unknown subcommand queue");
					},
				},
				rexOptions: { exec: okRexExec },
			},
		);
		expect(codexFallback).toMatchObject({ dispatched: true, transport: "rex-doorbell", fallbackTried: "codex-queue" });

		// 4. claude-code -> lock-free steer spool enqueue
		const claudeRes = dispatchLocalWake(
			{ id: "claude:c-9", agent: "claude-code", status: "working", rex_block: null, meta: {} },
			mkMsg({ id: 57, kind: "steer", to_id: "claude:c-9", text: "Pivot to branch B" }),
			{ stateDir },
		);
		expect(claudeRes).toMatchObject({ dispatched: true, transport: "claude-spool", reason: "enqueued_steer" });
		const drained = drainSpoolMessages(claudeStateDir(stateDir), "steer", "c-9");
		expect(drained.map((m) => m.id)).toEqual([57]);

		// 5. interrupted_hold_until & board.author.wake=none block all wake transports
		const now = Date.now();
		const held = dispatchLocalWake(
			{
				id: "codex:th-1",
				agent: "codex",
				status: "idle",
				rex_block: "blk_2",
				meta: { interrupted_hold_until: new Date(now + 30_000).toISOString() },
			},
			mkMsg({ id: 58, to_id: "codex:th-1" }),
			{ nowMs: now, rexOptions: { exec: okRexExec } },
		);
		expect(held).toMatchObject({ dispatched: false, reason: "interrupted_hold_active" });

		const suppressed = dispatchLocalWake(
			{ id: "opencode:oc-1", agent: "opencode", status: "idle", rex_block: "blk_3", meta: {} },
			mkMsg({ id: 59, to_id: "opencode:oc-1", labels: { "board.author.wake": "none" } }),
			{ rexOptions: { exec: okRexExec } },
		);
		expect(suppressed).toMatchObject({ dispatched: false, reason: "wake_suppressed" });
	});
});

describe("Cross-machine reservation cache sync (`syncCrossMachineReservations`)", () => {
	it("mirrors remote machine reservations into local stateDir with throttling so <2ms PreToolUse catches collisions", async () => {
		const dir = makeTmp();
		const stateDir = join(dir, "hades-state");
		const repoDir = join(dir, "shared-repo");
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");

		const store = new SqliteBusStore(join(dir, "shared-bus.sqlite"));
		const sparkPeer: Identity = { id: "codex:spark3-1", name: "codex@spark3", host: "spark3", agent: "codex", cwd: "/srv/shared-repo" };

		try {
			await store.migrate();
			const t0 = Date.now();
			// Remote peer on spark3 reserves src/billing/
			await store.reserveTask(sparkPeer, { paths: ["src/billing/"], repo: "shared-repo", nowMs: t0 });

			const tracker: ReservationSyncTracker = { lastSyncMs: 0 };
			const synced1 = await syncCrossMachineReservations(store, stateDir, { tracker, intervalMs: 15_000, nowMs: t0 + 1000 });
			expect(synced1).toBe(true);

			// Throttled within 15s window (zero extra DB query!)
			const synced2 = await syncCrossMachineReservations(store, stateDir, { tracker, intervalMs: 15_000, nowMs: t0 + 5000 });
			expect(synced2).toBe(false);

			// Local Hades agent editing src/billing/stripe.ts gets immediate <2ms collision hit!
			const hit = checkLocalReservationCollision("src/billing/stripe.ts", repoDir, "claude:hades-1", stateDir, t0 + 2000);
			expect(hit).not.toBeNull();
			expect(hit?.holder_name).toBe("codex@spark3");
		} finally {
			await store.close();
		}
	});
});
