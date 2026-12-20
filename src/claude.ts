/**
 * Claude Code (and `@deepseek-ai/dsh-hooks-claude-code`) native lifecycle hook
 * & background watcher bridge for peer-bus.
 *
 * Subcommands wired via `bin/bus.ts`:
 *   peer-bus hook claude [--fast-pretool]   — stdin/stdout lifecycle hook handler (always fail-open)
 *   peer-bus claude-watch                   — lightweight per-session spool watcher (exits when parent dies)
 *
 * Hook events handled:
 *   - SessionStart:      register `claude:<session_id>`, bind by ancestor Claude PID (+ cwd fallback), spawn watcher
 *   - UserPromptSubmit:  heartbeat `working`, drain `steer` + `pending` spools (or poll if watcher inactive)
 *   - PreToolUse:        zero-DB fast-path checking `steer` spool; delivers via `additionalContext` (default)
 *                        or one-shot `permissionDecision: "deny"` when `claudeSteerMode: "deny"` (never denies peer_* tools)
 *   - Stop:              anti-loop guard on `stop_hook_active === true`; otherwise drains urgent `ask`/`steer`
 *                        from both spools and blocks once with reason, or heartbeats `idle`
 */
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deriveLabelFromPrompt } from "./agy.ts";
import { detectEnvironmentMeta } from "./context.ts";
import { EXCERPT_CHARS, REQUEST_CHARS, STATE_DIR, excerpt } from "./protocol.ts";
import {
	checkLocalReservationCollision,
	extractEditedPathsFromToolInput,
} from "./reservations.ts";
import { isWakeSuppressed, scanTextForInjection, wrapUntrustedPeerEnvelope } from "./security.ts";
import { syncCrossMachineReservations, type ReservationSyncTracker } from "./wake-dispatch.ts";
import {
	drainSpoolMessages,
	enqueueSpoolMessages,
	hasSpoolMessages,
	safeSpoolId,
	type SpoolMessage,
} from "./spool.ts";
import {
	createStore,
	localHost,
	pidAlive,
	resolveClaudeSteerMode,
	sleep,
	type BusStore,
	type ClaudeSteerMode,
	type Identity,
	type MessageRow,
	type StoreConfig,
} from "./store/index.ts";

export interface ClaudeHookInput {
	session_id?: string;
	transcript_path?: string;
	cwd?: string;
	hook_event_name?: string;
	prompt?: string;
	stop_hook_active?: boolean;
	tool_name?: string;
	tool_input?: unknown;
}

export interface ClaudeActiveBinding {
	sessionId: string;
	busId: string;
	sessionName: string;
	cwd: string;
	claudePid: number | null;
	updatedAt: number;
}

interface ClaudeActiveRegistry {
	byPid: Record<string, ClaudeActiveBinding>;
	byCwd: Record<string, ClaudeActiveBinding>;
}

interface ClaudeSessionState {
	sessionId: string;
	busId: string;
	sessionName: string;
	cwd: string;
	claudePid: number | null;
	label?: string | null;
	updatedAt: number;
}

export interface ProcessEntry {
	pid: number;
	ppid: number;
	comm: string;
}

const CLAUDE_READER = "claude";
const ACTIVE_BINDING_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_CWD_FALLBACK_TTL_MS = 10 * 60 * 1000;
const WATCH_POLL_MS = clamp(Number(process.env.PEER_BUS_POLL_MS ?? 2500), 200, 30_000);
const WATCH_BEAT_MS = clamp(Number(process.env.PEER_BUS_BEAT_MS ?? 20_000), 2000, 300_000);
const WATCH_IDLE_MS = clamp(
	Number(process.env.PEER_BUS_CLAUDE_IDLE_MS ?? 2 * 60 * 60 * 1000),
	60_000,
	24 * 60 * 60 * 1000,
);

const CLAUDE_ANCESTOR_RE = /(?:^|\/)(claude|dsh|deepseek-harness|deepseek)(?:\.exe)?$/i;
const PEER_BUS_TOOL_RE = /^(mcp__peer[-_]bus__|peer_)/i;

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

function isDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return /^(0|false|no|off)$/i.test(env.PEER_BUS ?? env.OMP_PEER_BUS ?? "");
}

function isQuiet(env: NodeJS.ProcessEnv = process.env): boolean {
	return /^(1|true|yes)$/i.test(env.PEER_BUS_QUIET ?? env.OMP_PEER_BUS_QUIET ?? "");
}

export function isPeerBusToolName(toolName?: string): boolean {
	if (!toolName) return false;
	return PEER_BUS_TOOL_RE.test(toolName.trim());
}

export function claudeStateDir(stateDir = STATE_DIR): string {
	return join(stateDir, "claude");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	try {
		chmodSync(tmp, 0o600);
	} catch {
		// best effort
	}
	renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

export function claudeSessionIdentity(
	sessionId: string,
	cwd: string,
	host = localHost(),
	pid: number | null = null,
): Identity {
	const shortId = sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 4) || "cc";
	const dirName = basename(cwd) || "claude";
	return {
		id: `claude:${sessionId}`,
		name: `${dirName}@${host}#${shortId}`,
		host,
		agent: "claude-code",
		cwd,
		model: null,
		pid,
	};
}

/**
 * Read the Unix process table once (`ps -eo pid=,ppid=,comm=`) so ancestor
 * walking takes a single ~5ms subprocess call instead of N chained spawns.
 */
