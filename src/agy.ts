/**
 * Antigravity (`agy` CLI & Antigravity App) native push & lifecycle bridge.
 *
 * Bridges peer-bus with Antigravity's lifecycle hooks (`SessionStart`,
 * `PreInvocation`, `Stop`) and `agentapi send-message` so idle `agy`
 * conversations wake up and receive direct peer messages automatically
 * without manual prompting.
 *
 * Subcommands wired via `bin/bus.ts`:
 *   peer-bus hook agy         — stdin/stdout lifecycle hook handler (fail-open)
 *   peer-bus agy-watch        — lightweight per-conversation push watcher (auto-exits when LS closes)
 *   peer-bus agy-sidecar      — single-process Antigravity App sidecar for all local agy sessions
 */
import { spawn, spawnSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants as fsConstants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	collectAncestorPids,
	readUnixProcessTable,
	type ProcessEntry,
} from "./claude.ts";
import { detectEnvironmentMeta } from "./context.ts";
import { formatMessage } from "./format.ts";
import { isWakeSuppressed, scanTextForInjection, wrapUntrustedPeerEnvelope } from "./security.ts";
import { syncCrossMachineReservations, type ReservationSyncTracker } from "./wake-dispatch.ts";
import { EXCERPT_CHARS, REQUEST_CHARS, STATE_DIR, excerpt } from "./protocol.ts";
import {
	drainSpoolMessages,
	enqueueSpoolMessages,
	removeSpoolMessage,
	type SpoolMessage,
} from "./spool.ts";
import {
	channelMatchesSubscription,
	createStore,
	localHost,
	sleep,
	type Identity,
	type MessageRow,
	type SessionRow,
	type StoreConfig,
} from "./store/index.ts";

export interface AgyHookInput {
	conversationId?: string;
	workspacePaths?: string[];
	transcriptPath?: string;
	artifactDirectoryPath?: string;
	modelName?: string;
	lastUserInput?: string;
	hookEventName?: string;
	cwd?: string;
	invocationNum?: number;
	continuationActive?: boolean;
	terminationReason?: string;
	fullyIdle?: boolean;
	executionNum?: number;
}

export interface AgyActiveBinding {
	conversationId: string;
	sessionId: string;
	sessionName: string;
	cwd: string;
	model: string | null;
	agyPid?: number | null;
	updatedAt: number;
}

interface AgyActiveRegistry {
	byPid: Record<string, AgyActiveBinding>;
	byCwd: Record<string, AgyActiveBinding>;
}

interface AgySessionState {
	conversationId: string;
	sessionId: string;
	sessionName: string;
	cwd: string;
	model: string | null;
	agyPid?: number | null;
	lsAddress?: string | null;
	csrfToken?: string | null;
	lastPrompt?: string;
	label?: string | null;
	updatedAt: number;
}

export interface AgyDaemonEndpoint {
	pid: number;
	address: string;
	csrfToken: string;
	subclientType?: string;
	filePath: string;
}

export interface ResolvedAgyEndpoint {
	address: string;
	csrfToken?: string;
	pid?: number;
	source: "env" | "state" | "daemon-by-pid" | "daemon-active" | "daemon-presence" | "daemon-shared";
}

export interface AgySidecarTickState {
	initializedSessions: Set<string>;
	lastMessageId: number | null;
	lastSessionsRefreshAt: number;
	cachedSessions: SessionRow[];
	lastMaterializeAt: number;
	lastPresenceScanAt: number;
	cachedPresenceByConv: Map<string, number>;
	lastHeartbeatBySession: Map<string, number>;
}

export function createAgySidecarTickState(): AgySidecarTickState {
	return {
		initializedSessions: new Set<string>(),
		lastMessageId: null,
		lastSessionsRefreshAt: 0,
		cachedSessions: [],
		lastMaterializeAt: 0,
		lastPresenceScanAt: 0,
		cachedPresenceByConv: new Map<string, number>(),
		lastHeartbeatBySession: new Map<string, number>(),
	};
}

type PendingMessage = SpoolMessage;

const NON_CONTINUABLE_STOP_REASONS = new Set([
	"USER_CANCELED",
	"ERROR",
	"MAX_INVOCATIONS",
	"MAX_FORCED_INVOCATIONS",
	"MAX_TOKEN_BUDGET_EXCEEDED",
	"TERMINAL_CUSTOM_HOOK",
]);

const AGY_READER = "agy";
const AGY_ANCESTOR_RE = /^(?:agy|antigravity|language_server(?:_[A-Za-z0-9_.-]+)?)(?:\.exe)?$/i;
const WATCH_POLL_MS = clamp(Number(process.env.PEER_BUS_POLL_MS ?? 2500), 500, 30_000);
const WATCH_BEAT_MS = clamp(Number(process.env.PEER_BUS_BEAT_MS ?? 20_000), 5000, 300_000);
const WATCH_LIVENESS_MS = 15_000;
const WATCH_CLI_IDLE_MS = clamp(Number(process.env.PEER_BUS_AGY_IDLE_MS ?? 2 * 60 * 60 * 1000), 60_000, 24 * 60 * 60 * 1000);
const SIDECAR_IDLE_EXIT_MS = clamp(Number(process.env.PEER_BUS_AGY_SIDECAR_IDLE_MS ?? 30 * 60 * 1000), 60_000, 24 * 60 * 60 * 1000);
const SIDECAR_SESSIONS_REFRESH_MS = 10_000;
const SIDECAR_MATERIALIZE_MS = 10_000;
const SIDECAR_BEAT_MS = 120_000;
const SIDECAR_SUBAGENT_IDLE_MS = 5 * 60 * 1000;
const SIDECAR_REBUILD_CHECK_MS = 30_000;
const AGY_STATE_GC_MS = 60 * 60 * 1000;
const AGY_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_PID_BINDING_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_BINDING_TTL_MS = 10 * 60 * 1000;
const ACTIVE_FALLBACK_TTL_MS = 60 * 1000;

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

function isDisabled(): boolean {
	return /^(0|false|no|off)$/i.test(process.env.PEER_BUS ?? process.env.OMP_PEER_BUS ?? "");
}

function isQuiet(): boolean {
	return /^(1|true|yes)$/i.test(process.env.PEER_BUS_QUIET ?? process.env.OMP_PEER_BUS_QUIET ?? "");
}

function pushBroadcastsEnabled(): boolean {
	return /^(1|true|yes)$/i.test(process.env.PEER_BUS_AGY_PUSH_BROADCAST ?? "");
}

export function agyStateDir(stateDir = STATE_DIR): string {
	return join(stateDir, "agy");
}

