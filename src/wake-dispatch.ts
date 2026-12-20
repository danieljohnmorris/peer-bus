/**
 * Unified local wake dispatcher & cross-machine reservation cache synchronizer.
 *
 * 1. `dispatchLocalWake(session, row, options)`:
 *    Picks the safest available local transport for an idle coding-agent session on this host:
 *      - `agy`         -> `agentapi` push (optional Rex v1.0.1 fallback if `rex_block` present)
 *      - `codex`       -> capability-probed `codex queue`, falling back to safe Rex doorbell
 *      - `claude-code` -> lock-free `steer`/`pending` spool (+ optional idle Rex nudge)
 *      - other local   -> safe Rex v1.0.1 doorbell when `rex_block` is advertised
 *    Strictly honors `isWakeSuppressed(row)` (`loop_guard.suppressWake` + `board.author.wake=none`
 *    / `author.wake=none`) and `interrupted_hold_until` Ctrl-C cooldowns.
 *
 * 2. `syncCrossMachineReservations(store, stateDir, options)`:
 *    Throttled mirror of active tasks with path reservations across ALL machines into
 *    `~/.peer-bus/reservations.json` so a lock acquired on `spark3`/`spark4` triggers
 *    `<2ms` zero-DB `PreToolUse` collision warnings on `Hades` automatically.
 */
import { claudeStateDir } from "./claude.ts";
import { deliverViaCodexQueue, type CodexQueueDeliverOptions } from "./codex.ts";
import { EXCERPT_CHARS, REQUEST_CHARS, STATE_DIR, excerpt } from "./protocol.ts";
import { syncLocalReservationCache } from "./reservations.ts";
import { deliverViaRexDoorbell, type RexDoorbellOptions } from "./rex.ts";
import { isWakeSuppressed } from "./security.ts";
import { enqueueSpoolMessages, type SpoolMessage } from "./spool.ts";
import type { BusStore, MessageRow, SessionRow } from "./store/types.ts";

export type WakeTransport = "agentapi" | "codex-queue" | "claude-spool" | "rex-doorbell" | "none";

export interface LocalWakeDispatchResult {
	dispatched: boolean;
	transport: WakeTransport;
	reason: string;
	fallbackTried?: WakeTransport;
}

export interface LocalWakeDispatchOptions {
	stateDir?: string;
	nowMs?: number;
	pushAgy?: (conversationId: string, row: MessageRow) => { ok: boolean; error?: string };
	codexQueueOptions?: CodexQueueDeliverOptions;
	rexOptions?: RexDoorbellOptions;
	allowRexFallback?: boolean;
}

function isInterruptedHoldActive(session: Pick<SessionRow, "meta">, nowMs: number): boolean {
	const raw = session.meta?.interrupted_hold_until;
	if (typeof raw !== "string" || !raw.trim()) return false;
	const ts = Date.parse(raw);
	return Number.isFinite(ts) && ts > nowMs;
}

function toClaudeSpoolItem(row: MessageRow, sessionId: string): SpoolMessage {
	const request = row.kind === "ask" || row.kind === "steer";
	const clipped = excerpt(row.text, request ? REQUEST_CHARS : EXCERPT_CHARS);
	const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
	const sec = row.meta?.security as { injection_flagged?: boolean } | undefined;
	return {
		id: row.id,
		ts: row.ts,
		kind: row.kind,
		from_name: row.from_name,
		channel: row.channel ?? null,
		direct: row.to_id === sessionId,
		reply_to: row.reply_to ?? null,
		...(prov?.trust ? { trust: prov.trust } : {}),
		...(prov?.sig_verified ? { sig: "verified" } : {}),
		...(sec?.injection_flagged ? { injection_warning: true } : {}),
		text: clipped.more ? `${clipped.text} …` : clipped.text,
	};
}

/**
 * Route an urgent wakeable message to a local session via the safest available harness transport.
 */