export function readUnixProcessTable(): Map<number, ProcessEntry> {
	const table = new Map<number, ProcessEntry>();
	if (process.platform === "win32") return table;
	try {
		const res = spawnSync("ps", ["-eo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 1500 });
		if (res.status !== 0 || !res.stdout) return table;
		for (const rawLine of res.stdout.split("\n")) {
			const line = rawLine.trim();
			if (!line) continue;
			const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
			if (!m) continue;
			const pid = Number(m[1]);
			const ppid = Number(m[2]);
			const comm = m[3]!.trim();
			if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
				table.set(pid, { pid, ppid, comm });
			}
		}
	} catch {
		// fail open
	}
	return table;
}

/**
 * Walk process ancestry upward from `startPid` to find the enclosing Claude Code
 * (or DeepSeek Harness `dsh`) process PID — skipping ephemeral `sh -c`, `node`, `bun` wrappers.
 */
export function findClaudeAncestorPid(
	startPid = process.pid,
	table?: Map<number, ProcessEntry>,
): number | null {
	if (process.platform === "win32" && !table) return null;
	const procs = table ?? readUnixProcessTable();
	let cur = startPid;
	const visited = new Set<number>();
	for (let depth = 0; depth < 24 && cur > 1; depth++) {
		if (visited.has(cur)) break;
		visited.add(cur);
		const entry = procs.get(cur);
		if (!entry) break;
		if (cur !== startPid && CLAUDE_ANCESTOR_RE.test(entry.comm)) {
			return entry.pid;
		}
		if (entry.ppid === cur || entry.ppid <= 1) break;
		cur = entry.ppid;
	}
	return null;
}

/** Collect all ancestor PIDs from `startPid` upward (excluding `startPid` itself). */
export function collectAncestorPids(
	startPid = process.pid,
	table?: Map<number, ProcessEntry>,
): number[] {
	if (process.platform === "win32" && !table) return [];
	const procs = table ?? readUnixProcessTable();
	const out: number[] = [];
	let cur = startPid;
	const visited = new Set<number>();
	for (let depth = 0; depth < 24 && cur > 1; depth++) {
		if (visited.has(cur)) break;
		visited.add(cur);
		const entry = procs.get(cur);
		if (!entry) break;
		if (cur !== startPid) out.push(entry.pid);
		if (entry.ppid === cur || entry.ppid <= 1) break;
		cur = entry.ppid;
	}
	return out;
}

function readActiveRegistry(stateDir = STATE_DIR): ClaudeActiveRegistry {
	const filePath = join(claudeStateDir(stateDir), "active.json");
	const raw = readJsonSafe<Partial<ClaudeActiveRegistry>>(filePath);
	return {
		byPid: raw?.byPid && typeof raw.byPid === "object" ? raw.byPid : {},
		byCwd: raw?.byCwd && typeof raw.byCwd === "object" ? raw.byCwd : {},
	};
}

export function writeActiveClaudeBinding(binding: ClaudeActiveBinding, stateDir = STATE_DIR): void {
	const dir = claudeStateDir(stateDir);
	const filePath = join(dir, "active.json");
	const existing = readActiveRegistry(stateDir);
	const normalizedCwd = resolve(binding.cwd);
	const now = Date.now();

	const nextByPid: Record<string, ClaudeActiveBinding> = {};
	for (const [k, entry] of Object.entries(existing.byPid)) {
		if (!entry || typeof entry.updatedAt !== "number") continue;
		if (now - entry.updatedAt >= ACTIVE_BINDING_TTL_MS) continue;
		const p = Number(k);
		if (Number.isInteger(p) && p > 0 && !pidAlive(p)) continue;
		nextByPid[k] = entry;
	}

	const nextByCwd: Record<string, ClaudeActiveBinding> = {};
	for (const [k, entry] of Object.entries(existing.byCwd)) {
		if (!entry || typeof entry.updatedAt !== "number") continue;
		if (now - entry.updatedAt >= ACTIVE_BINDING_TTL_MS) continue;
		nextByCwd[k] = entry;
	}

	const clean: ClaudeActiveBinding = { ...binding, cwd: normalizedCwd };
	if (clean.claudePid && Number.isInteger(clean.claudePid) && clean.claudePid > 0) {
		nextByPid[String(clean.claudePid)] = clean;
	}
	nextByCwd[normalizedCwd] = clean;

	writeJsonAtomic(filePath, { byPid: nextByPid, byCwd: nextByCwd });
}

export function removeActiveClaudePid(claudePid: number, stateDir = STATE_DIR): void {
	const dir = claudeStateDir(stateDir);
	const filePath = join(dir, "active.json");
	if (!existsSync(filePath)) return;
	const existing = readActiveRegistry(stateDir);
	const key = String(claudePid);
	if (!(key in existing.byPid)) return;
	delete existing.byPid[key];
	writeJsonAtomic(filePath, existing);
}

/**
 * Resolve the active Claude Code session identity for `--hook-managed` MCP calls.
 *
 * Primary lookup: walks ancestor PIDs and matches `active.json.byPid` so 2+
 * concurrent Claude Code sessions in the same workspace NEVER hijack each other.
 * Secondary fallback: `byCwd` when no ancestor PID binding exists (and only when
 * unambiguous — zero competing live PID bindings in the same workspace).
 */
export function resolveActiveClaudeSession(
	cwd: string,
	stateDir = STATE_DIR,
	options: {
		env?: NodeJS.ProcessEnv;
		startPid?: number;
		processTable?: Map<number, ProcessEntry>;
		host?: string;
	} = {},
): Identity | null {
	const env = options.env ?? process.env;
	const host = options.host ?? localHost();
	const explicitSessionId = env.CLAUDE_SESSION_ID?.trim();
	if (explicitSessionId) {
		const pid = findClaudeAncestorPid(options.startPid ?? process.pid, options.processTable);
		return claudeSessionIdentity(explicitSessionId, cwd, host, pid ?? process.pid);
	}

	const registry = readActiveRegistry(stateDir);
	const now = Date.now();
	const ancestors = collectAncestorPids(options.startPid ?? process.pid, options.processTable);

	// 1. Primary: exact ancestor PID binding
	for (const ancPid of ancestors) {
		const hit = registry.byPid[String(ancPid)];
		if (hit && now - hit.updatedAt < ACTIVE_BINDING_TTL_MS) {
			return {
				id: hit.busId,
				name: hit.sessionName,
				host,
				agent: "claude-code",
				cwd: hit.cwd,
				model: null,
				pid: hit.claudePid ?? ancPid,
			};
		}
	}

	// 2. Secondary fallback: cwd match ONLY if no conflicting multi-session PIDs share this cwd
	const normalizedCwd = resolve(cwd);
	const liveSameCwd = Object.values(registry.byPid).filter(
		(b) =>
			b &&
			b.cwd === normalizedCwd &&
			now - b.updatedAt < ACTIVE_BINDING_TTL_MS &&
			b.claudePid !== null &&
			pidAlive(b.claudePid),
	);
	if (liveSameCwd.length > 1) {
		// Multiple concurrent sessions share this cwd and caller has no matching ancestor PID — do not hijack!
		return null;
	}
	if (liveSameCwd.length === 1) {
		const hit = liveSameCwd[0]!;
		return {
			id: hit.busId,
			name: hit.sessionName,
			host,
			agent: "claude-code",
			cwd: hit.cwd,
			model: null,
			pid: hit.claudePid,
		};
	}

	const byCwd = registry.byCwd[normalizedCwd];
	if (byCwd && now - byCwd.updatedAt < ACTIVE_CWD_FALLBACK_TTL_MS) {
		return {
			id: byCwd.busId,
			name: byCwd.sessionName,
			host,
			agent: "claude-code",
			cwd: byCwd.cwd,
			model: null,
			pid: byCwd.claudePid,
		};
	}

	return null;
}

function sessionStatePath(sessionId: string, stateDir = STATE_DIR): string {
	return join(claudeStateDir(stateDir), `session-${safeSpoolId(sessionId)}.json`);
}

function watcherPidPath(sessionId: string, stateDir = STATE_DIR): string {
	return join(claudeStateDir(stateDir), `watch-${safeSpoolId(sessionId)}.pid`);
}

function readPidFile(filePath: string): number | null {
	try {
		if (!existsSync(filePath)) return null;
		const n = Number(readFileSync(filePath, "utf8").trim());
		return Number.isInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

function isWatcherAlive(sessionId: string, stateDir = STATE_DIR): boolean {
	const pid = readPidFile(watcherPidPath(sessionId, stateDir));
	return pid !== null && pidAlive(pid);
}

export function updateClaudeSessionLabel(busId: string, label: string | null, stateDir = STATE_DIR): void {
	if (!busId.startsWith("claude:")) return;
	const sessionId = busId.slice("claude:".length);
	const file = sessionStatePath(sessionId, stateDir);
	const existing = readJsonSafe<ClaudeSessionState>(file);
	if (!existing) return;
	writeJsonAtomic(file, { ...existing, label, updatedAt: Date.now() });
}

function toSpoolMessage(row: MessageRow, sessionId: string): SpoolMessage {
	const request = row.kind === "ask" || row.kind === "steer";
	const clipped = excerpt(row.text, request ? REQUEST_CHARS : EXCERPT_CHARS);
	const suppressed = isWakeSuppressed(row);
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
		...(suppressed ? { suppress_wake: true } : {}),
		...(prov?.trust ? { trust: prov.trust } : {}),
		...(prov?.sig_verified ? { sig: "verified" } : {}),
		...(sec?.injection_flagged ? { injection_warning: true } : {}),
		text: clipped.more ? `${clipped.text} …` : clipped.text,
	};
}

function formatSpoolLines(items: readonly SpoolMessage[]): string {
	return items
		.map((m) => {
			const scope = m.direct ? "direct" : m.channel ? `#${m.channel}` : "broadcast";
			const scan = scanTextForInjection(m.text);
			const findings = scan.flagged
				? scan.findings
				: m.injection_warning
					? ["flagged_by_sender_scan"]
					: null;
			return wrapUntrustedPeerEnvelope({
				id: m.id,
				from: m.from_name,
				kind: m.kind,
				scope,
				replyTo: m.reply_to,
				trust: m.trust ?? "untrusted",
				sig: m.sig ?? null,
				injectionFindings: findings,
				text: m.text,
			});
		})
		.join("\n");
}

function resolveBusEntrypoint(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "..", "dist", "bus.js"),
		join(here, "bus.js"),
		join(here, "..", "bin", "bus.ts"),
	];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return candidates[0]!;
}