function safeId(conversationId: string): string {
	return conversationId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	chmodSync(tmp, 0o600);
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

export function agySessionIdentity(
	conversationId: string,
	cwd: string,
	model?: string | null,
	host = localHost(),
	pid: number | null = null,
): Identity {
	const shortId = conversationId.replace(/[^A-Za-z0-9]/g, "").slice(0, 4) || "agy";
	const dirName = basename(cwd) || "agy";
	return {
		id: `agy:${conversationId}`,
		name: `${dirName}@${host}#${shortId}`,
		host,
		agent: "agy",
		cwd,
		model: model && model !== "auto" ? model : null,
		pid,
	};
}

export function deriveLabelFromPrompt(raw?: string): string | null {
	if (!raw) return null;
	const cleaned = raw.replace(/\s+/g, " ").trim();
	if (!cleaned) return null;
	// Skip very short conversational acknowledgements like "yes", "ok", "status"
	if (cleaned.length < 6) return null;
	return cleaned.length <= 72 ? cleaned : `${cleaned.slice(0, 71)}…`;
}

export function findAgyBinary(
	homeDir = homedir(),
	pathEnv = process.env.PATH ?? "",
): string | null {
	const candidates: string[] = [];
	const sep = process.platform === "win32" ? ";" : ":";
	const exe = process.platform === "win32" ? "agy.exe" : "agy";
	if (process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim()) {
		candidates.push(process.env.ANTIGRAVITY_AGENTAPI_EXE.trim());
	}
	for (const dir of pathEnv.split(sep).filter(Boolean)) {
		candidates.push(join(dir, exe));
	}
	candidates.push(
		join(homeDir, ".local", "bin", exe),
		join(homeDir, ".gemini", "antigravity-cli", "bin", exe),
	);
	for (const candidate of candidates) {
		try {
			const st = statSync(candidate);
			if (!st.isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// continue searching
		}
	}
	return null;
}

export function findAgentApiBinary(
	homeDir = homedir(),
	pathEnv = process.env.PATH ?? "",
): string | null {
	const candidates: string[] = [];
	const sep = process.platform === "win32" ? ";" : ":";
	const exe = process.platform === "win32" ? "agentapi.exe" : "agentapi";
	for (const dir of pathEnv.split(sep).filter(Boolean)) {
		candidates.push(join(dir, exe));
	}
	candidates.push(
		join(homeDir, ".gemini", "antigravity-cli", "bin", exe),
		join(homeDir, ".gemini", "antigravity", "bin", exe),
	);
	for (const candidate of candidates) {
		try {
			const st = statSync(candidate);
			if (!st.isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// continue searching
		}
	}
	return null;
}

export function parseHostPort(address: string): { host: string; port: number } | null {
	const trimmed = address.trim().replace(/^https?:\/\//i, "");
	if (!trimmed) return null;
	if (trimmed.startsWith("[")) {
		const closeIdx = trimmed.indexOf("]");
		if (closeIdx === -1) return null;
		const host = trimmed.slice(1, closeIdx);
		const port = Number(trimmed.slice(closeIdx + 2));
		if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
		return { host, port };
	}
	const lastColon = trimmed.lastIndexOf(":");
	if (lastColon === -1) return null;
	const host = trimmed.slice(0, lastColon);
	const port = Number(trimmed.slice(lastColon + 1));
	if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
	return { host, port };
}

export async function isAddressReachable(address: string, timeoutMs = 1000): Promise<boolean> {
	const parsed = parseHostPort(address);
	if (!parsed) return false;
	return await new Promise<boolean>((resolveReachable) => {
		const socket = createConnection({ host: parsed.host, port: parsed.port });
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolveReachable(ok);
		};
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(false));
		socket.once("error", () => finish(false));
	});
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readPidFile(filePath: string): number | null {
	try {
		if (!existsSync(filePath)) return null;
		const raw = readFileSync(filePath, "utf8").trim();
		const pid = Number(raw);
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

function isSidecarRunning(stateDir = STATE_DIR): boolean {
	const pid = readPidFile(join(agyStateDir(stateDir), "sidecar.pid"));
	return pid !== null && pidAlive(pid);
}

/**
 * Atomically claim a PID file (`flag: "wx"` with stale-PID reclamation) so rapid concurrent
 * hook invocations cannot spawn duplicate sidecars or watchers.
 */
function acquirePidFile(pidFile: string): boolean {
	mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			return true;
		} catch {
			const owner = readPidFile(pidFile);
			if (owner !== null && owner !== process.pid && pidAlive(owner)) return false;
			try {
				rmSync(pidFile, { force: true });
			} catch {
				// ignore race
			}
		}
	}
	return false;
}

/**
 * Walk process ancestry upward from `startPid` to find the enclosing `agy` / Antigravity
 * process PID so concurrent `agy` sessions in the same workspace bind distinctly.
 */
export function findAgyAncestorPid(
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
		const commBase = basename(entry.comm.trim());
		if (cur !== startPid && AGY_ANCESTOR_RE.test(commBase)) {
			return entry.pid;
		}
		if (entry.ppid === cur || entry.ppid <= 1) break;
		cur = entry.ppid;
	}
	return null;
}

function readActiveAgyRegistry(stateDir = STATE_DIR): AgyActiveRegistry {
	const filePath = join(agyStateDir(stateDir), "active.json");
	const raw = readJsonSafe<Record<string, unknown>>(filePath);
	if (!raw || typeof raw !== "object") return { byPid: {}, byCwd: {} };
	if (
		raw.byPid &&
		typeof raw.byPid === "object" &&
		raw.byCwd &&
		typeof raw.byCwd === "object"
	) {
		return {
			byPid: raw.byPid as Record<string, AgyActiveBinding>,
			byCwd: raw.byCwd as Record<string, AgyActiveBinding>,
		};
	}
	// Backward-compatible upgrade for legacy flat `{ [cwd]: AgyActiveBinding }` files
	const byCwd: Record<string, AgyActiveBinding> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (v && typeof v === "object" && typeof (v as AgyActiveBinding).sessionId === "string") {
			byCwd[k] = v as AgyActiveBinding;
		}
	}
	return { byPid: {}, byCwd };
}

export function isValidAgyConversationId(conversationId: string): boolean {
	const trimmed = conversationId.trim();
	return Boolean(trimmed && !trimmed.includes(":") && !/\s/.test(trimmed));
}

export function agyAppDataDirs(
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const dirs: string[] = [];
	const pushUnique = (dir?: string | null) => {
		const trimmed = dir?.trim();
		if (!trimmed) return;
		const resolved = resolve(trimmed);
		if (!dirs.includes(resolved)) dirs.push(resolved);
	};
	pushUnique(env.ANTIGRAVITY_APP_DATA_DIR);
	pushUnique(join(homeDir, ".gemini", "antigravity-cli"));
	pushUnique(join(homeDir, ".gemini", "antigravity"));
	return dirs;
}

export function hasPresenceLock(
	conversationId: string,
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!isValidAgyConversationId(conversationId)) return false;
	const lockName = `${conversationId.trim()}.lock`;
	for (const appDir of agyAppDataDirs(homeDir, env)) {
		if (existsSync(join(appDir, "presence", lockName))) return true;
	}
	return false;
}

/**
 * Discover live Antigravity CLI / shared server embedded language servers from
 * `~/.gemini/antigravity-cli/daemon/*.json` (`{ pid, httpPort, csrfToken }`).
 */
export function discoverAgyDaemons(
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	isPidAlive: (pid: number) => boolean = pidAlive,
): Map<number, AgyDaemonEndpoint> {
	const found = new Map<number, AgyDaemonEndpoint>();
	for (const appDir of agyAppDataDirs(homeDir, env)) {
		const daemonDir = join(appDir, "daemon");
		if (!existsSync(daemonDir)) continue;
		let files: string[];
		try {
			files = readdirSync(daemonDir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			const fullPath = join(daemonDir, file);
			const raw = readJsonSafe<Record<string, unknown>>(fullPath);
			if (!raw) continue;
			const pid = Number(raw.pid);
			const httpPort = Number(raw.httpPort);
			const csrfToken = typeof raw.csrfToken === "string" ? raw.csrfToken.trim() : "";
			if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) continue;
			if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) continue;
			if (!csrfToken) continue;
			found.set(pid, {
				pid,
				address: `127.0.0.1:${httpPort}`,
				csrfToken,
				subclientType: typeof raw.subclientType === "string" ? raw.subclientType : undefined,
				filePath: fullPath,
			});
		}
	}
	return found;
}

/**
 * Look up the live `agy` PID currently holding `~/.gemini/antigravity-cli/presence/<convId>.lock`.
 * Used only as a cache-miss fallback during actual message delivery.
 */
export function findPresenceLockHolderPid(
	conversationId: string,
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	isPidAlive: (pid: number) => boolean = pidAlive,
): number | null {
	if (process.platform === "win32" || !isValidAgyConversationId(conversationId)) return null;
	const lockName = `${conversationId.trim()}.lock`;
	for (const appDir of agyAppDataDirs(homeDir, env)) {
		const lockPath = join(appDir, "presence", lockName);
		if (!existsSync(lockPath)) continue;
		const res = spawnSync("lsof", ["-nP", "-Fn", lockPath], {
			encoding: "utf8",
			timeout: 3_000,
		});
		if (res.status !== 0 || !res.stdout) continue;
		for (const line of res.stdout.split(/\r?\n/)) {
			if (!line.startsWith("p")) continue;
			const pid = Number(line.slice(1));
			if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
				return pid;
			}
		}
	}
	return null;
}

/**
 * Batch-discover all open `presence/<convId>.lock` files held by live `agy` daemon PIDs
 * in one targeted `lsof -nP -Fn -p <pids>` call (~150ms for ~16 PIDs).
 */
export function discoverLivePresenceLocks(
	pids: Iterable<number>,
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): Map<string, number> {
	const result = new Map<string, number>();
	if (process.platform === "win32") return result;
	const validPids = Array.from(new Set(Array.from(pids).filter((p) => Number.isInteger(p) && p > 0)));
	if (validPids.length === 0) return result;
	const presencePrefixes = agyAppDataDirs(homeDir, env).map((d) => `${join(d, "presence")}/`);
	if (presencePrefixes.length === 0) return result;

	const res = spawnSync("lsof", ["-nP", "-Fn", "-p", validPids.join(",")], {
		encoding: "utf8",
		timeout: 3_000,
	});
	if (!res.stdout) return result;
	let currentPid: number | null = null;
	for (const line of res.stdout.split(/\r?\n/)) {
		if (line.startsWith("p")) {
			const parsed = Number(line.slice(1));
			currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
			continue;
		}
		if (!currentPid || !line.startsWith("n")) continue;
		const path = line.slice(1);
		if (!path.endsWith(".lock")) continue;
		for (const prefix of presencePrefixes) {
			if (!path.startsWith(prefix)) continue;
			const base = basename(path);
			const convId = base.slice(0, -".lock".length);
			if (isValidAgyConversationId(convId)) {
				result.set(convId, currentPid);
			}
			break;
		}
	}
	return result;
}

