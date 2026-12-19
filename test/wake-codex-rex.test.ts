import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	codexSessionIdentity,
	codexStateDir,
	codexWatchTick,
	deliverViaCodexQueue,
	handleCodexHookEvent,
} from "../src/codex.ts";
import { syncLocalReservationCache } from "../src/reservations.ts";
import { deliverViaRexDoorbell, formatRexDoorbellPointer } from "../src/rex.ts";
import {
	CODEX_HOOK_EVENTS,
	codexHooksPath,
	inspectCodexHooksInstalled,
	removeCodexHooks,
	setupCodexHooks,
} from "../src/setup.ts";
import { enqueueSpoolMessages } from "../src/spool.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";
import type { Identity, MessageRow } from "../src/store/types.ts";
import { waitForUrgentWake } from "../src/wake.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-wake-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const PEER: Identity = { id: "s-peer", name: "peer@hades", host: "hades", agent: "claude-code", cwd: "/tmp/repo" };

describe("Codex CLI native hooks (`codex_hooks` + `codex queue`)", () => {
	it("enforces deny_unknown_fields schema across all 7 events, respects review_only & Interrupt hold, and checks apply_patch locks", async () => {
		const dir = makeTmp();
		const stateDir = join(dir, "state");
		const repoDir = join(dir, "demo-repo");
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		const sessionId = "019d837d-codex-test";

		try {
			await store.migrate();
			await store.heartbeat(PEER, { status: "idle" });

			// 1. SessionStart
			const startOut = await handleCodexHookEvent(
				{ hook_event_name: "SessionStart", session_id: sessionId, cwd: repoDir, model: "gpt-5.4" },
				{ store, stateDir, env: {} },
			);
			expect(Object.keys(startOut)).toEqual(["hookSpecificOutput"]);
			expect((startOut.hookSpecificOutput as Record<string, unknown>).hookEventName).toBe("SessionStart");
			expect(String((startOut.hookSpecificOutput as Record<string, unknown>).additionalContext)).toContain(
				`codex:${sessionId}`,
			);

			// Seed a steer spool message + an active peer reservation on src/auth.ts
			enqueueSpoolMessages(codexStateDir(stateDir), "steer", sessionId, [
				{
					id: 11,
					ts: new Date().toISOString(),
					kind: "steer",
					from_name: PEER.name,
					direct: true,
					text: "Pause auth edit until migration merges",
				},
			]);
			const resTask = await store.reserveTask(PEER, { paths: ["src/auth.ts"], repo: "demo-repo" });
			syncLocalReservationCache([resTask], stateDir);

			// 2. PreToolUse with review_only: true MUST NOT consume steer spool!
			const reviewOut = await handleCodexHookEvent(
				{
					hook_event_name: "PreToolUse",
					session_id: sessionId,
					cwd: repoDir,
					tool_name: "apply_patch",
					tool_input: { input: "*** Begin Patch\n*** Update File: src/auth.ts\n*** End Patch" },
					review_only: true,
				},
				{ store, stateDir, env: {} },
			);
			expect(reviewOut).toEqual({});

			// 3. Real PreToolUse drains steer spool AND flags apply_patch reservation collision (strictly deny_unknown_fields safe!)
			const preOut = await handleCodexHookEvent(
				{
					hook_event_name: "PreToolUse",
					session_id: sessionId,
					cwd: repoDir,
					tool_name: "apply_patch",
					tool_input: { input: "*** Begin Patch\n*** Update File: src/auth.ts\n*** End Patch" },
				},
				{ store, stateDir, env: {} },
			);
			expect(Object.keys(preOut)).toEqual(["hookSpecificOutput"]);
			expect("continue" in preOut).toBe(false);
			const preHso = preOut.hookSpecificOutput as Record<string, unknown>;
			expect(preHso.hookEventName).toBe("PreToolUse");
			expect(String(preHso.additionalContext)).toContain("<peer-bus-message");
			expect(String(preHso.additionalContext)).toContain("Pause auth edit until migration merges");
			expect(String(preHso.additionalContext)).toContain("src/auth.ts");

			// 4. Enforced reservation mode denies cleanly via permissionDecision: "deny"
			const denyOut = await handleCodexHookEvent(
				{
					hook_event_name: "PreToolUse",
					session_id: sessionId,
					cwd: repoDir,
					tool_name: "apply_patch",
					tool_input: { input: "*** Begin Patch\n*** Update File: src/auth.ts\n*** End Patch" },
				},
				{ store, stateDir, env: { PEER_BUS_RESERVATION_MODE: "enforce" } },
			);
			const denyHso = denyOut.hookSpecificOutput as Record<string, unknown>;
			expect(denyHso.permissionDecision).toBe("deny");
			expect(String(denyHso.permissionDecisionReason)).toContain("src/auth.ts");

			// 5. PostToolUse drains steer
			enqueueSpoolMessages(codexStateDir(stateDir), "steer", sessionId, [
				{
					id: 12,
					ts: new Date().toISOString(),
					kind: "steer",
					from_name: PEER.name,
					direct: true,
					text: "PostToolUse steer check",
				},
			]);
			const postOut = await handleCodexHookEvent(
				{ hook_event_name: "PostToolUse", session_id: sessionId, cwd: repoDir, tool_name: "exec_command" },
				{ store, stateDir, env: {} },
			);
			expect((postOut.hookSpecificOutput as Record<string, unknown>).hookEventName).toBe("PostToolUse");
			expect(String((postOut.hookSpecificOutput as Record<string, unknown>).additionalContext)).toContain(
				"PostToolUse steer check",
			);

			// 6. Stop blocks on urgent ask with STRICTLY NO hookSpecificOutput field
			await store.send(PEER, `codex:${sessionId}`, "ask", "Can you verify schema.sql?");
			await store.send(PEER, `codex:${sessionId}`, "note", "Passive FYI note");

			const stopBlock = await handleCodexHookEvent(
				{ hook_event_name: "Stop", session_id: sessionId, cwd: repoDir, stop_hook_active: false },
				{ store, stateDir, env: {} },
			);
			expect(Object.keys(stopBlock).sort()).toEqual(["decision", "reason"]);
			expect("hookSpecificOutput" in stopBlock).toBe(false);
			expect(stopBlock.decision).toBe("block");
			expect(String(stopBlock.reason)).toContain("Can you verify schema.sql?");
			expect(String(stopBlock.reason)).not.toContain("Passive FYI note");

			// Anti-loop: stop_hook_active: true never blocks
			const stopReentry = await handleCodexHookEvent(
				{ hook_event_name: "Stop", session_id: sessionId, cwd: repoDir, stop_hook_active: true },
				{ store, stateDir, env: {} },
			);
			expect(stopReentry).toEqual({});

			// 7. Interrupt sets 60s hold -> subsequent Stop AND deliverViaCodexQueue do NOT auto-wake!
			const t0 = Date.now();
			await handleCodexHookEvent(
				{ hook_event_name: "Interrupt", session_id: sessionId, cwd: repoDir },
				{ store, stateDir, env: {}, nowMs: t0, interruptHoldMs: 60_000 },
			);
			await store.send(PEER, `codex:${sessionId}`, "ask", "Urgent right after Ctrl-C");
			const stopHeld = await handleCodexHookEvent(
				{ hook_event_name: "Stop", session_id: sessionId, cwd: repoDir, stop_hook_active: false },
				{ store, stateDir, env: {}, nowMs: t0 + 5_000 },
			);
			expect(stopHeld).toEqual({});

			const fakeRow: MessageRow = {
				id: 99,
				ts: new Date(t0).toISOString(),
				from_id: PEER.id,
				from_name: PEER.name,
				to_id: `codex:${sessionId}`,
				kind: "ask",
				text: "Wake check",
				reply_to: null,
				meta: {},
			};
			const qHeld = deliverViaCodexQueue(sessionId, fakeRow, { stateDir, nowMs: t0 + 5_000 });
			expect(qHeld.delivered).toBe(false);
			expect(qHeld.reason).toBe("interrupted_hold_active");

			// After cooldown expires, codex queue succeeds via injected mock binary
			const calls: string[][] = [];
			const qOk = deliverViaCodexQueue(sessionId, fakeRow, {
				stateDir,
				nowMs: t0 + 65_000,
				exec: (_bin, args) => {
					calls.push(args);
					return "ok";
				},
			});
			expect(qOk.delivered).toBe(true);
			expect(calls[0]).toEqual(["queue", "--help"]);
			expect(calls[1]?.[0]).toBe("queue");
			expect(calls[1]?.[2]).toBe(sessionId);
			expect(calls[1]?.[4]).toContain("<peer-bus-message");

			// 8. UserPromptSubmit drains passive queued note & clears interrupt hold
			const promptOut = await handleCodexHookEvent(
				{ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: repoDir, prompt: "Continue work" },
				{ store, stateDir, env: {}, nowMs: t0 + 10_000 },
			);
			expect(String((promptOut.hookSpecificOutput as Record<string, unknown>).additionalContext)).toContain(
				"Passive FYI note",
			);

			// 9. SessionEnd marks session offline
			await handleCodexHookEvent(
				{ hook_event_name: "SessionEnd", session_id: sessionId, cwd: repoDir },
				{ store, stateDir, env: {} },
			);
			const live = await store.listSessions(20);
			expect(live.some((s) => s.id === `codex:${sessionId}`)).toBe(false);
		} finally {
			await store.close();
		}
	});

	it("setupCodexHooks preserves existing third-party hooks and enforces strict top-level schema", () => {
		const homeDir = makeTmp();
		const hooksFile = codexHooksPath(homeDir);
		mkdirSync(join(homeDir, ".codex"), { recursive: true });
		writeFileSync(
			hooksFile,
			JSON.stringify(
				{
					description: "Dan's Codex hooks",
					hooks: {
						SessionStart: [{ hooks: [{ type: "command", command: "rex hook codex" }] }],
						Stop: [{ hooks: [{ type: "command", command: "vibe-island-bridge" }] }],
					},
				},
				null,
				2,
			),
		);

		const res1 = setupCodexHooks(homeDir, "bun", ["/pkg/dist/bus.js"], [], false);
		expect(res1.ok).toBe(true);
		expect(res1.changed).toBe(true);
		expect(inspectCodexHooksInstalled(homeDir)).toBe(true);

		const doc = JSON.parse(readFileSync(hooksFile, "utf8")) as Record<string, unknown>;
		// Top-level strictly ONLY description & hooks (deny_unknown_fields safe!)
		expect(Object.keys(doc).sort()).toEqual(["description", "hooks"]);
		const hooks = doc.hooks as Record<string, unknown[]>;
		for (const ev of CODEX_HOOK_EVENTS) {
			expect(Array.isArray(hooks[ev]), `missing ${ev}`).toBe(true);
		}
		// Existing third-party hooks preserved!
		expect(JSON.stringify(hooks.SessionStart)).toContain("rex hook codex");
		expect(JSON.stringify(hooks.Stop)).toContain("vibe-island-bridge");

		// Idempotent second run
		const res2 = setupCodexHooks(homeDir, "bun", ["/pkg/dist/bus.js"], [], false);
		expect(res2.changed).toBe(false);

		// Uninstall removes ONLY peer-bus, preserving third-party hooks
		const rem = removeCodexHooks(homeDir, false);
		expect(rem.removedAny).toBe(true);
		expect(inspectCodexHooksInstalled(homeDir)).toBe(false);
		const afterDoc = JSON.parse(readFileSync(hooksFile, "utf8")) as { hooks: Record<string, unknown> };
		expect(JSON.stringify(afterDoc.hooks.SessionStart)).toContain("rex hook codex");
		expect(JSON.stringify(afterDoc.hooks.Stop)).toContain("vibe-island-bridge");
		expect(JSON.stringify(afterDoc.hooks)).not.toContain("peer-bus");
	});
});