function spawnClaudeWatcher(
	sessionId: string,
	cwd: string,
	parentPid: number | null,
	storeConfig: StoreConfig,
	stateDir = STATE_DIR,
): void {
	if (process.env.PEER_BUS_CLAUDE_NO_WATCH === "1") return;
	if (isWatcherAlive(sessionId, stateDir)) return;
	const entry = resolveBusEntrypoint();
	const args = [entry, "claude-watch", "--session", sessionId, "--cwd", cwd];
	if (parentPid && Number.isInteger(parentPid) && parentPid > 0) {
		args.push("--parent-pid", String(parentPid));
	}
	if (storeConfig.backend) args.push("--backend", storeConfig.backend);
	if (storeConfig.path) args.push("--path", storeConfig.path);
	if (storeConfig.envFile) args.push("--env-file", storeConfig.envFile);
	try {
		const child = spawn(process.execPath, args, {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, PEER_BUS_STATE_DIR: stateDir },
		});
		child.unref();
	} catch {
		// fail open
	}
}

export interface HandleClaudePreToolOptions {
	stateDir?: string;
	steerMode?: ClaudeSteerMode;
	env?: NodeJS.ProcessEnv;
}

/**
 * Pure zero-DB `PreToolUse` handler (<2ms).
 * Checks the local lock-free `steer` spool directory AND `~/.peer-bus/reservations.json`
 * for file-edit collisions — 0 DB opens, 0 SQL queries.
 */