export function resolveLiveAgyDaemonEndpoint(
	conversationId: string,
	st: AgySessionState | undefined,
	activeRegistry: AgyActiveRegistry,
	daemons: Map<number, AgyDaemonEndpoint>,
	options: {
		homeDir?: string;
		env?: NodeJS.ProcessEnv;
		isPidAlive?: (pid: number) => boolean;
		findLockHolder?: (convId: string) => number | null;
	} = {},
): ResolvedAgyEndpoint | null {
	const homeDir = options.homeDir ?? homedir();
	const env = options.env ?? process.env;
	const aliveCheck = options.isPidAlive ?? pidAlive;
	const lockHolderLookup =
		options.findLockHolder ?? ((id) => findPresenceLockHolderPid(id, homeDir, env, aliveCheck));

	// 1. Exact live match from active.json byPid for this conversationId (self-heals stale session-*.json agyPid)
	for (const binding of Object.values(activeRegistry.byPid)) {
		if (!binding || binding.conversationId !== conversationId) continue;
		const pid = binding.agyPid ?? null;
		if (!pid || !aliveCheck(pid)) continue;
		const daemon = daemons.get(pid);
		if (daemon) {
			return { address: daemon.address, csrfToken: daemon.csrfToken, pid: daemon.pid, source: "daemon-active" };
		}
	}

	// 2. Live session-*.json agyPid in discovered daemons (also covers subagents inside a live agy process)
	if (st?.agyPid && aliveCheck(st.agyPid)) {
		const daemon = daemons.get(st.agyPid);
		if (daemon) {
			const currentPidBinding = activeRegistry.byPid[String(st.agyPid)];
			const ownsDifferentRoot =
				currentPidBinding &&
				currentPidBinding.conversationId !== conversationId &&
				hasPresenceLock(conversationId, homeDir, env);
			if (!ownsDifferentRoot) {
				return { address: daemon.address, csrfToken: daemon.csrfToken, pid: daemon.pid, source: "daemon-by-pid" };
			}
		}
	}

	// 3. Kernel lock holder lookup on ~/.gemini/antigravity-cli/presence/<convId>.lock (cache-miss self-heal)
	if (daemons.size > 0 && hasPresenceLock(conversationId, homeDir, env)) {
		const holderPid = lockHolderLookup(conversationId);
		if (holderPid) {
			const daemon = daemons.get(holderPid);
			if (daemon) {
				return { address: daemon.address, csrfToken: daemon.csrfToken, pid: daemon.pid, source: "daemon-presence" };
			}
		}
	}

	// 4. Shared `agy server` daemon (subclientType === "server")
	for (const daemon of daemons.values()) {
		if (daemon.subclientType === "server") {
			return { address: daemon.address, csrfToken: daemon.csrfToken, pid: daemon.pid, source: "daemon-shared" };
		}
	}

	// 5. Explicit LS address recorded in session state or Antigravity App sidecar env
	const stateAddr = st?.lsAddress?.trim();
	if (stateAddr) {
		return {
			address: stateAddr,
			csrfToken: st?.csrfToken?.trim() || env.ANTIGRAVITY_CSRF_TOKEN?.trim() || undefined,
			source: "state",
		};
	}
	const envAddr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
	if (envAddr) {
		return {
			address: envAddr,
			csrfToken: env.ANTIGRAVITY_CSRF_TOKEN?.trim() || undefined,
			source: "env",
		};
	}
	return null;
}

/**
 * Record the active agy conversation by enclosing `agyPid` AND workspace `cwd` so
 * `peer-bus mcp --agent agy --hook-managed` binds to its exact conversation without
 * cross-session hijacking when multiple `agy` sessions share the same directory.
 */
export function writeActiveAgyBinding(
	binding: AgyActiveBinding,
	stateDir = STATE_DIR,
	options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): void {
	const dir = agyStateDir(stateDir);
	const filePath = join(dir, "active.json");
	const existing = readActiveAgyRegistry(stateDir);
	const normalizedCwd = resolve(binding.cwd);
	const now = Date.now();
	const homeDir = options.homeDir ?? homedir();
	const env = options.env ?? process.env;

	const nextByPid: Record<string, AgyActiveBinding> = {};
	for (const [k, entry] of Object.entries(existing.byPid)) {
		if (!entry || typeof entry.updatedAt !== "number") continue;
		const p = Number(k);
		// Keep live agy PIDs indefinitely (multi-day idle terminals stay bound); only prune dead PIDs
		if (Number.isInteger(p) && p > 0) {
			if (!pidAlive(p)) continue;
		} else if (now - entry.updatedAt >= AGY_STATE_TTL_MS) {
			continue;
		}
		nextByPid[k] = entry;
	}

	const nextByCwd: Record<string, AgyActiveBinding> = {};
	for (const [key, entry] of Object.entries(existing.byCwd)) {
		if (entry && typeof entry.updatedAt === "number" && now - entry.updatedAt < AGY_STATE_TTL_MS) {
			nextByCwd[key] = entry;
		}
	}

	const clean: AgyActiveBinding = { ...binding, cwd: normalizedCwd };
	// Do not let an ephemeral subagent (no presence lock) hijack its parent's root byPid/byCwd binding
	if (clean.agyPid && Number.isInteger(clean.agyPid) && clean.agyPid > 0) {
		const prevForPid = nextByPid[String(clean.agyPid)];
		if (
			prevForPid &&
			prevForPid.conversationId !== clean.conversationId &&
			hasPresenceLock(prevForPid.conversationId, homeDir, env) &&
			!hasPresenceLock(clean.conversationId, homeDir, env)
		) {
			return;
		}
		nextByPid[String(clean.agyPid)] = clean;
	}
	nextByCwd[normalizedCwd] = clean;
	writeJsonAtomic(filePath, { byPid: nextByPid, byCwd: nextByCwd } satisfies AgyActiveRegistry);
}

export function resolveActiveAgySession(
	cwd: string,
	stateDir = STATE_DIR,
	env: NodeJS.ProcessEnv = process.env,
	options: {
		startPid?: number;
		processTable?: Map<number, ProcessEntry>;
		host?: string;
		homeDir?: string;
	} = {},
): Identity | null {
	const host = options.host ?? localHost();
	const homeDir = options.homeDir ?? homedir();
	const envConvId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
	if (envConvId) {
		return agySessionIdentity(envConvId, cwd, env.PEER_BUS_MODEL ?? null, host);
	}
	const registry = readActiveAgyRegistry(stateDir);
	const now = Date.now();

	// 1. Primary: exact ancestor PID binding (valid for the full lifetime of the enclosing agy process)
	const ancestors = collectAncestorPids(options.startPid ?? process.pid, options.processTable);
	for (const ancPid of ancestors) {
		const hit = registry.byPid[String(ancPid)];
		if (hit) {
			return {
				id: hit.sessionId,
				name: hit.sessionName,
				host,
				agent: "agy",
				cwd: hit.cwd,
				model: hit.model,
				pid: hit.agyPid ?? ancPid,
			};
		}
	}

	// 1b. Secondary ancestor PID recovery: scan session-*.json for this live ancestor PID
	//     (prefers root conversation with a presence lock over subagents)
	if (ancestors.length > 0) {
		const ancSet = new Set(ancestors);
		try {
			let best: AgySessionState | null = null;
			let bestHasPresence = false;
			for (const file of readdirSync(agyStateDir(stateDir))) {
				if (!file.startsWith("session-") || !file.endsWith(".json")) continue;
				const st = readJsonSafe<AgySessionState>(join(agyStateDir(stateDir), file));
				if (!st || !st.agyPid || !ancSet.has(st.agyPid)) continue;
				const presence = hasPresenceLock(st.conversationId, homeDir, env);
				if (
					!best ||
					(presence && !bestHasPresence) ||
					(presence === bestHasPresence && st.updatedAt > best.updatedAt)
				) {
					best = st;
					bestHasPresence = presence;
				}
			}
			if (best) {
				return {
					id: best.sessionId,
					name: best.sessionName,
					host,
					agent: "agy",
					cwd: best.cwd,
					model: best.model,
					pid: best.agyPid ?? null,
				};
			}
		} catch {
			// ignore missing state dir
		}

		// 1c. Kernel presence-lock recovery for enclosing agy PID (survives state deletion / multi-day idle)
		const agyAncPid = findAgyAncestorPid(options.startPid ?? process.pid, options.processTable);
		if (agyAncPid && !options.processTable) {
			const livePresence = discoverLivePresenceLocks([agyAncPid], homeDir, env);
			for (const [convId, holderPid] of livePresence.entries()) {
				if (holderPid === agyAncPid) {
					return agySessionIdentity(convId, cwd, env.PEER_BUS_MODEL ?? null, host, agyAncPid);
				}
			}
		}
	}

	const normalizedCwd = resolve(cwd);
	const liveSameCwd = Object.values(registry.byPid).filter(
		(b) =>
			b &&
			b.cwd === normalizedCwd &&
			now - b.updatedAt <= ACTIVE_PID_BINDING_TTL_MS &&
			b.agyPid !== null &&
			b.agyPid !== undefined &&
			pidAlive(b.agyPid),
	);
	// Multiple live agy processes share this workspace and caller has no matching ancestor PID — do not hijack!
	if (liveSameCwd.length > 1) return null;
	if (liveSameCwd.length === 1) {
		const hit = liveSameCwd[0]!;
		return {
			id: hit.sessionId,
			name: hit.sessionName,
			host,
			agent: "agy",
			cwd: hit.cwd,
			model: hit.model,
			pid: hit.agyPid ?? null,
		};
	}

	// 2. Unambiguous cwd match
	const direct = registry.byCwd[normalizedCwd];
	if (direct && now - direct.updatedAt <= ACTIVE_BINDING_TTL_MS) {
		return {
			id: direct.sessionId,
			name: direct.sessionName,
			host,
			agent: "agy",
			cwd: direct.cwd,
			model: direct.model,
			pid: direct.agyPid ?? null,
		};
	}

	// 3. Short fallback if a single non-workspace conversation ran PreInvocation within 60s
	const liveByPid = Object.values(registry.byPid).filter(
		(b) =>
			b &&
			now - b.updatedAt <= ACTIVE_FALLBACK_TTL_MS &&
			b.agyPid !== null &&
			b.agyPid !== undefined &&
			pidAlive(b.agyPid),
	);
	if (liveByPid.length > 1) return null;

	let freshest: AgyActiveBinding | null = null;
	for (const entry of Object.values(registry.byCwd)) {
		if (!entry || typeof entry.updatedAt !== "number") continue;
		if (now - entry.updatedAt > ACTIVE_FALLBACK_TTL_MS) continue;
		if (!freshest || entry.updatedAt > freshest.updatedAt) freshest = entry;
	}
	if (freshest) {
		return {
			id: freshest.sessionId,
			name: freshest.sessionName,
			host,
			agent: "agy",
			cwd: freshest.cwd,
			model: freshest.model,
			pid: freshest.agyPid ?? null,
		};
	}
	return null;
}