export function dispatchLocalWake(
	session: Pick<SessionRow, "id" | "agent" | "status" | "rex_block" | "meta">,
	row: MessageRow,
	options: LocalWakeDispatchOptions = {},
): LocalWakeDispatchResult {
	const nowMs = options.nowMs ?? Date.now();
	const stateDir = options.stateDir ?? STATE_DIR;
	const allowRex = options.allowRexFallback !== false;

	if (row.from_id === session.id) {
		return { dispatched: false, transport: "none", reason: "self_message" };
	}
	if (isWakeSuppressed(row)) {
		return { dispatched: false, transport: "none", reason: "wake_suppressed" };
	}
	if (isInterruptedHoldActive(session, nowMs)) {
		return { dispatched: false, transport: "none", reason: "interrupted_hold_active" };
	}

	const rexBlock =
		session.rex_block?.trim() ||
		(typeof session.meta?.rex_block === "string" ? session.meta.rex_block.trim() : "") ||
		null;
	const agent = (session.agent ?? "").trim().toLowerCase();

	// 1. Antigravity (`agy`) -> agentapi first, optional Rex doorbell fallback
	if (agent === "agy" || session.id.startsWith("agy:")) {
		const convId = session.id.startsWith("agy:") ? session.id.slice("agy:".length) : session.id;
		if (options.pushAgy) {
			const res = options.pushAgy(convId, row);
			if (res.ok) return { dispatched: true, transport: "agentapi", reason: "delivered" };
			if (allowRex && rexBlock) {
				const rex = deliverViaRexDoorbell(rexBlock, row, options.rexOptions);
				if (rex.delivered) {
					return { dispatched: true, transport: "rex-doorbell", reason: "delivered_fallback", fallbackTried: "agentapi" };
				}
				return { dispatched: false, transport: "none", reason: `agentapi:${res.error ?? "failed"};rex:${rex.reason}`, fallbackTried: "rex-doorbell" };
			}
			return { dispatched: false, transport: "agentapi", reason: res.error ?? "agentapi_failed" };
		}
	}

	// 2. OpenAI Codex -> capability-probed `codex queue`, falling back to safe Rex v1.0.1 doorbell
	if (agent === "codex" || session.id.startsWith("codex:")) {
		const codexSid = session.id.startsWith("codex:") ? session.id.slice("codex:".length) : session.id;
		const q = deliverViaCodexQueue(codexSid, row, {
			stateDir,
			nowMs,
			...options.codexQueueOptions,
		});
		if (q.delivered) {
			return { dispatched: true, transport: "codex-queue", reason: "delivered" };
		}
		if (allowRex && rexBlock) {
			const rex = deliverViaRexDoorbell(rexBlock, row, options.rexOptions);
			if (rex.delivered) {
				return {
					dispatched: true,
					transport: "rex-doorbell",
					reason: `delivered_fallback(${q.reason})`,
					fallbackTried: "codex-queue",
				};
			}
			return {
				dispatched: false,
				transport: "none",
				reason: `codex-queue:${q.reason};rex:${rex.reason}`,
				fallbackTried: "rex-doorbell",
			};
		}
		return { dispatched: false, transport: "codex-queue", reason: q.reason };
	}

	// 3. Claude Code -> lock-free spool enqueue (+ optional Rex doorbell nudge when idle)
	if (agent === "claude-code" || agent === "claude" || session.id.startsWith("claude:")) {
		const claudeSid = session.id.startsWith("claude:") ? session.id.slice("claude:".length) : session.id;
		const bucket = row.kind === "steer" ? "steer" : "pending";
		enqueueSpoolMessages(claudeStateDir(stateDir), bucket, claudeSid, [toClaudeSpoolItem(row, session.id)]);
		if (allowRex && rexBlock && session.status === "idle") {
			const rex = deliverViaRexDoorbell(rexBlock, row, options.rexOptions);
			if (rex.delivered) {
				return { dispatched: true, transport: "rex-doorbell", reason: "spooled_and_nudged", fallbackTried: "claude-spool" };
			}
		}
		return { dispatched: true, transport: "claude-spool", reason: `enqueued_${bucket}` };
	}

	// 4. Other local harnesses (`opencode`, `hermes`, `pi`, etc.) -> safe Rex v1.0.1 doorbell when available
	if (allowRex && rexBlock) {
		const rex = deliverViaRexDoorbell(rexBlock, row, options.rexOptions);
		if (rex.delivered) return { dispatched: true, transport: "rex-doorbell", reason: "delivered" };
		return { dispatched: false, transport: "rex-doorbell", reason: rex.reason };
	}

	return { dispatched: false, transport: "none", reason: "no_local_transport" };
}

export interface ReservationSyncTracker {
	lastSyncMs: number;
}

/**
 * Throttled cross-machine reservation cache mirror.
 * Safe to invoke from every long-lived local watcher (`agy-sidecar`, `claude-watch`, `codex-watch`,
 * `daemon.ts`): fetches active tasks at most once per `intervalMs` (default 15s) and atomically
 * refreshes `~/.peer-bus/reservations.json` for `<2ms` `PreToolUse` collision checks.
 */
export async function syncCrossMachineReservations(
	store: BusStore,
	stateDir = STATE_DIR,
	options: { tracker?: ReservationSyncTracker; intervalMs?: number; nowMs?: number; force?: boolean } = {},
): Promise<boolean> {
	const nowMs = options.nowMs ?? Date.now();
	const intervalMs = Math.max(1000, options.intervalMs ?? 15_000);
	if (!options.force && options.tracker && nowMs - options.tracker.lastSyncMs < intervalMs) {
		return false;
	}
	if (options.tracker) options.tracker.lastSyncMs = nowMs;
	try {
		const tasks = await store.listTasks({ status: "all", limit: 200 });
		syncLocalReservationCache(tasks, stateDir, nowMs);
		return true;
	} catch {
		return false;
	}
}