export function handleClaudePreToolUseFast(
	input: ClaudeHookInput,
	options: HandleClaudePreToolOptions = {},
): Record<string, unknown> {
	const env = options.env ?? process.env;
	if (isDisabled(env) || isQuiet(env)) return {};
	const sessionId = input.session_id?.trim();
	if (!sessionId) return {};
	const stateDir = options.stateDir ?? STATE_DIR;
	const baseDir = claudeStateDir(stateDir);

	const advisories: string[] = [];
	let shouldDeny = false;

	// 1. Mid-turn urgent steers from lock-free spool
	if (hasSpoolMessages(baseDir, "steer", sessionId)) {
		const steers = drainSpoolMessages(baseDir, "steer", sessionId);
		if (steers.length > 0) {
			const lines = formatSpoolLines(steers);
			advisories.push(
				`[peer-bus STEER] Urgent message(s) received mid-turn:\n\n${lines}\n\nAdjust your plan or reply with peer_send({ to: "<sender>", reply_to: <id>, text: "..." }).`,
			);
			const mode = options.steerMode ?? resolveClaudeSteerMode();
			if (mode === "deny" && !isPeerBusToolName(input.tool_name)) {
				shouldDeny = true;
			}
		}
	}

	// 2. Zero-DB advisory file reservation collision check for Edit/Write/MultiEdit/apply_patch
	const editedPaths = extractEditedPathsFromToolInput(input.tool_name, input.tool_input);
	if (editedPaths.length > 0) {
		const cwd = input.cwd?.trim() || env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
		const callerBusId = `claude:${sessionId}`;
		const enforceLock = /^enforce|deny|strict$/i.test(env.PEER_BUS_RESERVATION_MODE ?? "");
		for (const filePath of editedPaths) {
			const hit = checkLocalReservationCollision(filePath, cwd, callerBusId, stateDir);
			if (hit) {
				const until = hit.expires_at ? ` (expires ${hit.expires_at})` : " (waiting_human)";
				advisories.push(
					`[peer-bus ADVISORY LOCK] '${filePath}' overlaps active exclusive reservation by ${hit.holder_name} (task #${hit.task_id}${until}, paths: ${hit.paths.join(", ")}). Coordinate via peer_send({ to: "${hit.holder_name}", ... }) before editing.`,
				);
				if (enforceLock) shouldDeny = true;
				break;
			}
		}
	}

	if (advisories.length === 0) return {};
	const banner = advisories.join("\n\n");

	if (shouldDeny) {
		return {
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: banner,
			},
		};
	}

	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			additionalContext: banner,
		},
	};
}