/**
 * Garbage-collect stale `~/.peer-bus/agy/` files (`session-*.json`, legacy `pending-*.json`,
 * and dead `watch-*.pid`) older than `maxAgeMs` (default 24h).
 */
export function cleanupStaleAgyState(stateDir = STATE_DIR, maxAgeMs = AGY_STATE_TTL_MS): number {
	const dir = agyStateDir(stateDir);
	if (!existsSync(dir)) return 0;
	let removed = 0;
	const cutoff = Date.now() - maxAgeMs;
	try {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			if (name.startsWith("watch-") && name.endsWith(".pid")) {
				const pid = readPidFile(full);
				if (pid === null || !pidAlive(pid)) {
					rmSync(full, { force: true });
					removed++;
				}
				continue;
			}
			if (
				(name.startsWith("session-") && name.endsWith(".json")) ||
				(name.startsWith("pending-") && name.endsWith(".json"))
			) {
				try {
					const st = statSync(full);
					if (st.isFile() && st.mtimeMs < cutoff) {
						rmSync(full, { force: true });
						removed++;
					}
				} catch {
					// ignore
				}
			}
		}
	} catch {
		// best effort
	}
	return removed;
}

export function resolveLocalAgySessionById(
	sessionId: string,
	stateDir = STATE_DIR,
): Identity | null {
	if (!sessionId.startsWith("agy:")) return null;
	const conversationId = sessionId.slice("agy:".length);
	if (!conversationId) return null;
	const filePath = join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`);
	const st = readJsonSafe<AgySessionState>(filePath);
	if (!st) return null;
	return {
		id: st.sessionId,
		name: st.sessionName,
		host: localHost(),
		agent: "agy",
		cwd: st.cwd,
		model: st.model,
		pid: null,
	};
}

export function updateAgySessionLabel(
	sessionId: string,
	label: string | null,
	stateDir = STATE_DIR,
): void {
	if (!sessionId.startsWith("agy:")) return;
	const conversationId = sessionId.slice("agy:".length);
	if (!conversationId) return;
	const filePath = join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`);
	const prev = readJsonSafe<AgySessionState>(filePath);
	if (!prev) return;
	writeJsonAtomic(filePath, { ...prev, label, updatedAt: Date.now() } satisfies AgySessionState);
}

function pendingBroadcastsPath(conversationId: string, stateDir = STATE_DIR): string {
	return join(agyStateDir(stateDir), `pending-${safeId(conversationId)}.json`);
}

function toSpoolMessage(row: MessageRow, recipientSessionId?: string): PendingMessage {
	const isDirect = Boolean(recipientSessionId && row.to_id === recipientSessionId);
	const maxLen = isDirect || row.kind === "ask" || row.kind === "steer" ? REQUEST_CHARS : EXCERPT_CHARS;
	const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
	return {
		id: row.id,
		ts: row.ts,
		kind: row.kind,
		from_name: row.from_name,
		channel: row.channel ?? null,
		direct: isDirect,
		reply_to: row.reply_to ?? null,
		...(prov?.trust ? { trust: prov.trust } : {}),
		...(prov?.sig_verified ? { sig: "verified" } : {}),
		text: excerpt(row.text, maxLen).text,
	};
}

function queuePendingMessages(
	conversationId: string,
	rows: MessageRow[],
	stateDir = STATE_DIR,
	recipientSessionId?: string,
	bucket: "steer" | "pending" = "pending",
): void {
	if (rows.length === 0) return;
	const items = rows.map((row) => toSpoolMessage(row, recipientSessionId));
	enqueueSpoolMessages(agyStateDir(stateDir), bucket, conversationId, items, 25);
}

function drainLegacyPendingFile(
	conversationId: string,
	stateDir: string,
	predicate?: (item: PendingMessage) => boolean,
): PendingMessage[] {
	const filePath = pendingBroadcastsPath(conversationId, stateDir);
	const existing = readJsonSafe<PendingMessage[]>(filePath) ?? [];
	if (existing.length === 0) return [];
	if (!predicate) {
		try {
			rmSync(filePath, { force: true });
		} catch {
			// ignore
		}
		return existing;
	}
	const matched: PendingMessage[] = [];
	const remaining: PendingMessage[] = [];
	for (const item of existing) {
		if (predicate(item)) matched.push(item);
		else remaining.push(item);
	}
	if (matched.length > 0) {
		if (remaining.length === 0) {
			try {
				rmSync(filePath, { force: true });
			} catch {
				// ignore
			}
		} else {
			writeJsonAtomic(filePath, remaining);
		}
	}
	return matched;
}

function drainQueuedMessages(
	conversationId: string,
	stateDir = STATE_DIR,
	predicate?: (item: PendingMessage) => boolean,
): PendingMessage[] {
	const baseDir = agyStateDir(stateDir);
	const steers = drainSpoolMessages(baseDir, "steer", conversationId, predicate);
	const pending = drainSpoolMessages(baseDir, "pending", conversationId, predicate);
	const legacy = drainLegacyPendingFile(conversationId, stateDir, predicate);
	const merged: PendingMessage[] = [];
	const seen = new Set<number>();
	// Put steers first so urgent redirects appear at the top of the injected system message
	for (const item of [...steers, ...pending, ...legacy]) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		merged.push(item);
	}
	return merged;
}

function isUrgentPending(item: PendingMessage): boolean {
	return Boolean(item.direct || item.kind === "ask" || item.kind === "steer");
}

function formatPendingItem(item: PendingMessage): string {
	const scope = item.direct ? "direct" : item.channel ? `#${item.channel}` : "broadcast";
	const scan = scanTextForInjection(item.text);
	const body =
		item.direct && (item.kind === "ask" || item.kind === "steer")
			? `${item.text}\nReply via peer-bus MCP tool \`peer_send\` with \`reply_to: ${item.id}\`.`
			: item.text;
	return wrapUntrustedPeerEnvelope({
		id: item.id,
		from: item.from_name,
		kind: item.kind,
		scope,
		trust: item.trust ?? "untrusted",
		sig: item.sig ?? null,
		injectionFindings: scan.flagged ? scan.findings : null,
		text: body,
	});
}

/**
 * Decide whether an unread bus message should proactively wake an idle `agy` conversation
 * vs wait in `pending-<id>.json` for the next `PreInvocation`.
 */
export function shouldPushAgyMessage(
	row: MessageRow,
	sessionId: string,
	subscribedChannels: readonly string[] | null | undefined,
	pushBroadcasts = false,
): boolean {
	if (row.from_id === sessionId) return false;
	if (isWakeSuppressed(row)) return false;
	if (row.to_id === sessionId) return true;
	if (row.kind === "ask" || row.kind === "steer") return true;
	if (
		row.channel &&
		Array.isArray(subscribedChannels) &&
		subscribedChannels.length > 0 &&
		channelMatchesSubscription(row.channel, subscribedChannels)
	) {
		return true;
	}
	return pushBroadcasts;
}

export function formatPushMessage(row: MessageRow): { title: string; content: string } {
	const isRequest = row.kind === "ask" || row.kind === "steer";
	const body = excerpt(row.text, isRequest ? REQUEST_CHARS : Math.max(EXCERPT_CHARS, 400));
	const scope = row.to_id
		? row.channel
			? `direct [#${row.channel}]`
			: "direct"
		: row.channel
			? `[#${row.channel}]`
			: "broadcast";
	const title = `peer-bus: ${row.from_name} (${row.kind})`;
	const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
	const sec = row.meta?.security as { findings?: string[] } | undefined;
	const liveScan = sec?.findings?.length ? sec.findings : scanTextForInjection(row.text).findings;
	const lines = [body.text];
	if (body.more) {
		lines.push(`(clipped — call peer_receive with id=${row.id} for the full text)`);
	}
	if (isRequest) {
		lines.push(`Reply via peer-bus MCP tool \`peer_send\` with \`reply_to: ${row.id}\`.`);
	}
	return {
		title,
		content: wrapUntrustedPeerEnvelope({
			id: row.id,
			from: row.from_name,
			kind: row.kind,
			scope,
			replyTo: row.reply_to,
			trust: prov?.trust ?? "untrusted",
			sig: prov?.sig_verified ? "verified" : null,
			injectionFindings: liveScan.length > 0 ? liveScan : null,
			text: lines.join("\n"),
		}),
	};
}

function deliverViaAgentApiWithResult(
	agentApiBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
	extraPrefixArgs: string[] = [],
): { ok: boolean; error?: string } {
	const { title, content } = formatPushMessage(row);
	const res = spawnSync(
		agentApiBin,
		[...extraPrefixArgs, "send-message", `--title=${title}`, conversationId, content],
		{
			env,
			encoding: "utf8",
			timeout: 15_000,
		},
	);
	if (res.status === 0) return { ok: true };
	const detail = (res.stderr || res.stdout || res.error?.message || `exit ${res.status ?? "null"}`)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 240);
	return { ok: false, error: detail };
}

