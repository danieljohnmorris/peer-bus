/**
 * Safe Rex v1.0.1 terminal doorbell for peer-bus (0 runtime deps).
 *
 * Uses live Rex v1.0.1 RPC commands (`rex block call -b <id> modes|program_status|process`)
 * to guarantee we ONLY nudge an idle coding agent in the primary screen — NEVER injecting
 * keystrokes into vim/htop/less (alternate screen), a busy working turn, or a raw shell,
 * and NEVER forwarding raw untrusted peer text into terminal stdin (fixed pointer only).
 */
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { MessageRow } from "./store/types.ts";

export const DEFAULT_REX_AGENT_ALLOWLIST: ReadonlySet<string> = new Set([
	"codex",
	"claude",
	"claude-code",
	"opencode",
	"hermes",
	"t3-code",
	"t3code",
	"omp",
	"pi",
	"agy",
]);

export interface RexDoorbellOptions {
	rexBin?: string;
	timeoutMs?: number;
	allowlist?: ReadonlySet<string>;
	exec?: (bin: string, args: string[], timeoutMs: number) => string;
}

export interface RexDoorbellResult {
	delivered: boolean;
	reason: string;
	pointer?: string;
	screen?: string;
	state?: string;
	foreground?: string;
}

function defaultExec(bin: string, args: string[], timeoutMs: number): string {
	return execFileSync(bin, args, {
		encoding: "utf8",
		timeout: timeoutMs,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function parseRexJson(raw: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(raw.trim()) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		if (obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)) {
			return obj.result as Record<string, unknown>;
		}
		return obj;
	} catch {
		return null;
	}
}

export function formatRexDoorbellPointer(row: Pick<MessageRow, "id" | "kind" | "from_name">): string {
	const safeKind = /^[a-z]+$/i.test(row.kind) ? row.kind.toLowerCase() : "message";
	const safeFrom = row.from_name.replace(/[^A-Za-z0-9@._#-]/g, "_").slice(0, 48) || "peer";
	return `[peer-bus] New ${safeKind} #${row.id} from ${safeFrom} — run peer_receive(id: ${row.id})`;
}

/**
 * Inspect Rex block safety state (`modes`, `program_status`, `process`) and send a fixed
 * sanitized pointer + Enter ONLY when the block is in primary screen, idle, and running
 * an allowlisted coding agent binary.
 */
export function deliverViaRexDoorbell(
	rexBlock: string,
	row: Pick<MessageRow, "id" | "kind" | "from_name">,
	options: RexDoorbellOptions = {},
): RexDoorbellResult {
	const blockId = rexBlock.trim();
	if (!blockId || !/^[A-Za-z0-9_-]{1,64}$/.test(blockId)) {
		return { delivered: false, reason: "invalid_rex_block_id" };
	}
	const rexBin = options.rexBin ?? "rex";
	const timeoutMs = options.timeoutMs ?? 1500;
	const allowlist = options.allowlist ?? DEFAULT_REX_AGENT_ALLOWLIST;
	const exec = options.exec ?? defaultExec;

	// 1. Check screen mode: MUST be primary (never interrupt alternate-screen TUIs like vim/htop/less)
	let modesObj: Record<string, unknown> | null = null;
	try {
		modesObj = parseRexJson(exec(rexBin, ["block", "call", "-b", blockId, "modes"], timeoutMs));
	} catch (error) {
		return {
			delivered: false,
			reason: `rex_modes_failed:${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const screen = typeof modesObj?.screen === "string" ? modesObj.screen.toLowerCase() : "unknown";
	if (screen !== "primary") {
		return { delivered: false, reason: `blocked_screen:${screen}`, screen };
	}

	// 2. Check program_status: abort if agent is actively working
	let statusObj: Record<string, unknown> | null = null;
	try {
		statusObj = parseRexJson(exec(rexBin, ["block", "call", "-b", blockId, "program_status"], timeoutMs));
	} catch (error) {
		return {
			delivered: false,
			reason: `rex_program_status_failed:${error instanceof Error ? error.message : String(error)}`,
			screen,
		};
	}
	const records = Array.isArray(statusObj?.records)
		? (statusObj!.records as Array<Record<string, unknown>>)
		: [];
	const firstState = typeof records[0]?.state === "string" ? records[0]!.state.toLowerCase() : "idle";
	if (firstState === "working" || firstState === "running" || firstState === "busy") {
		return { delivered: false, reason: `blocked_busy:${firstState}`, screen, state: firstState };
	}

	// 3. Check foreground process: MUST match allowlisted coding agent binary (never raw shell/editor)
	let procObj: Record<string, unknown> | null = null;
	try {
		procObj = parseRexJson(exec(rexBin, ["block", "call", "-b", blockId, "process"], timeoutMs));
	} catch (error) {
		return {
			delivered: false,
			reason: `rex_process_failed:${error instanceof Error ? error.message : String(error)}`,
			screen,
			state: firstState,
		};
	}
	const fg =
		procObj?.foreground && typeof procObj.foreground === "object" && !Array.isArray(procObj.foreground)
			? (procObj.foreground as Record<string, unknown>)
			: null;
	const rawName = typeof fg?.name === "string" ? fg.name : typeof fg?.path === "string" ? basename(fg.path) : "";
	const fgName = basename(rawName).trim().toLowerCase();
	if (!fgName || !allowlist.has(fgName)) {
		return {
			delivered: false,
			reason: `blocked_foreground:${fgName || "unknown"}`,
			screen,
			state: firstState,
			foreground: fgName || "unknown",
		};
	}

	// 4. Send fixed sanitized pointer + Enter (NEVER raw peer text!)
	const pointer = formatRexDoorbellPointer(row);
	try {
		exec(rexBin, ["send", "-b", blockId, pointer], timeoutMs);
		exec(rexBin, ["send-key", "-b", blockId, "enter"], timeoutMs);
		return {
			delivered: true,
			reason: "delivered",
			pointer,
			screen,
			state: firstState,
			foreground: fgName,
		};
	} catch (error) {
		return {
			delivered: false,
			reason: `rex_send_failed:${error instanceof Error ? error.message : String(error)}`,
			pointer,
			screen,
			state: firstState,
			foreground: fgName,
		};
	}
}