export interface HandleClaudeHookOptions {
	storeConfig?: StoreConfig;
	store?: BusStore;
	stateDir?: string;
	steerMode?: ClaudeSteerMode;
	env?: NodeJS.ProcessEnv;
	startPid?: number;
	processTable?: Map<number, ProcessEntry>;
	spawnWatcher?: (sessionId: string, cwd: string, parentPid: number | null) => void;
}

/**
 * Core testable dispatcher for `SessionStart`, `UserPromptSubmit`, `PreToolUse`, and `Stop`.
 * Always returns a valid JSON-serializable object and never throws in `runClaudeHook`.
 */
export async function handleClaudeHookEvent(
	input: ClaudeHookInput,
	options: HandleClaudeHookOptions = {},
): Promise<Record<string, unknown>> {
	const env = options.env ?? process.env;
	if (isDisabled(env)) return {};

	const eventName = input.hook_event_name?.trim() ?? "";
	if (eventName === "PreToolUse") {
		// Strictly zero-DB fast path
		return handleClaudePreToolUseFast(input, {
			stateDir: options.stateDir,
			steerMode: options.steerMode,
			env,
		});
	}

	const sessionId = input.session_id?.trim();
	if (!sessionId) return {};

	// Stop anti-loop check before doing heavy work
	if (eventName === "Stop" && input.stop_hook_active === true) {
		return {};
	}

	const cwd = input.cwd?.trim() || env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
	const stateDir = options.stateDir ?? STATE_DIR;
	const baseDir = claudeStateDir(stateDir);
	const claudePid = findClaudeAncestorPid(options.startPid ?? process.pid, options.processTable);
	const identity = claudeSessionIdentity(sessionId, cwd, localHost(), claudePid);

	const ownsStore = !options.store;
	const store = options.store ?? createStore(options.storeConfig ?? {});
	const envMeta = detectEnvironmentMeta(cwd, env);
	try {
		// On Postgres, avoid running schema checks/DDL on hot-path hooks; SessionStart (and local sqlite/md) still ensures readiness.
		if (store.kind !== "postgres" || eventName === "SessionStart") {
			await store.migrate();
		}

		const existingState = readJsonSafe<ClaudeSessionState>(sessionStatePath(sessionId, stateDir));
		const currentLabel = existingState?.label ?? null;

		const saveSessionState = (label: string | null) => {
			writeJsonAtomic(sessionStatePath(sessionId, stateDir), {
				sessionId,
				busId: identity.id,
				sessionName: identity.name,
				cwd,
				claudePid,
				label,
				updatedAt: Date.now(),
			} satisfies ClaudeSessionState);
			writeActiveClaudeBinding(
				{
					sessionId,
					busId: identity.id,
					sessionName: identity.name,
					cwd,
					claudePid,
					updatedAt: Date.now(),
				},
				stateDir,
			);
		};

		if (eventName === "SessionStart") {
			await store.heartbeat(identity, { status: "idle", label: currentLabel, meta: envMeta });
			await store.initCursor(CLAUDE_READER, identity.id);
			saveSessionState(currentLabel);
			if (options.spawnWatcher) {
				options.spawnWatcher(sessionId, cwd, claudePid);
			} else {
				spawnClaudeWatcher(sessionId, cwd, claudePid, options.storeConfig ?? {}, stateDir);
			}
			return {
				hookSpecificOutput: {
					hookEventName: "SessionStart",
					additionalContext: `[peer-bus] Live as ${identity.name} (id: ${identity.id}). Incoming peer steers and messages are surfaced automatically; use peer_sessions/peer_send/peer_receive/peer_tasks/peer_react to coordinate.`,
				},
			};
		}

		if (eventName === "UserPromptSubmit") {
			const derived = currentLabel ?? deriveLabelFromPrompt(input.prompt);
			await store.heartbeat(identity, { status: "working", label: derived });
			saveSessionState(derived);

			if (isQuiet(env)) return {};

			const drained = [
				...drainSpoolMessages(baseDir, "steer", sessionId),
				...drainSpoolMessages(baseDir, "pending", sessionId),
			];
			await store.initCursor(CLAUDE_READER, identity.id);
			const polled = await store.poll(CLAUDE_READER, identity.id, 25);
			for (const row of polled) drained.push(toSpoolMessage(row, identity.id));
			const deduped = dedupeSpoolMessages(drained);
			if (deduped.length === 0) return {};

			return {
				hookSpecificOutput: {
					hookEventName: "UserPromptSubmit",
					additionalContext: `[peer-bus] Incoming peer message(s) for ${identity.name}:\n\n${formatSpoolLines(deduped)}\n\nReply with peer_send({ to: "<sender>", reply_to: <id>, text: "..." }) if an answer is needed.`,
				},
			};
		}

		if (eventName === "Stop") {
			if (isQuiet(env)) {
				await store.heartbeat(identity, { status: "idle", label: currentLabel });
				return {};
			}

			// Drain all steers + urgent ask/steer items from pending (leave passive notes & loop-guarded items in pending for next prompt)
			const urgent: SpoolMessage[] = [
				...drainSpoolMessages(baseDir, "steer", sessionId),
				...drainSpoolMessages(
					baseDir,
					"pending",
					sessionId,
					(m) => !m.suppress_wake && (m.kind === "ask" || m.kind === "steer"),
				),
			];
			await store.initCursor(CLAUDE_READER, identity.id);
			const polled = await store.poll(CLAUDE_READER, identity.id, 25);
			const notes: SpoolMessage[] = [];
			for (const row of polled) {
				const sp = toSpoolMessage(row, identity.id);
				if (!sp.suppress_wake && (row.kind === "ask" || row.kind === "steer")) urgent.push(sp);
				else notes.push(sp);
			}
			if (notes.length > 0) enqueueSpoolMessages(baseDir, "pending", sessionId, notes);

			const deduped = dedupeSpoolMessages(urgent);
			if (deduped.length > 0) {
				await store.heartbeat(identity, { status: "working", label: currentLabel });
				saveSessionState(currentLabel);
				return {
					decision: "block",
					reason: `[peer-bus] Incoming peer request(s) for ${identity.name}:\n\n${formatSpoolLines(deduped)}\n\nPlease handle and reply with peer_send({ to: "<sender>", reply_to: <id>, text: "..." }) before stopping.`,
				};
			}

			await store.heartbeat(identity, { status: "idle", label: currentLabel });
			saveSessionState(currentLabel);
			return {};
		}

		return {};
	} finally {
		if (ownsStore) {
			await store.close().catch(() => {});
		}
	}
}

