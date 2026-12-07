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
import { formatMessage } from "./format.ts";
import { EXCERPT_CHARS, REQUEST_CHARS, STATE_DIR, excerpt } from "./protocol.ts";
import {
	createStore,
	localHost,
	sleep,
	type Identity,
	type MessageRow,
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
}

export interface AgyActiveBinding {
	conversationId: string;
	sessionId: string;
	sessionName: string;
	cwd: string;
	model: string | null;
	updatedAt: number;
}

interface AgySessionState {
	conversationId: string;
	sessionId: string;
	sessionName: string;
	cwd: string;
	model: string | null;
	lastPrompt?: string;
	label?: string | null;
	updatedAt: number;
}

interface PendingBroadcast {
	id: number;
	ts: string;
	kind: string;
	from_name: string;
	channel?: string | null;
	text: string;
}

const AGY_READER = "agy";
const WATCH_POLL_MS = clamp(Number(process.env.PEER_BUS_POLL_MS ?? 2500), 500, 30_000);
const WATCH_BEAT_MS = clamp(Number(process.env.PEER_BUS_BEAT_MS ?? 20_000), 5000, 300_000);
const WATCH_LIVENESS_MS = 15_000;
const WATCH_CLI_IDLE_MS = clamp(Number(process.env.PEER_BUS_AGY_IDLE_MS ?? 2 * 60 * 60 * 1000), 60_000, 24 * 60 * 60 * 1000);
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
 * Record the active agy conversation for a workspace so `peer-bus mcp --agent agy --hook-managed`
 * automatically sends/receives under the exact same `agy:<conversationId>` identity.
 */
export function writeActiveAgyBinding(binding: AgyActiveBinding, stateDir = STATE_DIR): void {
	const dir = agyStateDir(stateDir);
	const filePath = join(dir, "active.json");
	const existing = readJsonSafe<Record<string, AgyActiveBinding>>(filePath) ?? {};
	const normalizedCwd = resolve(binding.cwd);
	const now = Date.now();
	const next: Record<string, AgyActiveBinding> = {};
	// Prune stale entries older than 24h while preserving recent workspaces
	for (const [key, entry] of Object.entries(existing)) {
		if (entry && typeof entry.updatedAt === "number" && now - entry.updatedAt < 24 * 60 * 60 * 1000) {
			next[key] = entry;
		}
	}
	next[normalizedCwd] = { ...binding, cwd: normalizedCwd };
	writeJsonAtomic(filePath, next);
}