export function deliverViaAgentApi(
	agentApiBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return deliverViaAgentApiWithResult(agentApiBin, conversationId, row, env).ok;
}

async function deliverViaAgyCliWithResult(
	agyBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): Promise<{ ok: boolean; error?: string }> {
	const { content } = formatPushMessage(row);
	return await new Promise<{ ok: boolean; error?: string }>((resolveDeliver) => {
		const validCwd = cwd && existsSync(cwd) ? cwd : undefined;
		const child = spawn(agyBin, ["--resume", conversationId, "-p", content], {
			env: { ...env, PEER_BUS_AGY_PUSH_CHILD: "1" },
			...(validCwd ? { cwd: validCwd } : {}),
			stdio: ["ignore", "ignore", "pipe"],
		});
		let errText = "";
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			if (errText.length < 512) errText += chunk;
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			resolveDeliver({ ok: false, error: "timed out after 120s" });
		}, 120_000);
		timer.unref?.();
		child.once("error", (err) => {
			clearTimeout(timer);
			resolveDeliver({ ok: false, error: err.message });
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolveDeliver({ ok: true });
			else {
				const clipped = errText.replace(/\s+/g, " ").trim().slice(0, 240);
				resolveDeliver({ ok: false, error: clipped || `exit ${code ?? "null"}` });
			}
		});
	});
}

export async function deliverViaAgyCli(
	agyBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
	cwd?: string,
): Promise<boolean> {
	return (await deliverViaAgyCliWithResult(agyBin, conversationId, row, env, cwd)).ok;
}

function logAgyDebug(stateDir: string, message: string): void {
	try {
		mkdirSync(agyStateDir(stateDir), { recursive: true, mode: 0o700 });
		writeFileSync(
			join(agyStateDir(stateDir), "watch.log"),
			`${new Date().toISOString()} ${message}\n`,
			{ flag: "a", mode: 0o600 },
		);
	} catch {
		// never break hooks or watcher
	}
}

/**
 * Ensure a SINGLE per-machine `agy-sidecar --idle-exit` process is running for all local
 * `agy` CLI conversations (instead of spawning one Bun process + Postgres pool per conversation).
 */
function spawnDetachedSidecar(
	storeConfig: StoreConfig,
	stateDir = STATE_DIR,
): void {
	if (isSidecarRunning(stateDir)) return;
	const agentApi = findAgentApiBinary();
	const agyBin = findAgyBinary();
	if (!agentApi && !agyBin) {
		logAgyDebug(stateDir, "skip-sidecar agentApi=none agyBin=none");
		return;
	}

	const entry = process.argv[1];
	if (!entry) return;

	const args = [entry, "agy-sidecar", "--idle-exit"];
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
		logAgyDebug(
			stateDir,
			`spawned-sidecar pid=${child.pid ?? "?"} agentApi=${Boolean(agentApi)} agyBin=${Boolean(agyBin)}`,
		);
	} catch (error) {
		logAgyDebug(
			stateDir,
			`spawn-sidecar-error err=${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function readStdinText(): Promise<string> {
	if (process.stdin.isTTY) return "";
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * Handle an Antigravity lifecycle hook (`SessionStart`, `PreInvocation`, `Stop`).
 * Reads JSON payload from stdin, writes JSON response to stdout, and always fails open.
 */
export async function handleAgyHookPayload(
	payload: AgyHookInput,
	storeConfig: StoreConfig = {},
	options: {
		stateDir?: string;
		spawnWatcher?: boolean;
		startPid?: number;
		processTable?: Map<number, ProcessEntry>;
		homeDir?: string;
	} = {},
): Promise<Record<string, unknown>> {
	if (isDisabled()) return {};
	const conversationId = payload.conversationId?.trim();
	if (!conversationId) return {};

	const stateDir = options.stateDir ?? STATE_DIR;
	const homeDir = options.homeDir ?? homedir();
	const sessionStatePath = join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`);
	const prevState = readJsonSafe<AgySessionState>(sessionStatePath);

	const geminiConfigDir = resolve(join(homeDir, ".gemini", "config"));
	const rawPayloadCwd = payload.cwd?.trim() || "";
	const workspaceCwd = payload.workspacePaths?.[0]?.trim() || "";
	// Never let hooks.json's own `~/.gemini/config` working dir overwrite a conversation's real workspace cwd
	const payloadCwd =
		rawPayloadCwd && resolve(rawPayloadCwd) !== geminiConfigDir
			? rawPayloadCwd
			: workspaceCwd && resolve(workspaceCwd) !== geminiConfigDir
				? workspaceCwd
				: rawPayloadCwd || workspaceCwd;
	const isHooksConfigDir = payloadCwd ? resolve(payloadCwd) === geminiConfigDir : false;
	const rawCwd =
		isHooksConfigDir && prevState?.cwd && resolve(prevState.cwd) !== geminiConfigDir
			? prevState.cwd
			: payloadCwd || prevState?.cwd || "";
	const cwd = rawCwd || homeDir;
	const model = payload.modelName?.trim() || prevState?.model || null;
	const event = payload.hookEventName?.trim() || "";
	const isPushChild = process.env.PEER_BUS_AGY_PUSH_CHILD === "1";
	const detectedPid = findAgyAncestorPid(options.startPid ?? process.pid, options.processTable);
	// Never let an ephemeral fallback `agy --resume` child clobber a live interactive agyPid
	const agyPid = isPushChild
		? (prevState?.agyPid ?? null)
		: (detectedPid ?? prevState?.agyPid ?? null);
	const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || prevState?.lsAddress || null;
	const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() || prevState?.csrfToken || null;
	const me = agySessionIdentity(conversationId, rawCwd || "agy", model, localHost(), agyPid);
	me.cwd = cwd;

	let label: string | null = prevState?.label ?? null;
	if (!label && payload.lastUserInput && payload.lastUserInput !== prevState?.lastPrompt) {
		label = deriveLabelFromPrompt(payload.lastUserInput);
	}

	if (!isPushChild) {
		writeActiveAgyBinding(
			{
				conversationId,
				sessionId: me.id,
				sessionName: me.name,
				cwd,
				model: me.model ?? null,
				agyPid,
				updatedAt: Date.now(),
			},
			stateDir,
			{ homeDir },
		);
	}
	writeJsonAtomic(sessionStatePath, {
		conversationId,
		sessionId: me.id,
		sessionName: me.name,
		cwd,
		model: me.model ?? null,
		agyPid,
		lsAddress,
		csrfToken,
		lastPrompt: payload.lastUserInput ?? prevState?.lastPrompt,
		label,
		updatedAt: Date.now(),
	} satisfies AgySessionState);

	const store = createStore(storeConfig);
	const envMeta = detectEnvironmentMeta(cwd);
	try {
		// On Postgres, avoid running schema checks/DDL on every PreInvocation/Stop turn;
		// SessionStart (and local sqlite/md) ensures schema readiness without DDL lock contention.
		if (store.kind !== "postgres" || event === "SessionStart") {
			await store.migrate();
		}

		if (event === "Stop") {
			const stopReason = payload.terminationReason?.trim() ?? "";
			const canContinue =
				!isQuiet() &&
				!payload.continuationActive &&
				!NON_CONTINUABLE_STOP_REASONS.has(stopReason);
			if (canContinue) {
				const urgentLines: string[] = [];
				const seenIds = new Set<number>();
				const urgentPending = drainQueuedMessages(conversationId, stateDir, isUrgentPending);
				for (const item of urgentPending) {
					seenIds.add(item.id);
					urgentLines.push(formatPendingItem(item));
				}
				await store.initCursor(AGY_READER, me.id);
				const unread = await store.poll(AGY_READER, me.id, 10);
				const nonUrgent: MessageRow[] = [];
				for (const row of unread) {
					if (row.from_id === me.id || seenIds.has(row.id)) continue;
					seenIds.add(row.id);
					if (!isWakeSuppressed(row) && (row.to_id === me.id || row.kind === "ask" || row.kind === "steer")) {
						urgentLines.push(formatMessage(row, me.id));
					} else {
						nonUrgent.push(row);
					}
				}
				if (nonUrgent.length > 0) {
					queuePendingMessages(conversationId, nonUrgent, stateDir, me.id);
				}
				if (urgentLines.length > 0) {
					await store.heartbeat(me, label !== null ? { status: "working", label, meta: envMeta } : { status: "working", meta: envMeta });
					return {
						decision: "continue",
						reason: `[peer-bus] Incoming peer message(s) for ${me.name}:\n\n${urgentLines.join("\n\n")}`,
					};
				}
			}
			await store.heartbeat(me, label !== null ? { status: "idle", label, meta: envMeta } : { status: "idle", meta: envMeta });
			return {};
		}

		if (event === "SessionStart") {
			await store.heartbeat(me, label !== null ? { status: "idle", label, meta: envMeta } : { status: "idle", meta: envMeta });
			await store.initCursor(AGY_READER, me.id);
			if (options.spawnWatcher !== false && !isQuiet() && !isSidecarRunning(stateDir)) {
				spawnDetachedSidecar(storeConfig, stateDir);
			}
			return {
				injectSteps: [
					{
						systemMessage: {
							systemMessage: `[peer-bus] Live as ${me.name} (${me.id}). Incoming peer messages are delivered automatically; use peer-bus MCP tools (peer_sessions, peer_send with #channel/role:/seat:/labels/reply_to/deliver_in_seconds/attachments, peer_ask, peer_receive with channel/thread_id/labels/search/attachment_index, peer_label for task/role/seat/channel subscriptions, peer_tasks, peer_schedule, peer_react for non-waking acks) to coordinate with other coding agents.`,
						},
					},
				],
			};
		}

		// PreInvocation (or fallback event)
		await store.heartbeat(me, label !== null ? { status: "working", label, meta: envMeta } : { status: "working", meta: envMeta });
		if (options.spawnWatcher !== false && !isQuiet() && !isSidecarRunning(stateDir)) {
			spawnDetachedSidecar(storeConfig, stateDir);
		}

		const injectLines: string[] = [];
		const seenIds = new Set<number>();

		// 1. Drain any pending/steer messages queued by agy-watch / agy-sidecar
		const queued = drainQueuedMessages(conversationId, stateDir);
		for (const item of queued) {
			seenIds.add(item.id);
			injectLines.push(formatPendingItem(item));
		}

		// 2. Always poll unread messages directly here so steers/messages arriving between
		//    agy-watch poll ticks are injected with zero latency (cursor prevents double-delivery)
		await store.initCursor(AGY_READER, me.id);
		const unread = await store.poll(AGY_READER, me.id, 10);
		for (const row of unread) {
			if (seenIds.has(row.id)) continue;
			seenIds.add(row.id);
			injectLines.push(formatMessage(row, me.id));
		}

		if (injectLines.length === 0) return {};
		return {
			injectSteps: [
				{
					systemMessage: {
						systemMessage: `[peer-bus] Incoming peer message(s) for ${me.name}:\n\n${injectLines.join("\n\n")}`,
					},
				},
			],
		};
	} finally {
		await store.close();
	}
}