function dedupeSpoolMessages(items: readonly SpoolMessage[]): SpoolMessage[] {
	const byId = new Map<number, SpoolMessage>();
	for (const item of items) byId.set(item.id, item);
	return [...byId.values()].sort((a, b) => a.id - b.id);
}

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * Zero-DB fast entry point invoked directly from `bin/bus.ts` BEFORE `maybeReexecUnderBun`
 * when `--fast-pretool` is passed. Always exits 0 and emits valid JSON.
 */
export async function runClaudeFastPreToolUse(options: HandleClaudePreToolOptions = {}): Promise<number> {
	try {
		const raw = (await readStdinText()).trim();
		const input = raw ? (JSON.parse(raw) as ClaudeHookInput) : {};
		const out = handleClaudePreToolUseFast(input, options);
		process.stdout.write(`${JSON.stringify(out)}\n`);
	} catch {
		process.stdout.write("{}\n");
	}
	return 0;
}

/**
 * Full hook runner for `peer-bus hook claude`. Always fails open (`exit 0`, `{}`).
 */
export async function runClaudeHook(storeConfig: StoreConfig = {}): Promise<number> {
	try {
		const raw = (await readStdinText()).trim();
		const input = raw ? (JSON.parse(raw) as ClaudeHookInput) : {};
		const out = await handleClaudeHookEvent(input, { storeConfig });
		process.stdout.write(`${JSON.stringify(out)}\n`);
	} catch {
		process.stdout.write("{}\n");
	}
	return 0;
}

