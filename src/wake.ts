/**
 * Zero-CPU / low-overhead blocking wakeup helper (`peer-bus wait-wake`).
 *
 * Designed for Claude Code's `asyncRewake` background-task wakeup (exit code 2 +
 * `<peer-bus-message>` on stderr wakes an idle model turn; exit code 0 on quiet timeout
 * avoids burning a single token), and optionally triggers a Rex v1.0.1 doorbell or
 * Codex `codex queue` wake when flags are provided.
 */
import { deliverViaCodexQueue } from "./codex.ts";
import { deliverViaRexDoorbell } from "./rex.ts";
import { scanTextForInjection, wrapUntrustedPeerEnvelope } from "./security.ts";
import { sleep, type BusStore, type MessageRow } from "./store/index.ts";

export interface WaitWakeOptions {
	sessionId: string;
	reader?: string;
	timeoutSeconds?: number;
	intervalMs?: number;
	rexBlock?: string | null;
	codexThread?: string | null;
	now?: () => number;
}

export interface WaitWakeResult {
	woke: boolean;
	exitCode: 0 | 2;
	messages: MessageRow[];
	stderrText: string;
}

export function isWakeableUrgentMessage(row: MessageRow, sessionId: string): boolean {
	if (row.from_id === sessionId) return false;
	const loopGuard = row.meta?.loop_guard as { suppressWake?: boolean } | undefined;
	if (loopGuard?.suppressWake) return false;
	return row.to_id === sessionId || row.kind === "ask" || row.kind === "steer";
}

/**
 * Wait until an urgent wakeable message arrives for `sessionId` or `timeoutSeconds` elapses.
 * Returns exitCode `2` (Claude Code `asyncRewake` signal) with wrapped `<peer-bus-message>`
 * text when woke, or exitCode `0` quietly on timeout.
 */
export async function waitForUrgentWake(
	store: BusStore,
	options: WaitWakeOptions,
): Promise<WaitWakeResult> {
	const nowFn = options.now ?? (() => Date.now());
	const reader = options.reader?.trim() || "wait-wake";
	const timeoutMs = Math.max(50, Math.min(3600_000, Math.round((options.timeoutSeconds ?? 600) * 1000)));
	const intervalMs = Math.max(25, Math.min(5000, options.intervalMs ?? 1000));
	const deadline = nowFn() + timeoutMs;

	await store.initCursor(reader, options.sessionId);

	for (;;) {
		const rows = await store.poll(reader, options.sessionId, 20);
		const urgent = rows.filter((r) => isWakeableUrgentMessage(r, options.sessionId));
		if (urgent.length > 0) {
			const envelopes = urgent.map((row) => {
				const scope = row.to_id ? "direct" : row.channel ? `#${row.channel}` : "broadcast";
				const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
				const scan = scanTextForInjection(row.text);
				return wrapUntrustedPeerEnvelope({
					id: row.id,
					from: row.from_name,
					kind: row.kind,
					scope,
					replyTo: row.reply_to,
					trust: prov?.trust ?? "untrusted",
					sig: prov?.sig_verified ? "verified" : null,
					injectionFindings: scan.flagged ? scan.findings : null,
					text: row.text,
				});
			});
			if (options.rexBlock) {
				deliverViaRexDoorbell(options.rexBlock, urgent[0]!);
			}
			if (options.codexThread) {
				deliverViaCodexQueue(options.codexThread, urgent[0]!);
			}
			const stderrText = `[peer-bus] Wakeup (${urgent.length} urgent message(s)):\n\n${envelopes.join("\n\n")}\n`;
			return { woke: true, exitCode: 2, messages: urgent, stderrText };
		}
		const remaining = deadline - nowFn();
		if (remaining <= 0) {
			return { woke: false, exitCode: 0, messages: [], stderrText: "" };
		}
		await sleep(Math.min(intervalMs, remaining));
	}
}