export function resolveActiveAgySession(
	cwd: string,
	stateDir = STATE_DIR,
	env: NodeJS.ProcessEnv = process.env,
): Identity | null {
	const envConvId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
	if (envConvId) {
		return agySessionIdentity(envConvId, cwd, env.PEER_BUS_MODEL ?? null);
	}
	const filePath = join(agyStateDir(stateDir), "active.json");
	const map = readJsonSafe<Record<string, AgyActiveBinding>>(filePath);
	if (!map) return null;
	const normalizedCwd = resolve(cwd);
	const direct = map[normalizedCwd];
	const now = Date.now();
	if (direct && now - direct.updatedAt <= ACTIVE_BINDING_TTL_MS) {
		return {
			id: direct.sessionId,
			name: direct.sessionName,
			host: localHost(),
			agent: "agy",
			cwd: direct.cwd,
			model: direct.model,
			pid: null,
		};
	}
	// Fallback: if another workspace/no-workspace agy conversation ran PreInvocation within 60s, use the freshest one.
	let freshest: AgyActiveBinding | null = null;
	for (const entry of Object.values(map)) {
		if (!entry || typeof entry.updatedAt !== "number") continue;
		if (now - entry.updatedAt > ACTIVE_FALLBACK_TTL_MS) continue;
		if (!freshest || entry.updatedAt > freshest.updatedAt) freshest = entry;
	}
	if (freshest) {
		return {
			id: freshest.sessionId,
			name: freshest.sessionName,
			host: localHost(),
			agent: "agy",
			cwd: freshest.cwd,
			model: freshest.model,
			pid: null,
		};
	}
	return null;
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

function queueBroadcasts(conversationId: string, rows: MessageRow[], stateDir = STATE_DIR): void {
	if (rows.length === 0) return;
	const filePath = pendingBroadcastsPath(conversationId, stateDir);
	const existing = readJsonSafe<PendingBroadcast[]>(filePath) ?? [];
	const seen = new Set(existing.map((r) => r.id));
	const merged = [...existing];
	for (const row of rows) {
		if (seen.has(row.id)) continue;
		merged.push({
			id: row.id,
			ts: row.ts,
			kind: row.kind,
			from_name: row.from_name,
			channel: row.channel ?? null,
			text: excerpt(row.text, EXCERPT_CHARS).text,
		});
	}
	// Keep at most the 15 most recent queued broadcasts
	writeJsonAtomic(filePath, merged.slice(-15));
}

function drainQueuedBroadcasts(conversationId: string, stateDir = STATE_DIR): PendingBroadcast[] {
	const filePath = pendingBroadcastsPath(conversationId, stateDir);
	const existing = readJsonSafe<PendingBroadcast[]>(filePath) ?? [];
	if (existing.length > 0) {
		try {
			rmSync(filePath, { force: true });
		} catch {
			// ignore
		}
	}
	return existing;
}

export function formatPushMessage(row: MessageRow): { title: string; content: string } {
	const isRequest = row.kind === "ask" || row.kind === "steer";
	const body = excerpt(row.text, isRequest ? REQUEST_CHARS : Math.max(EXCERPT_CHARS, 400));
	const chTag = row.channel ? ` [#${row.channel}]` : "";
	const title = `peer-bus: ${row.from_name} (${row.kind})`;
	const lines = [
		`[peer-bus #${row.id} ${row.kind}${chTag} from ${row.from_name}]`,
		body.text,
	];
	if (body.more) {
		lines.push(`(clipped — call peer_receive with id=${row.id} for the full text)`);
	}
	if (isRequest) {
		lines.push(`Reply via peer-bus MCP tool \`peer_send\` with \`reply_to: ${row.id}\`.`);
	}
	return { title, content: lines.join("\n") };
}

export function deliverViaAgentApi(
	agentApiBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const { title, content } = formatPushMessage(row);
	const res = spawnSync(agentApiBin, ["send-message", `--title=${title}`, conversationId, content], {
		env,
		encoding: "utf8",
		timeout: 15_000,
	});
	return res.status === 0;
}

export async function deliverViaAgyCli(
	agyBin: string,
	conversationId: string,
	row: MessageRow,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	const { content } = formatPushMessage(row);
	return await new Promise<boolean>((resolveDeliver) => {
		const child = spawn(agyBin, ["--resume", conversationId, "-p", content], {
			env,
			stdio: "ignore",
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			resolveDeliver(false);
		}, 120_000);
		timer.unref?.();
		child.once("error", () => {
			clearTimeout(timer);
			resolveDeliver(false);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolveDeliver(code === 0);
		});
	});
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

function spawnDetachedWatcher(
	conversationId: string,
	cwd: string,
	model: string | null,
	storeConfig: StoreConfig,
	stateDir = STATE_DIR,
): void {
	const pidFile = join(agyStateDir(stateDir), `watch-${safeId(conversationId)}.pid`);
	const existingPid = readPidFile(pidFile);
	if (existingPid !== null && pidAlive(existingPid)) return;
	const hasLs = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim());
	const agentApi = findAgentApiBinary();
	const agyBin = findAgyBinary();
	if ((!hasLs || !agentApi) && !agyBin) {
		logAgyDebug(
			stateDir,
			`skip-watch conv=${conversationId.slice(0, 8)} hasLs=${hasLs} agentApi=${agentApi ?? "none"} agyBin=none`,
		);
		return;
	}

	const entry = process.argv[1];
	if (!entry) return;

	const args = [entry, "agy-watch", "--conversation", conversationId, "--cwd", cwd];
	if (model && model !== "auto") args.push("--model", model);
	if (storeConfig.backend) args.push("--backend", storeConfig.backend);
	if (storeConfig.path) args.push("--path", storeConfig.path);
	if (storeConfig.envFile) args.push("--env-file", storeConfig.envFile);

	try {
		const child = spawn(process.execPath, args, {
			detached: true,
			stdio: "ignore",
			env: { ...process.env },
		});
		child.unref();
		logAgyDebug(
			stateDir,
			`spawned-watch conv=${conversationId.slice(0, 8)} pid=${child.pid ?? "?"} transport=${hasLs && agentApi ? "agentapi" : "agy-cli"}`,
		);
	} catch (error) {
		logAgyDebug(
			stateDir,
			`spawn-error conv=${conversationId.slice(0, 8)} err=${error instanceof Error ? error.message : String(error)}`,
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
	options: { stateDir?: string; spawnWatcher?: boolean } = {},
): Promise<Record<string, unknown>> {
	if (isDisabled()) return {};
	const conversationId = payload.conversationId?.trim();
	if (!conversationId) return {};

	const stateDir = options.stateDir ?? STATE_DIR;
	const rawCwd = payload.cwd?.trim() || payload.workspacePaths?.[0]?.trim() || "";
	const cwd = rawCwd || homedir();
	const model = payload.modelName?.trim() || null;
	const event = payload.hookEventName?.trim() || "";
	const me = agySessionIdentity(conversationId, rawCwd || "agy", model);
	me.cwd = cwd;

	const sessionStatePath = join(agyStateDir(stateDir), `session-${safeId(conversationId)}.json`);
	const prevState = readJsonSafe<AgySessionState>(sessionStatePath);

	let label: string | null = prevState?.label ?? null;
	if (!label && payload.lastUserInput && payload.lastUserInput !== prevState?.lastPrompt) {
		label = deriveLabelFromPrompt(payload.lastUserInput);
	}

	writeActiveAgyBinding(
		{
			conversationId,
			sessionId: me.id,
			sessionName: me.name,
			cwd,
			model: me.model ?? null,
			updatedAt: Date.now(),
		},
		stateDir,
	);
	writeJsonAtomic(sessionStatePath, {
		conversationId,
		sessionId: me.id,
		sessionName: me.name,
		cwd,
		model: me.model ?? null,
		lastPrompt: payload.lastUserInput ?? prevState?.lastPrompt,
		label,
		updatedAt: Date.now(),
	} satisfies AgySessionState);

	const store = createStore(storeConfig);
	try {
		await store.migrate();

		if (event === "Stop") {
			await store.heartbeat(me, label !== null ? { status: "idle", label } : { status: "idle" });
			return {};
		}

		if (event === "SessionStart") {
			await store.heartbeat(me, label !== null ? { status: "idle", label } : { status: "idle" });
			await store.initCursor(AGY_READER, me.id);
			if (options.spawnWatcher !== false && !isQuiet() && !isSidecarRunning(stateDir)) {
				spawnDetachedWatcher(conversationId, cwd, model, storeConfig, stateDir);
			}
			return {
				injectSteps: [
					{
						systemMessage: {
							systemMessage: `[peer-bus] Live as ${me.name} (${me.id}). Incoming peer messages are delivered automatically; use peer-bus MCP tools (peer_sessions, peer_send with #channel/labels/reply_to/deliver_in_seconds/attachments, peer_ask, peer_receive with channel/thread_id/labels/search/attachment_index, peer_label for task/channel subscriptions, peer_tasks, peer_schedule, peer_react for non-waking acks) to coordinate with other coding agents.`,
						},
					},
				],
			};
		}

		// PreInvocation (or fallback event)
		await store.heartbeat(me, label !== null ? { status: "working", label } : { status: "working" });
		if (options.spawnWatcher !== false && !isQuiet() && !isSidecarRunning(stateDir)) {
			spawnDetachedWatcher(conversationId, cwd, model, storeConfig, stateDir);
		}

		const injectLines: string[] = [];

		// 1. Drain any broadcasts queued by agy-watch / agy-sidecar so they surface on this turn
		const queued = drainQueuedBroadcasts(conversationId, stateDir);
		for (const item of queued) {
			const chTag = item.channel ? ` [#${item.channel}]` : "";
			injectLines.push(`#${item.id} ${item.kind}${chTag} from ${item.from_name} (broadcast): ${item.text}`);
		}

		// 2. If no background watcher/sidecar is active, poll unread messages directly here
		const watchPid = readPidFile(join(agyStateDir(stateDir), `watch-${safeId(conversationId)}.pid`));
		const watcherActive = (watchPid !== null && pidAlive(watchPid)) || isSidecarRunning(stateDir);
		if (!watcherActive) {
			await store.initCursor(AGY_READER, me.id);
			const unread = await store.poll(AGY_READER, me.id, 10);
			for (const row of unread) {
				injectLines.push(formatMessage(row, me.id));
			}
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
	const existingPid = readPidFile(pidFile);
	if (existingPid !== null && existingPid !== process.pid && pidAlive(existingPid)) {
		return 0;
	}
	mkdirSync(agyStateDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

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
		let consecutiveLsFailures = 0;

		while (!stopping) {
			const now = Date.now();

			// If Antigravity App's global sidecar starts up, hand off cleanly to avoid duplicate polling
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
				} catch {
					// transient store errors should not kill watcher
				}
			}

			// Poll unread messages and push direct messages immediately
			if (!isQuiet()) {
				try {
					const rows = await store.poll(AGY_READER, me.id, 10);
					const queuedBroadcasts: MessageRow[] = [];
					for (const row of rows) {
						if (row.from_id === me.id) continue;
						const isDirect = row.to_id === me.id;
						if (isDirect || pushBroadcasts) {
							if (useAgentApi && agentApi) {
								deliverViaAgentApi(agentApi, conversationId, row);
							} else if (agyBin) {
								await deliverViaAgyCli(agyBin, conversationId, row);
							}
						} else {
							queuedBroadcasts.push(row);
						}
					}
					if (queuedBroadcasts.length > 0) {
						queueBroadcasts(conversationId, queuedBroadcasts, stateDir);
					}
				} catch {
					// retry next poll cycle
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
	agentApi: string,
	host: string,
	stateDir: string,
	pushBroadcasts: boolean,
	shouldStop: () => boolean = () => false,
): Promise<void> {
	const sessions = await store.listSessions(100);
	const localAgy = sessions.filter((s) => s.agent === "agy" && s.host === host && s.id.startsWith("agy:"));
	const known = new Map<string, string>();
	for (const s of localAgy) {
		known.set(s.id, s.id.slice("agy:".length));
	}
	try {
		const files = readdirSync(agyStateDir(stateDir));
		for (const file of files) {
			if (!file.startsWith("session-") || !file.endsWith(".json")) continue;
			const st = readJsonSafe<AgySessionState>(join(agyStateDir(stateDir), file));
			if (st && Date.now() - st.updatedAt < 6 * 60 * 60 * 1000) {
				known.set(st.sessionId, st.conversationId);
			}
		}
	} catch {
		// ignore missing dir
	}

	if (known.size === 0) return;
	// Materialize due scheduled messages ONCE per sidecar tick, not once per session.
	await store.materializeDue();

	for (const [sessionId, conversationId] of known.entries()) {
		if (shouldStop()) break;
		await store.initCursor(AGY_READER, sessionId);
		const rows = await store.poll(AGY_READER, sessionId, 10, { materialize: false });
		const queuedBroadcasts: MessageRow[] = [];
		for (const row of rows) {
			if (row.from_id === sessionId) continue;
			const isDirect = row.to_id === sessionId;
			if (isDirect || pushBroadcasts) {
				deliverViaAgentApi(agentApi, conversationId, row);
			} else {
				queuedBroadcasts.push(row);
			}
		}
		if (queuedBroadcasts.length > 0) {
			queueBroadcasts(conversationId, queuedBroadcasts, stateDir);
		}
	}
}

/**
 * Antigravity App global sidecar (`~/.gemini/config/sidecars/peer-bus/sidecar.json`).
 *
 * Uses a single store connection to watch every live local `agy:<conversationId>`
 * session on this host and push direct messages immediately via `agentapi send-message`.
 */
export async function runAgySidecar(
	storeConfig: StoreConfig = {},
	stateDir = STATE_DIR,
): Promise<number> {
	const agentApi = findAgentApiBinary();
	if (!agentApi) throw new Error("agy-sidecar: agentapi binary not found on PATH");

	const pidFile = join(agyStateDir(stateDir), "sidecar.pid");
	mkdirSync(agyStateDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

	const host = localHost();
	const store = createStore(storeConfig);
	const pushBroadcasts = pushBroadcastsEnabled();

	let stopping = false;
	const stop = () => {
		stopping = true;
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);

	try {
		await store.migrate();

		while (!stopping) {
			if (!isQuiet()) {
				try {
					await runAgySidecarTick(store, agentApi, host, stateDir, pushBroadcasts, () => stopping);
				} catch {
					// transient store error; retry next poll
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