/**
 * Single poll tick for `claude-watch`, separated for deterministic unit tests.
 */
export async function claudeWatchTick(
	store: BusStore,
	identity: Identity,
	sessionId: string,
	stateDir = STATE_DIR,
): Promise<{ steers: number; pending: number }> {
	const baseDir = claudeStateDir(stateDir);
	await store.materializeDue();
	const rows = await store.poll(CLAUDE_READER, identity.id, 25, { materialize: false });
	if (rows.length === 0) return { steers: 0, pending: 0 };

	const steers: SpoolMessage[] = [];
	const pending: SpoolMessage[] = [];
	for (const row of rows) {
		const sp = toSpoolMessage(row, identity.id);
		if (row.kind === "steer" && !sp.suppress_wake) steers.push(sp);
		else pending.push(sp);
	}
	if (steers.length > 0) enqueueSpoolMessages(baseDir, "steer", sessionId, steers);
	if (pending.length > 0) enqueueSpoolMessages(baseDir, "pending", sessionId, pending);
	return { steers: steers.length, pending: pending.length };
}

export interface RunClaudeWatchOptions {
	sessionId: string;
	cwd: string;
	parentPid?: number | null;
	storeConfig?: StoreConfig;
	stateDir?: string;
}

export async function runClaudeWatch(options: RunClaudeWatchOptions): Promise<number> {
	const sessionId = options.sessionId.trim();
	if (!sessionId) return 0;
	const stateDir = options.stateDir ?? STATE_DIR;
	const pidFile = watcherPidPath(sessionId, stateDir);
	mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });

	// Singleton guard per session
	const existingPid = readPidFile(pidFile);
	if (existingPid && existingPid !== process.pid && pidAlive(existingPid)) {
		return 0;
	}
	writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

	const parentPid =
		options.parentPid && Number.isInteger(options.parentPid) && options.parentPid > 0 ? options.parentPid : null;
	const identity = claudeSessionIdentity(sessionId, options.cwd, localHost(), parentPid ?? process.pid);
	const store = createStore(options.storeConfig ?? {});

	let stopping = false;
	const onSignal = () => {
		stopping = true;
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	try {
		await store.migrate();
		await store.initCursor(CLAUDE_READER, identity.id);
		let lastBeat = Date.now();
		let lastActivity = Date.now();
		const resSyncTracker: ReservationSyncTracker = { lastSyncMs: 0 };

		while (!stopping) {
			if (parentPid && !pidAlive(parentPid)) break;
			if (!parentPid && Date.now() - lastActivity > WATCH_IDLE_MS) break;

			try {
				const res = await claudeWatchTick(store, identity, sessionId, stateDir);
				if (res.steers > 0 || res.pending > 0) lastActivity = Date.now();
				await syncCrossMachineReservations(store, stateDir, { tracker: resSyncTracker });
			} catch {
				// transient store error; retry next tick
			}

			const now = Date.now();
			if (now - lastBeat >= WATCH_BEAT_MS) {
				lastBeat = now;
				const saved = readJsonSafe<ClaudeSessionState>(sessionStatePath(sessionId, stateDir));
				if (saved && saved.updatedAt > lastActivity) lastActivity = saved.updatedAt;
				try {
					await store.heartbeat(identity, { label: saved?.label ?? null });
				} catch {
					// transient
				}
			}

			await sleep(WATCH_POLL_MS);
		}
	} finally {
		try {
			await store.setStatus(identity.id, "offline");
		} catch {
			// best effort
		}
		await store.close().catch(() => {});
		if (parentPid) removeActiveClaudePid(parentPid, stateDir);
		try {
			if (readPidFile(pidFile) === process.pid) rmSync(pidFile, { force: true });
		} catch {
			// ignore
		}
	}
	return 0;
}