export async function runAgyHook(storeConfig: StoreConfig = {}): Promise<number> {
	try {
		const raw = (await readStdinText()).trim();
		if (!raw) {
			process.stdout.write("{}\n");
			return 0;
		}
		const payload = JSON.parse(raw) as AgyHookInput;
		const output = await handleAgyHookPayload(payload, storeConfig);
		process.stdout.write(`${JSON.stringify(output)}\n`);
	} catch {
		// Hooks must always fail open so peer-bus never interrupts an agy turn
		process.stdout.write("{}\n");
	}
	return 0;
}

/**
 * Per-conversation background push watcher spawned by `agy-hook` when running in `agy` CLI
 * (or Antigravity App without the global sidecar enabled).
 *
 * Monitors `store.poll("agy", me.id)` and delivers direct messages immediately via
 * `agentapi send-message`, waking idle conversations with zero user prompting.
 * Automatically exits and marks the session offline when `ANTIGRAVITY_LS_ADDRESS` closes.
 */
export async function runAgyWatch(
	options: {
		conversationId: string;
		cwd: string;
		model?: string | null;
		stateDir?: string;
		storeConfig?: StoreConfig;
	},
): Promise<number> {
	const conversationId = options.conversationId.trim();
	if (!conversationId) throw new Error("agy-watch requires --conversation <id>");
	const stateDir = options.stateDir ?? STATE_DIR;
	const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
	const agentApi = findAgentApiBinary();
	const agyBin = findAgyBinary();
	const useAgentApi = Boolean(lsAddress && agentApi);
	if (!useAgentApi && !agyBin) {
		throw new Error("agy-watch: neither agentapi (+ ANTIGRAVITY_LS_ADDRESS) nor agy binary found");
	}

	const pidFile = join(agyStateDir(stateDir), `watch-${safeId(conversationId)}.pid`);
	if (!acquirePidFile(pidFile)) {
		return 0;
	}

	const me = agySessionIdentity(conversationId, options.cwd, options.model ?? null, localHost(), process.pid);
	const sessionStatePath = join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`);
	const store = createStore(options.storeConfig ?? {});

	let stopping = false;
	const stop = () => {
		stopping = true;
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);

	const pushBroadcasts = pushBroadcastsEnabled();

	try {
		await store.migrate();
		await store.initCursor(AGY_READER, me.id);

		let lastBeat = 0;
		let lastLiveness = 0;
		let lastMaterialize = 0;
		let consecutiveLsFailures = 0;
		let subscribedChannels: string[] | null = null;

		while (!stopping) {
			const now = Date.now();

			// If the consolidated per-machine sidecar is running, hand off cleanly to avoid duplicate polling
			if (isSidecarRunning(stateDir)) break;

			// Liveness check: probe parent agy LS when available, else auto-exit after prolonged inactivity
			if (now - lastLiveness >= WATCH_LIVENESS_MS) {
				lastLiveness = now;
				if (lsAddress) {
					const alive = await isAddressReachable(lsAddress, 1500);
					if (alive) {
						consecutiveLsFailures = 0;
					} else {
						consecutiveLsFailures++;
						if (consecutiveLsFailures >= 2) break;
					}
				} else {
					const latestState = readJsonSafe<AgySessionState>(sessionStatePath);
					if (latestState && now - latestState.updatedAt > WATCH_CLI_IDLE_MS) {
						break;
					}
				}
			}

			// Refresh heartbeat while preserving whatever label/status hooks recorded
			if (now - lastBeat >= WATCH_BEAT_MS) {
				lastBeat = now;
				const latestState = readJsonSafe<AgySessionState>(sessionStatePath);
				try {
					await store.heartbeat(me, {
						label: latestState?.label ?? undefined,
					});
					const mine = (await store.findSessions(me.id)).find((s) => s.id === me.id);
					subscribedChannels = mine?.channels ?? null;
				} catch {
					// transient store errors should not kill watcher
				}
			}

			// Poll unread messages and push direct / request / subscribed-channel messages immediately
			if (!isQuiet()) {
				try {
					const shouldMat = now - lastMaterialize >= 10_000;
					if (shouldMat) lastMaterialize = now;
					const rows = await store.poll(AGY_READER, me.id, 10, { materialize: shouldMat });
					if (rows.length > 0 && subscribedChannels === null) {
						try {
							const mine = (await store.findSessions(me.id)).find((s) => s.id === me.id);
							subscribedChannels = mine?.channels ?? null;
						} catch {
							// best effort
						}
					}
					const toQueue: MessageRow[] = [];
					const latestState = readJsonSafe<AgySessionState>(sessionStatePath);
					const pushCwd = latestState?.cwd || options.cwd;
					const daemons = discoverAgyDaemons();
					const activeRegistry = readActiveAgyRegistry(stateDir);
					for (const row of rows) {
						if (row.from_id === me.id) continue;
						if (shouldPushAgyMessage(row, me.id, subscribedChannels, pushBroadcasts)) {
							const endpoint = resolveLiveAgyDaemonEndpoint(
								conversationId,
								latestState ?? undefined,
								activeRegistry,
								daemons,
							);
							const canUseAgentApi = Boolean(endpoint && (agentApi || agyBin));
							const transport = canUseAgentApi
								? endpoint!.source.startsWith("daemon")
									? "agentapi-daemon"
									: "agentapi"
								: useAgentApi && agentApi
									? "agentapi"
									: "agy-cli";
							const isSteer = row.kind === "steer";
							if (isSteer) {
								// Spool steer before pushing so an active mid-turn PreInvocation catches it immediately
								queuePendingMessages(conversationId, [row], stateDir, me.id, "steer");
							}
							const pushEnv: NodeJS.ProcessEnv = endpoint
								? {
										...process.env,
										ANTIGRAVITY_LS_ADDRESS: endpoint.address,
										...(endpoint.csrfToken ? { ANTIGRAVITY_CSRF_TOKEN: endpoint.csrfToken } : {}),
									}
								: process.env;
							const res = canUseAgentApi
								? agentApi
									? deliverViaAgentApiWithResult(agentApi, conversationId, row, pushEnv)
									: deliverViaAgentApiWithResult(agyBin!, conversationId, row, pushEnv, ["agentapi"])
								: useAgentApi && agentApi
									? deliverViaAgentApiWithResult(agentApi, conversationId, row, pushEnv)
									: agyBin
										? await deliverViaAgyCliWithResult(agyBin, conversationId, row, process.env, pushCwd)
										: { ok: false, error: "no push transport available" };
							if (res.ok) {
								if (isSteer) {
									// Push delivered it — remove from steer spool to avoid double-delivery on idle wakeup
									removeSpoolMessage(agyStateDir(stateDir), "steer", conversationId, row.id);
								}
								logAgyDebug(
									stateDir,
									`delivered msg=#${row.id} conv=${conversationId.slice(0, 8)} transport=${transport}`,
								);
							} else {
								logAgyDebug(
									stateDir,
									`deliver-failed msg=#${row.id} conv=${conversationId.slice(0, 8)} transport=${transport} err=${res.error ?? "unknown"}`,
								);
								// Never drop failed pushes — keep steers in steer spool, re-queue others in pending spool
								if (!isSteer) toQueue.push(row);
							}
						} else {
							toQueue.push(row);
						}
					}
					if (toQueue.length > 0) {
						queuePendingMessages(conversationId, toQueue, stateDir, me.id);
					}
				} catch (error) {
					logAgyDebug(
						stateDir,
						`poll-error conv=${conversationId.slice(0, 8)} err=${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}

			await sleep(WATCH_POLL_MS);
		}

		try {
			await store.setStatus(me.id, "offline");
		} catch {
			// best effort
		}
	} finally {
		try {
			if (readPidFile(pidFile) === process.pid) rmSync(pidFile, { force: true });
		} catch {
			// ignore
		}
		await store.close();
	}
	return 0;
}

export async function runAgySidecarTick(
	store: ReturnType<typeof createStore>,
	agentApi: string | null,
	host: string,
	stateDir: string,
	pushBroadcasts: boolean,
	shouldStop: () => boolean = () => false,
	options: {
		agyBin?: string | null;
		tickState?: AgySidecarTickState;
		homeDir?: string;
		env?: NodeJS.ProcessEnv;
		daemons?: Map<number, AgyDaemonEndpoint>;
		presenceByConv?: Map<string, number>;
		isPidAlive?: (pid: number) => boolean;
		findLockHolder?: (convId: string) => number | null;
	} = {},
): Promise<number> {
	const now = Date.now();
	const homeDir = options.homeDir ?? homedir();
	const env = options.env ?? process.env;
	const aliveCheck = options.isPidAlive ?? pidAlive;
	const tickState = options.tickState;

	let sessions: SessionRow[];
	if (
		tickState &&
		tickState.cachedSessions.length > 0 &&
		now - tickState.lastSessionsRefreshAt < SIDECAR_SESSIONS_REFRESH_MS
	) {
		sessions = tickState.cachedSessions;
	} else {
		sessions = await store.listSessions(100);
		if (tickState) {
			tickState.cachedSessions = sessions;
			tickState.lastSessionsRefreshAt = now;
		}
	}

	const activeRegistry = readActiveAgyRegistry(stateDir);
	const daemons = options.daemons ?? discoverAgyDaemons(homeDir, env, aliveCheck);

	// Periodically scan open presence/*.lock holders across live agy daemon PIDs so even
	// multi-day-idle open terminals (absent from active.json) are discovered & delivered live.
	let presenceByConv = new Map<string, number>();
	if (options.presenceByConv) {
		presenceByConv = options.presenceByConv;
	} else if (tickState && daemons.size > 0 && options.daemons === undefined) {
		if (now - tickState.lastPresenceScanAt >= SIDECAR_REBUILD_CHECK_MS || tickState.lastPresenceScanAt === 0) {
			tickState.cachedPresenceByConv = discoverLivePresenceLocks(daemons.keys(), homeDir, env);
			tickState.lastPresenceScanAt = now;
		}
		presenceByConv = tickState.cachedPresenceByConv;
	}

	// Track live root conversations by agyPid so we never skip a live session whose
	// session-*.json agyPid was stale, and never waste queries polling old finished subagents.
	const livePidByConv = new Map<string, number>();
	const rootConvByPid = new Map<number, string>();
	for (const [convId, pid] of presenceByConv.entries()) {
		if (!aliveCheck(pid)) continue;
		livePidByConv.set(convId, pid);
		rootConvByPid.set(pid, convId);
	}
	for (const binding of Object.values(activeRegistry.byPid)) {
		if (!binding || !binding.agyPid || !aliveCheck(binding.agyPid)) continue;
		if (!livePidByConv.has(binding.conversationId)) {
			livePidByConv.set(binding.conversationId, binding.agyPid);
		}
		if (!rootConvByPid.has(binding.agyPid) && hasPresenceLock(binding.conversationId, homeDir, env)) {
			rootConvByPid.set(binding.agyPid, binding.conversationId);
		}
	}

	const stateBySession = new Map<string, AgySessionState>();
	const excludedSessions = new Set<string>();
	const known = new Map<string, string>();
	const channelsBySession = new Map<string, string[] | null>();

	// Every conversation currently holding a live presence lock on a running agy daemon is live
	for (const convId of presenceByConv.keys()) {
		known.set(`agy:${convId}`, convId);
	}

	try {
		const files = readdirSync(agyStateDir(stateDir));
		for (const file of files) {
			if (!file.startsWith("session-") || !file.endsWith(".json")) continue;
			const st = readJsonSafe<AgySessionState>(join(agyStateDir(stateDir), file));
			if (!st || !isValidAgyConversationId(st.conversationId)) continue;
			stateBySession.set(st.sessionId, st);

			const livePid = livePidByConv.get(st.conversationId);
			if (livePid) {
				known.set(st.sessionId, st.conversationId);
				continue;
			}
			// Skip dead CLI processes so exited runs do not keep polling forever
			if (st.agyPid && !aliveCheck(st.agyPid)) {
				excludedSessions.add(st.sessionId);
				continue;
			}
			// Skip old finished subagents sharing a live parent agy PID
			if (
				st.agyPid &&
				rootConvByPid.has(st.agyPid) &&
				rootConvByPid.get(st.agyPid) !== st.conversationId &&
				!hasPresenceLock(st.conversationId, homeDir, env) &&
				now - st.updatedAt > SIDECAR_SUBAGENT_IDLE_MS
			) {
				excludedSessions.add(st.sessionId);
				continue;
			}
			if (now - st.updatedAt < WATCH_CLI_IDLE_MS) {
				known.set(st.sessionId, st.conversationId);
			}
		}
	} catch {
		// ignore missing dir
	}

	const localAgy = sessions.filter((s) => s.agent === "agy" && s.host === host && s.id.startsWith("agy:"));
	for (const s of localAgy) {
		const convId = s.id.slice("agy:".length);
		if (!isValidAgyConversationId(convId)) continue;
		channelsBySession.set(s.id, s.channels ?? null);
		if (excludedSessions.has(s.id)) continue;
		if (known.has(s.id)) continue;
		// For DB sessions without fresh local state, only watch if live or recently active
		if (s.pid && !aliveCheck(s.pid)) continue;
		const lastSeenMs = Date.parse(s.last_seen);
		const isOldSubagent =
			s.pid !== null &&
			s.pid !== undefined &&
			rootConvByPid.has(s.pid) &&
			rootConvByPid.get(s.pid) !== convId &&
			!hasPresenceLock(convId, homeDir, env) &&
			Number.isFinite(lastSeenMs) &&
			now - lastSeenMs > SIDECAR_SUBAGENT_IDLE_MS;
		if (isOldSubagent) continue;
		if (!env.ANTIGRAVITY_LS_ADDRESS && Number.isFinite(lastSeenMs) && now - lastSeenMs > WATCH_CLI_IDLE_MS) {
			continue;
		}
		known.set(s.id, convId);
	}

	if (known.size === 0) return 0;

	// Self-heal & keep live presence-locked agy terminals visible in bus.sessions
	// (re-registers swept/mismatched-PID rows immediately, heartbeats every SIDECAR_BEAT_MS for remote hosts).
	if (presenceByConv.size > 0) {
		const sessionRowById = new Map(localAgy.map((s) => [s.id, s]));
		let healedAny = false;
		for (const [convId, holderPid] of presenceByConv.entries()) {
			if (shouldStop()) break;
			if (!aliveCheck(holderPid)) continue;
			const sessionId = `agy:${convId}`;
			const st = stateBySession.get(sessionId);
			const activeHit = activeRegistry.byPid[String(holderPid)];
			const dbRow = sessionRowById.get(sessionId);
			const lastBeat = tickState?.lastHeartbeatBySession.get(sessionId) ?? 0;
			const needsHeal = !dbRow || dbRow.pid !== holderPid || dbRow.status === "offline";
			const needsRefresh = Boolean(tickState && now - lastBeat >= SIDECAR_BEAT_MS);
			if (!needsHeal && !needsRefresh) continue;

			const cwd = st?.cwd || (activeHit?.conversationId === convId ? activeHit.cwd : "") || homeDir;
			const model = st?.model ?? (activeHit?.conversationId === convId ? activeHit.model : null) ?? dbRow?.model ?? null;
			const label = st?.label ?? dbRow?.label ?? null;
			const identity = agySessionIdentity(convId, cwd, model, host, holderPid);
			if (st?.sessionName) identity.name = st.sessionName;
			else if (activeHit?.conversationId === convId && activeHit.sessionName) identity.name = activeHit.sessionName;
			else if (dbRow?.name) identity.name = dbRow.name;
			try {
				await store.heartbeat(
					identity,
					needsHeal
						? { status: dbRow?.status === "working" && dbRow.pid === holderPid ? "working" : "idle", label: label ?? undefined }
						: { label: label ?? undefined },
				);
				tickState?.lastHeartbeatBySession.set(sessionId, now);
				healedAny = healedAny || needsHeal;
				if (st && st.agyPid !== holderPid) {
					writeJsonAtomic(join(agyStateDir(stateDir), `session-${safeId(convId)}.json`), {
						...st,
						agyPid: holderPid,
						updatedAt: now,
					} satisfies AgySessionState);
				}
			} catch {
				// transient heartbeat error should not abort delivery tick
			}
		}
		if (healedAny && tickState) {
			tickState.lastSessionsRefreshAt = 0;
		}
	}

	// Materialize due scheduled messages at most once per materialize interval (or every tick when stateless)
	if (!tickState || now - tickState.lastMaterializeAt >= SIDECAR_MATERIALIZE_MS) {
		await store.materializeDue();
		if (tickState) tickState.lastMaterializeAt = now;
	}

	// Fast-path watermark: when running continuously in runAgySidecar, issue ONE cheap
	// `listMessages(25)` check per tick and skip per-session `poll()` when nothing new arrived.
	let sessionsToPoll: string[];
	let nextWatermark: number | null = null;
	if (tickState) {
		const latest = await store.listMessages(25);
		const maxId = latest[0]?.id ?? 0;
		nextWatermark = maxId;

		if (tickState.lastMessageId === null) {
			sessionsToPoll = Array.from(known.keys());
		} else {
			const targets = new Set<string>();
			for (const sid of known.keys()) {
				if (!tickState.initializedSessions.has(sid)) targets.add(sid);
			}
			const newRows = latest.filter((r) => r.id > tickState.lastMessageId!);
			if (newRows.length >= 25) {
				for (const sid of known.keys()) targets.add(sid);
			} else {
				for (const row of newRows) {
					if (row.to_id !== null) {
						if (known.has(row.to_id)) targets.add(row.to_id);
					} else {
						for (const sid of known.keys()) {
							if (row.from_id === sid) continue;
							if (!row.channel || channelMatchesSubscription(row.channel, channelsBySession.get(sid))) {
								targets.add(sid);
							}
						}
					}
				}
			}
			sessionsToPoll = Array.from(targets);
		}
	} else {
		sessionsToPoll = Array.from(known.keys());
	}

	const agyBin = options.agyBin ?? null;
	for (const sessionId of sessionsToPoll) {
		if (shouldStop()) break;
		const conversationId = known.get(sessionId);
		if (!conversationId) continue;
		const st = stateBySession.get(sessionId);
		if (!tickState || !tickState.initializedSessions.has(sessionId)) {
			await store.initCursor(AGY_READER, sessionId);
			tickState?.initializedSessions.add(sessionId);
		}
		const rows = await store.poll(AGY_READER, sessionId, 10, { materialize: false });
		const toQueue: MessageRow[] = [];
		const subs = channelsBySession.get(sessionId);
		for (const row of rows) {
			if (row.from_id === sessionId) continue;
			if (shouldPushAgyMessage(row, sessionId, subs, pushBroadcasts)) {
				const isSteer = row.kind === "steer";
				if (isSteer) {
					queuePendingMessages(conversationId, [row], stateDir, sessionId, "steer");
				}
				const endpoint = resolveLiveAgyDaemonEndpoint(
					conversationId,
					st,
					activeRegistry,
					daemons,
					{
						homeDir,
						env,
						isPidAlive: aliveCheck,
						findLockHolder:
							options.findLockHolder ??
							((id) => presenceByConv.get(id) ?? findPresenceLockHolderPid(id, homeDir, env, aliveCheck)),
					},
				);
				// Use agentapi whenever we discovered a live daemon/LS endpoint, OR when no agyBin fallback exists (App sidecar / tests).
				const hasLiveDaemon = Boolean(endpoint && endpoint.source.startsWith("daemon"));
				const preferAgentApi = Boolean(
					(endpoint && (agentApi || agyBin)) || (agentApi && !agyBin),
				);
				const pushEnv: NodeJS.ProcessEnv = endpoint
					? {
							...env,
							ANTIGRAVITY_LS_ADDRESS: endpoint.address,
							...(endpoint.csrfToken ? { ANTIGRAVITY_CSRF_TOKEN: endpoint.csrfToken } : {}),
						}
					: env;
				let transport = hasLiveDaemon
					? "agentapi-daemon"
					: preferAgentApi
						? "agentapi-sidecar"
						: "agy-cli-sidecar";
				let res = preferAgentApi
					? agentApi
						? deliverViaAgentApiWithResult(agentApi, conversationId, row, pushEnv)
						: deliverViaAgentApiWithResult(agyBin!, conversationId, row, pushEnv, ["agentapi"])
					: agyBin
						? await deliverViaAgyCliWithResult(agyBin, conversationId, row, env, st?.cwd)
						: { ok: false, error: "no push transport available" };

				// Never spawn a competing headless `agy --resume` while the target conversation's
				// live interactive daemon PID is still alive — spool for PreInvocation/Stop instead.
				const daemonStillAlive = Boolean(endpoint?.pid && aliveCheck(endpoint.pid));
				if (!res.ok && preferAgentApi && agyBin && !daemonStillAlive) {
					transport = "agy-cli-sidecar";
					res = await deliverViaAgyCliWithResult(agyBin, conversationId, row, env, st?.cwd);
				}

				if (res.ok) {
					// Self-heal stale session-*.json agyPid when delivered via live daemon discovery
					if (endpoint?.pid && st && st.agyPid !== endpoint.pid) {
						try {
							writeJsonAtomic(join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`), {
								...st,
								agyPid: endpoint.pid,
								updatedAt: Date.now(),
							} satisfies AgySessionState);
						} catch {
							// best effort
						}
					}
					if (isSteer) {
						removeSpoolMessage(agyStateDir(stateDir), "steer", conversationId, row.id);
					}
					logAgyDebug(
						stateDir,
						`delivered msg=#${row.id} conv=${conversationId.slice(0, 8)} transport=${transport}`,
					);
				} else {
					logAgyDebug(
						stateDir,
						`deliver-failed msg=#${row.id} conv=${conversationId.slice(0, 8)} transport=${transport} err=${res.error ?? "unknown"}`,
					);
					if (!isSteer) toQueue.push(row);
				}
			} else {
				toQueue.push(row);
			}
		}
		if (toQueue.length > 0) {
			queuePendingMessages(conversationId, toQueue, stateDir, sessionId);
		}
	}

	if (tickState && nextWatermark !== null && !shouldStop()) {
		tickState.lastMessageId =
			tickState.lastMessageId === null ? nextWatermark : Math.max(tickState.lastMessageId, nextWatermark);
	}
	return known.size;
}