describe("Rex v1.0.1 safe doorbell (`src/rex.ts`)", () => {
	const sampleMsg = { id: 42, kind: "ask" as const, from_name: "alice@hades; rm -rf /" };

	it("sanitizes pointer and blocks alternate screen, busy turns, and raw shells", () => {
		const pointer = formatRexDoorbellPointer(sampleMsg);
		expect(pointer).toContain("#42");
		expect(pointer).not.toContain(";");
		expect(pointer).not.toContain("/");

		// Alternate screen (e.g. vim) -> blocked
		const alt = deliverViaRexDoorbell("blk_123", sampleMsg, {
			exec: (_b, args) => {
				if (args.includes("modes")) return JSON.stringify({ screen: "alternate" });
				throw new Error("should not call further");
			},
		});
		expect(alt.delivered).toBe(false);
		expect(alt.reason).toBe("blocked_screen:alternate");

		// Busy working agent -> blocked
		const busy = deliverViaRexDoorbell("blk_123", sampleMsg, {
			exec: (_b, args) => {
				if (args.includes("modes")) return JSON.stringify({ screen: "primary" });
				if (args.includes("program_status")) return JSON.stringify({ records: [{ state: "working" }] });
				throw new Error("should not call further");
			},
		});
		expect(busy.delivered).toBe(false);
		expect(busy.reason).toBe("blocked_busy:working");

		// Foreground raw shell (`zsh`) -> blocked
		const shell = deliverViaRexDoorbell("blk_123", sampleMsg, {
			exec: (_b, args) => {
				if (args.includes("modes")) return JSON.stringify({ screen: "primary" });
				if (args.includes("program_status")) return JSON.stringify({ records: [{ state: "idle" }] });
				if (args.includes("process")) return JSON.stringify({ foreground: { pid: 99, name: "zsh" } });
				throw new Error("should not send to zsh");
			},
		});
		expect(shell.delivered).toBe(false);
		expect(shell.reason).toBe("blocked_foreground:zsh");

		// Primary + idle + codex -> sends fixed pointer + Enter
		const sent: string[][] = [];
		const ok = deliverViaRexDoorbell("blk_123", sampleMsg, {
			exec: (_b, args) => {
				sent.push(args);
				if (args.includes("modes")) return JSON.stringify({ screen: "primary" });
				if (args.includes("program_status")) return JSON.stringify({ records: [{ state: "idle" }] });
				if (args.includes("process")) return JSON.stringify({ foreground: { pid: 100, name: "codex" } });
				return "ok";
			},
		});
		expect(ok.delivered).toBe(true);
		expect(sent[3]?.[0]).toBe("send");
		expect(sent[3]?.[3]).toBe(pointer);
		expect(sent[4]).toEqual(["send-key", "-b", "blk_123", "enter"]);
	});
});

describe("Zero-CPU wait-wake (`src/wake.ts` / Claude asyncRewake contract)", () => {
	it("exits 0 silently on timeout and exits 2 with <peer-bus-message> on stderr when urgent mail arrives", async () => {
		const dir = makeTmp();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		const target: Identity = { id: "s-target", name: "target@hades", host: "hades", agent: "claude-code", cwd: "/repo" };
		try {
			await store.migrate();
			await store.heartbeat(PEER, { status: "idle" });
			await store.heartbeat(target, { status: "idle" });

			// Quiet timeout -> exit 0, empty stderr
			const quiet = await waitForUrgentWake(store, {
				sessionId: target.id,
				timeoutSeconds: 0.1,
				intervalMs: 30,
			});
			expect(quiet.woke).toBe(false);
			expect(quiet.exitCode).toBe(0);
			expect(quiet.stderrText).toBe("");

			// Loop-guarded message does NOT wake; urgent ask DOES wake with exit code 2
			await store.send(PEER, target.id, "ask", "Thanks!", {
				meta: { loop_guard: { tripped: true, suppressWake: true } },
			});
			const stillQuiet = await waitForUrgentWake(store, {
				sessionId: target.id,
				timeoutSeconds: 0.1,
				intervalMs: 30,
			});
			expect(stillQuiet.woke).toBe(false);
			expect(stillQuiet.exitCode).toBe(0);

			setTimeout(() => {
				void store.send(PEER, target.id, "ask", "Need review on PR #77");
			}, 40);

			const woke = await waitForUrgentWake(store, {
				sessionId: target.id,
				timeoutSeconds: 2,
				intervalMs: 25,
			});
			expect(woke.woke).toBe(true);
			expect(woke.exitCode).toBe(2);
			expect(woke.stderrText).toContain("<peer-bus-message");
			expect(woke.stderrText).toContain("Need review on PR #77");
		} finally {
			await store.close();
		}
	});

	it("codexWatchTick proactively spools steers for mid-turn PreToolUse and urgent asks for Stop", async () => {
		const dir = makeTmp();
		const stateDir = join(dir, "state");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		const sessionId = "019d837d-codex-watch";
		try {
			await store.migrate();
			await store.heartbeat(PEER, { status: "idle" });
			const spawned: string[] = [];
			await handleCodexHookEvent(
				{ hook_event_name: "SessionStart", session_id: sessionId, cwd: dir },
				{ store, stateDir, env: {}, spawnWatcher: (sid) => spawned.push(sid) },
			);
			expect(spawned).toEqual([sessionId]);

			await store.send(PEER, `codex:${sessionId}`, "steer", "Switch to branch v2 now");
			await store.send(PEER, `codex:${sessionId}`, "ask", "Did typecheck pass?");

			const ident = codexSessionIdentity(sessionId, dir);
			const res = await codexWatchTick(store, ident, sessionId, stateDir);
			expect(res).toEqual({ steers: 1, pending: 1, queued: 0 });

			// Next PreToolUse picks up the steer proactively mid-turn
			const pre = await handleCodexHookEvent(
				{ hook_event_name: "PreToolUse", session_id: sessionId, cwd: dir, tool_name: "Bash" },
				{ store, stateDir, env: {} },
			);
			expect(String((pre.hookSpecificOutput as Record<string, unknown>).additionalContext)).toContain(
				"Switch to branch v2 now",
			);

			// Stop catches the spooled urgent ask before Codex goes idle
			const stop = await handleCodexHookEvent(
				{ hook_event_name: "Stop", session_id: sessionId, cwd: dir, stop_hook_active: false },
				{ store, stateDir, env: {} },
			);
			expect(stop.decision).toBe("block");
			expect(String(stop.reason)).toContain("Did typecheck pass?");
		} finally {
			await store.close();
		}
	});
});