/**
 * Single per-machine push sidecar for both Antigravity App (`sidecar.json`) AND
 * `agy` CLI sessions (`--idle-exit`).
 *
 * Uses ONE store connection / Postgres pool to watch every live local `agy:<conversationId>`
 * session on this host, calling `materializeDue()` once per interval and delivering live
 * directly to each running `agy` CLI daemon via `agentapi send-message` (or `agy --resume`
 * fallback when no live daemon exists).
 */
export async function runAgySidecar(
	storeConfig: StoreConfig = {},
	stateDir = STATE_DIR,
	options: { idleExitMs?: number } = {},
): Promise<number> {
	const agentApi = findAgentApiBinary();
	const agyBin = findAgyBinary();
	if (!agentApi && !agyBin) {
		throw new Error("agy-sidecar: neither agentapi nor agy binary found on PATH");
	}

	const pidFile = join(agyStateDir(stateDir), "sidecar.pid");
	if (!acquirePidFile(pidFile)) {
		return 0;
	}

	const host = localHost();
	const store = createStore(storeConfig);
	const pushBroadcasts = pushBroadcastsEnabled();
	const idleExitMs = options.idleExitMs ?? 0;
	const tickState = createAgySidecarTickState();
	const entryPath = process.argv[1] || "";
	let entryMtimeMs: number | null = null;
	if (entryPath) {
		try {
			entryMtimeMs = statSync(entryPath).mtimeMs;
		} catch {
			entryMtimeMs = null;
		}
	}

	let stopping = false;
	const stop = () => {
		stopping = true;
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);

	try {
		await store.migrate();

		let lastActiveAt = Date.now();
		let lastGcAt = 0;
		let lastRebuildCheckAt = Date.now();
		const resSyncTracker: ReservationSyncTracker = { lastSyncMs: 0 };

		while (!stopping) {
			const now = Date.now();
			if (entryMtimeMs !== null && now - lastRebuildCheckAt >= SIDECAR_REBUILD_CHECK_MS) {
				lastRebuildCheckAt = now;
				try {
					const curMtime = statSync(entryPath).mtimeMs;
					if (curMtime !== entryMtimeMs) {
						logAgyDebug(stateDir, `sidecar-rebuilt-exit path=${basename(entryPath)}`);
						break;
					}
				} catch {
					// ignore transient stat error during atomic rebuild
				}
			}
			if (now - lastGcAt >= AGY_STATE_GC_MS) {
				lastGcAt = now;
				cleanupStaleAgyState(stateDir);
			}
			if (!isQuiet()) {
				try {
					const activeCount = await runAgySidecarTick(
						store,
						agentApi,
						host,
						stateDir,
						pushBroadcasts,
						() => stopping,
						{ agyBin, tickState },
					);
					if (activeCount > 0) {
						lastActiveAt = Date.now();
						await syncCrossMachineReservations(store, stateDir, { tracker: resSyncTracker });
					} else if (idleExitMs > 0 && Date.now() - lastActiveAt >= idleExitMs) {
						logAgyDebug(stateDir, `sidecar-idle-exit after=${Math.round(idleExitMs / 1000)}s`);
						break;
					}
				} catch (error) {
					logAgyDebug(
						stateDir,
						`sidecar-tick-error err=${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			await sleep(WATCH_POLL_MS);
		}
	} finally {
		try {
			if (readPidFile(pidFile) === process.pid) rmSync(pidFile, { force: true });
		} catch {
			// ignore
		}
		await store.close();
	}
	return 0;
}
