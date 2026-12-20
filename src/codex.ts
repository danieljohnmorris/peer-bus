/**
 * Native OpenAI Codex CLI (`codex_hooks` + `codex queue`) integration for peer-bus.
 *
 * Strictly adheres to Codex CLI's Rust serde `#[serde(deny_unknown_fields)]` hook wire contract:
 *   - Identity is keyed ONLY on `stdin.session_id` + `stdin.cwd` (never daemon-leaked env vars).
 *   - `PreToolUse` with `review_only: true` is a strict no-op (never consumes spools or advances cursors).
 *   - `PreToolUse` / `PostToolUse` emit ONLY `hookSpecificOutput` (never `continue`/`stopReason`/`permissionDecision: "ask"`).
 *   - `Stop` emits ONLY `{ decision: "block", reason }` or `{}` (NO `hookSpecificOutput` field!).
 *   - `Interrupt` records a 60s `interrupted_hold_until` cooldown so the bus never auto-wakes right after Ctrl-C.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readUnixProcessTable, type ProcessEntry } from "./claude.ts";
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
	sleep,
	type BusStore,
	type Identity,
	type MessageRow,
	type StoreConfig,
} from "./store/index.ts";

export const CODEX_READER = "codex";
export const DEFAULT_INTERRUPT_HOLD_MS = 60_000;
const CODEX_ANCESTOR_RE = /(?:^|\/)codex(?:\.exe)?$/i;
const CODEX_WATCH_POLL_MS = Math.min(30_000, Math.max(200, Number(process.env.PEER_BUS_POLL_MS ?? 2500) || 2500));
const CODEX_WATCH_BEAT_MS = Math.min(300_000, Math.max(2000, Number(process.env.PEER_BUS_BEAT_MS ?? 20_000) || 20_000));
const CODEX_WATCH_IDLE_MS = Math.min(
	24 * 60 * 60 * 1000,
	Math.max(60_000, Number(process.env.PEER_BUS_CODEX_IDLE_MS ?? 2 * 60 * 60 * 1000) || 2 * 60 * 60 * 1000),
);

export interface CodexHookInput {
	session_id?: string;
	transcript_path?: string;
	cwd?: string;
	hook_event_name?: string;
	model?: string;
	permission_mode?: string;
	source?: string;
	prompt?: string;
	tool_name?: string;
	tool_input?: unknown;
	tool_use_id?: string;
	review_only?: boolean;
	stop_hook_active?: boolean;
}

export interface CodexSessionState {
	sessionId: string;
	busId: string;
	name: string;
	cwd: string;
	model: string | null;
	label: string | null;
	interruptedHoldUntil: number;
	updatedAt: number;
}

export function codexStateDir(stateDir = STATE_DIR): string {
	return join(stateDir, "codex");
}

function codexSessionStatePath(sessionId: string, stateDir = STATE_DIR): string {
	return join(codexStateDir(stateDir), "sessions", `${safeSpoolId(sessionId)}.json`);
}

function codexWatcherPidPath(sessionId: string, stateDir = STATE_DIR): string {
	return join(codexStateDir(stateDir), "watchers", `${safeSpoolId(sessionId)}.pid`);
}

function readPidFile(filePath: string): number | null {
	try {
		if (!existsSync(filePath)) return null;
		const pid = Number(readFileSync(filePath, "utf8").trim());
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

export function findCodexAncestorPid(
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
		if (cur !== startPid && CODEX_ANCESTOR_RE.test(entry.comm)) {
			return entry.pid;
		}
		if (entry.ppid === cur || entry.ppid <= 1) break;
		cur = entry.ppid;
	}
	return null;
}

function spawnCodexWatcher(
	sessionId: string,
	cwd: string,
	parentPid: number | null,
	storeConfig: StoreConfig,
	stateDir = STATE_DIR,
): void {
	const pidFile = codexWatcherPidPath(sessionId, stateDir);
	const existing = readPidFile(pidFile);
	if (existing && pidAlive(existing)) return;
	const entry = process.argv[1];
	if (!entry) return;

	const args = [entry, "codex-watch", "--session", sessionId, "--cwd", cwd];
	if (parentPid && Number.isInteger(parentPid) && parentPid > 0) {
		args.push("--parent-pid", String(parentPid));
	}
	if (storeConfig.backend) args.push("--backend", storeConfig.backend);
	if (storeConfig.path) args.push("--path", storeConfig.path);
	if (storeConfig.url) args.push("--url", storeConfig.url);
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

function readJsonSafe<T>(file: string): T | null {
	try {
		if (!existsSync(file)) return null;
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

function writeJsonAtomic(file: string, data: unknown): void {
	const dir = join(file, "..");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, file);
}

export function codexSessionIdentity(
	sessionId: string,
	cwd: string,
	model?: string | null,
	host = localHost(),
): Identity {
	const short = sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "codex";
	const dir = basename(cwd || "") || "codex";
	return {
		id: `codex:${sessionId}`,
		name: `${dir}@${host}#${short}`,
		host,
		agent: "codex",
		cwd: cwd || process.cwd(),
		model: model ?? null,
		pid: null,
	};
}

function toCodexSpoolMessage(row: MessageRow, busId: string): SpoolMessage {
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
		direct: row.to_id === busId,
		reply_to: row.reply_to ?? null,
		...(suppressed ? { suppress_wake: true } : {}),
		...(prov?.trust ? { trust: prov.trust } : {}),
		...(prov?.sig_verified ? { sig: "verified" } : {}),
		...(sec?.injection_flagged ? { injection_warning: true } : {}),
		text: clipped.more ? `${clipped.text} …` : clipped.text,
	};
}

function formatCodexMessages(items: readonly SpoolMessage[]): string {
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

function dedupeSpool(items: readonly SpoolMessage[]): SpoolMessage[] {
	const byId = new Map<number, SpoolMessage>();
	for (const item of items) byId.set(item.id, item);
	return [...byId.values()].sort((a, b) => a.id - b.id);
}

export interface HandleCodexHookOptions {
	store?: BusStore;
	storeConfig?: StoreConfig;
	stateDir?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
	interruptHoldMs?: number;
	startPid?: number;
	processTable?: Map<number, ProcessEntry>;
	spawnWatcher?: (sessionId: string, cwd: string, parentPid: number | null) => void;
}

/**
 * Handle a single Codex CLI lifecycle hook event with strict `deny_unknown_fields` output compliance.
 */
export async function handleCodexHookEvent(
	input: CodexHookInput,
	options: HandleCodexHookOptions = {},
): Promise<Record<string, unknown>> {
	const env = options.env ?? process.env;
	const stateDir = options.stateDir ?? env.PEER_BUS_STATE_DIR?.trim() ?? STATE_DIR;
	const nowMs = options.nowMs ?? Date.now();
	const eventName = input.hook_event_name?.trim() ?? "";
	const sessionId = input.session_id?.trim() ?? "";
	if (!sessionId || !eventName) return {};

	const cwd = input.cwd?.trim() || process.cwd();
	const identity = codexSessionIdentity(sessionId, cwd, input.model ?? null);
	const baseDir = codexStateDir(stateDir);
	const stateFile = codexSessionStatePath(sessionId, stateDir);
	const prevState = readJsonSafe<CodexSessionState>(stateFile);
	const quiet = env.PEER_BUS_QUIET === "1" || env.OMP_PEER_BUS_QUIET === "1";

	// Fast zero-DB PreToolUse / PostToolUse paths
	if (eventName === "PreToolUse") {
		// CRITICAL: never consume spools or mutate state during Codex speculative review_only evaluation
		if (input.review_only === true) return {};

		const contexts: string[] = [];
		if (hasSpoolMessages(baseDir, "steer", sessionId)) {
			const steers = drainSpoolMessages(baseDir, "steer", sessionId);
			if (steers.length > 0) {
				contexts.push(
					`[peer-bus] URGENT STEER from peer:\n${formatCodexMessages(steers)}\nAddress this steer before proceeding or reply via peer_send.`,
				);
			}
		}

		// Advisory <2ms file reservation collision guard (including Codex apply_patch!)
		const editedPaths = extractEditedPathsFromToolInput(input.tool_name, input.tool_input);
		if (editedPaths.length > 0) {
			const hitMap = new Map<number, { task_id: number; holder_name: string; paths: Set<string> }>();
			for (const p of editedPaths) {
				const hit = checkLocalReservationCollision(p, cwd, identity.id, stateDir, nowMs);
				if (hit) {
					const existing = hitMap.get(hit.task_id) ?? {
						task_id: hit.task_id,
						holder_name: hit.holder_name,
						paths: new Set<string>(),
					};
					existing.paths.add(p);
					hitMap.set(hit.task_id, existing);
				}
			}
			const collisions = [...hitMap.values()];
			if (collisions.length > 0) {
				const summary = collisions
					.map((c) => `task #${c.task_id} (${c.holder_name}, paths: ${[...c.paths].join(", ")})`)
					.join("; ");
				const enforce = (env.PEER_BUS_RESERVATION_MODE ?? "").trim().toLowerCase() === "enforce";
				if (enforce) {
					return {
						hookSpecificOutput: {
							hookEventName: "PreToolUse",
							permissionDecision: "deny",
							permissionDecisionReason: `[peer-bus] File reservation conflict (enforced): ${summary}. Coordinate via peer_send before editing.`,
						},
					};
				}
				contexts.push(
					`[peer-bus] WARNING: Another peer holds an active reservation overlapping this edit: ${summary}. Coordinate via peer_send or reserve your own scope with peer_tasks({ action: "reserve", paths: [...] }).`,
				);
			}
		}

		if (contexts.length === 0) return {};
		return {
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				additionalContext: contexts.join("\n\n"),
			},
		};
	}

	if (eventName === "PostToolUse") {
		if (!hasSpoolMessages(baseDir, "steer", sessionId)) return {};
		const steers = drainSpoolMessages(baseDir, "steer", sessionId);
		if (steers.length === 0) return {};
		return {
			hookSpecificOutput: {
				hookEventName: "PostToolUse",
				additionalContext: `[peer-bus] URGENT STEER from peer:\n${formatCodexMessages(steers)}`,
			},
		};
	}

	// Store-backed lifecycle events
	const ownsStore = !options.store;
	const store = options.store ?? createStore(options.storeConfig ?? {});
	const envMeta = detectEnvironmentMeta(cwd);

	const saveState = (overrides: Partial<CodexSessionState> = {}) => {
		writeJsonAtomic(stateFile, {
			sessionId,
			busId: identity.id,
			name: identity.name,
			cwd,
			model: input.model ?? prevState?.model ?? null,
			label: prevState?.label ?? null,
			interruptedHoldUntil: prevState?.interruptedHoldUntil ?? 0,
			updatedAt: nowMs,
			...overrides,
		} satisfies CodexSessionState);
	};

	try {
		if (store.kind !== "postgres" || eventName === "SessionStart") {
			await store.migrate();
		}

		if (eventName === "SessionStart") {
			const codexPid = findCodexAncestorPid(options.startPid ?? process.pid, options.processTable);
			const sessionIdent = codexPid ? { ...identity, pid: codexPid } : identity;
			await store.heartbeat(sessionIdent, { status: "idle", label: prevState?.label ?? null, meta: envMeta });
			await store.initCursor(CODEX_READER, identity.id);
			saveState({ interruptedHoldUntil: 0 });
			if (options.spawnWatcher) {
				options.spawnWatcher(sessionId, cwd, codexPid);
			} else if (ownsStore) {
				spawnCodexWatcher(sessionId, cwd, codexPid, options.storeConfig ?? {}, stateDir);
			}
			return {
				hookSpecificOutput: {
					hookEventName: "SessionStart",
					additionalContext: `[peer-bus] Live as ${identity.name} (id: ${identity.id}). Incoming peer steers and messages are surfaced automatically; use peer_sessions/peer_send/peer_receive/peer_tasks/peer_react to coordinate.`,
				},
			};
		}

		if (eventName === "SessionEnd") {
			await store.setStatus(identity.id, "offline");
			const wPid = readPidFile(codexWatcherPidPath(sessionId, stateDir));
			if (wPid && wPid !== process.pid && pidAlive(wPid)) {
				try {
					process.kill(wPid, "SIGTERM");
				} catch {
					// best effort
				}
			}
			try {
				rmSync(stateFile, { force: true });
			} catch {
				// best effort
			}
			return {};
		}

		if (eventName === "Interrupt") {
			const holdUntil = nowMs + (options.interruptHoldMs ?? DEFAULT_INTERRUPT_HOLD_MS);
			const holdIso = new Date(holdUntil).toISOString();
			await store.heartbeat(identity, {
				status: "idle",
				label: prevState?.label ?? null,
				meta: { ...envMeta, interrupted_hold_until: holdIso },
			});
			saveState({ interruptedHoldUntil: holdUntil });
			return {};
		}

		if (eventName === "UserPromptSubmit") {
			const derivedLabel = prevState?.label ?? (input.prompt?.trim().replace(/\s+/g, " ").slice(0, 72) || null);
			await store.heartbeat(identity, {
				status: "working",
				label: derivedLabel,
				meta: { ...envMeta, interrupted_hold_until: null },
			});
			saveState({ label: derivedLabel, interruptedHoldUntil: 0 });
			if (quiet) return {};

			const drained: SpoolMessage[] = [
				...drainSpoolMessages(baseDir, "steer", sessionId),
				...drainSpoolMessages(baseDir, "pending", sessionId),
			];
			await store.initCursor(CODEX_READER, identity.id);
			const polled = await store.poll(CODEX_READER, identity.id, 25);
			for (const row of polled) {
				if (row.from_id !== identity.id) drained.push(toCodexSpoolMessage(row, identity.id));
			}
			const deduped = dedupeSpool(drained);
			if (deduped.length === 0) return {};
			return {
				hookSpecificOutput: {
					hookEventName: "UserPromptSubmit",
					additionalContext: `[peer-bus] Incoming peer message(s) for ${identity.name}:\n\n${formatCodexMessages(deduped)}\n\nReply via peer_send({ to: "<sender>", reply_to: <id>, text: "..." }) if an answer is needed.`,
				},
			};
		}

		if (eventName === "Stop") {
			// Anti-loop & post-Ctrl-C hold: NEVER emit hookSpecificOutput on Stop!
			const heldAfterInterrupt = (prevState?.interruptedHoldUntil ?? 0) > nowMs;
			if (quiet || input.stop_hook_active === true || heldAfterInterrupt) {
				await store.heartbeat(identity, { status: "idle", label: prevState?.label ?? null, meta: envMeta });
				saveState();
				return {};
			}

			const urgent: SpoolMessage[] = [
				...drainSpoolMessages(baseDir, "steer", sessionId),
				...drainSpoolMessages(
					baseDir,
					"pending",
					sessionId,
					(m) => !m.suppress_wake && (m.kind === "ask" || m.kind === "steer"),
				),
			];
			await store.initCursor(CODEX_READER, identity.id);
			const polled = await store.poll(CODEX_READER, identity.id, 25);
			const passive: SpoolMessage[] = [];
			for (const row of polled) {
				if (row.from_id === identity.id) continue;
				const sp = toCodexSpoolMessage(row, identity.id);
				if (!sp.suppress_wake && (row.kind === "ask" || row.kind === "steer")) urgent.push(sp);
				else passive.push(sp);
			}
			if (passive.length > 0) enqueueSpoolMessages(baseDir, "pending", sessionId, passive);

			const deduped = dedupeSpool(urgent);
			if (deduped.length > 0) {
				await store.heartbeat(identity, { status: "working", label: prevState?.label ?? null, meta: envMeta });
				saveState();
				return {
					decision: "block",
					reason: `[peer-bus] Incoming peer request(s) for ${identity.name}:\n\n${formatCodexMessages(deduped)}\n\nHandle and reply via peer_send({ to: "<sender>", reply_to: <id>, text: "..." }) before stopping.`,
				};
			}

			await store.heartbeat(identity, { status: "idle", label: prevState?.label ?? null, meta: envMeta });
			saveState();
			return {};
		}

		return {};
	} finally {
		if (ownsStore) {
			await store.close().catch(() => {});
		}
	}
}

export interface CodexQueueDeliverOptions {
	codexBin?: string;
	stateDir?: string;
	nowMs?: number;
	timeoutMs?: number;
	exec?: (bin: string, args: string[], timeoutMs: number) => string;
}

/**
 * Capability-probed native Codex idle wake via `codex queue --thread <id> --message <pointer>`.
 * Respects `Interrupt` cooldown (`interruptedHoldUntil`) and sends only a bounded pointer/envelope.
 */
export function deliverViaCodexQueue(
	sessionId: string,
	row: Pick<MessageRow, "id" | "kind" | "from_name" | "text" | "to_id" | "channel" | "reply_to" | "meta">,
	options: CodexQueueDeliverOptions = {},
): { delivered: boolean; reason: string; message?: string } {
	const sid = sessionId.trim();
	if (!sid) return { delivered: false, reason: "empty_session_id" };
	const stateDir = options.stateDir ?? STATE_DIR;
	const nowMs = options.nowMs ?? Date.now();
	const state = readJsonSafe<CodexSessionState>(codexSessionStatePath(sid, stateDir));
	if (state && state.interruptedHoldUntil > nowMs) {
		return { delivered: false, reason: "interrupted_hold_active" };
	}

	const codexBin = options.codexBin ?? "codex";
	const timeoutMs = options.timeoutMs ?? 3000;
	const exec =
		options.exec ??
		((bin: string, args: string[], t: number) =>
			execFileSync(bin, args, { encoding: "utf8", timeout: t, stdio: ["ignore", "pipe", "pipe"] }));

	// Capability probe: verify this Codex version exposes `codex queue`
	try {
		exec(codexBin, ["queue", "--help"], timeoutMs);
	} catch {
		return { delivered: false, reason: "codex_queue_unsupported" };
	}

	const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
	const clipped = excerpt(row.text, REQUEST_CHARS);
	const scope = row.to_id ? "direct" : row.channel ? `#${row.channel}` : "broadcast";
	const msg = wrapUntrustedPeerEnvelope({
		id: row.id,
		from: row.from_name,
		kind: row.kind,
		scope,
		replyTo: row.reply_to,
		trust: prov?.trust ?? "untrusted",
		sig: prov?.sig_verified ? "verified" : null,
		text: clipped.more ? `${clipped.text} … (call peer_receive id=${row.id})` : clipped.text,
	});
	try {
		exec(codexBin, ["queue", "--thread", sid, "--message", msg], timeoutMs);
		return { delivered: true, reason: "delivered", message: msg };
	} catch (error) {
		return {
			delivered: false,
			reason: `codex_queue_failed:${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** CLI runner for `peer-bus hook codex`. Always fails open (`exit 0`, `{}`). */
export async function runCodexHook(storeConfig: StoreConfig = {}): Promise<number> {
	try {
		const raw = (await readStdinText()).trim();
		const input = raw ? (JSON.parse(raw) as CodexHookInput) : {};
		const out = await handleCodexHookEvent(input, { storeConfig });
		process.stdout.write(`${JSON.stringify(out)}\n`);
	} catch {
		process.stdout.write("{}\n");
	}
	return 0;
}

/**
 * Single poll tick for `codex-watch`, separated for deterministic unit tests.
 * Routes incoming `steer` messages into the `steer` spool so Codex `PreToolUse` /
 * `PostToolUse` inject them mid-turn as they happen, and spools `ask`/`note` for
 * `Stop` / `UserPromptSubmit`.
 */
export async function codexWatchTick(
	store: BusStore,
	identity: Identity,
	sessionId: string,
	stateDir = STATE_DIR,
	options: { tryQueue?: boolean; codexBin?: string } = {},
): Promise<{ steers: number; pending: number; queued: number }> {
	const baseDir = codexStateDir(stateDir);
	await store.materializeDue();
	const rows = await store.poll(CODEX_READER, identity.id, 25, { materialize: false });
	if (rows.length === 0) return { steers: 0, pending: 0, queued: 0 };

	const steers: SpoolMessage[] = [];
	const pending: SpoolMessage[] = [];
	let queued = 0;
	for (const row of rows) {
		if (row.from_id === identity.id) continue;
		const sp = toCodexSpoolMessage(row, identity.id);
		if (row.kind === "steer" && !sp.suppress_wake) {
			steers.push(sp);
		} else {
			pending.push(sp);
		}
		if (options.tryQueue && !sp.suppress_wake && (row.kind === "steer" || row.kind === "ask")) {
			const q = deliverViaCodexQueue(sessionId, row, { codexBin: options.codexBin, stateDir });
			if (q.delivered) queued++;
		}
	}
	if (steers.length > 0) enqueueSpoolMessages(baseDir, "steer", sessionId, steers);
	if (pending.length > 0) enqueueSpoolMessages(baseDir, "pending", sessionId, pending);
	return { steers: steers.length, pending: pending.length, queued };
}

export interface RunCodexWatchOptions {
	sessionId: string;
	cwd: string;
	parentPid?: number | null;
	storeConfig?: StoreConfig;
	stateDir?: string;
}

export async function runCodexWatch(options: RunCodexWatchOptions): Promise<number> {
	const sessionId = options.sessionId.trim();
	if (!sessionId) return 0;
	const stateDir = options.stateDir ?? STATE_DIR;
	const pidFile = codexWatcherPidPath(sessionId, stateDir);
	mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });

	const existingPid = readPidFile(pidFile);
	if (existingPid && existingPid !== process.pid && pidAlive(existingPid)) {
		return 0;
	}
	writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

	const parentPid =
		options.parentPid && Number.isInteger(options.parentPid) && options.parentPid > 0 ? options.parentPid : null;
	const identity = {
		...codexSessionIdentity(sessionId, options.cwd, null, localHost()),
		pid: parentPid ?? process.pid,
	};
	const store = createStore(options.storeConfig ?? {});

	// Probe once whether installed Codex CLI supports `codex queue`
	let supportsQueue = false;
	try {
		execFileSync("codex", ["queue", "--help"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] });
		supportsQueue = true;
	} catch {
		supportsQueue = false;
	}

	let stopping = false;
	const onSignal = () => {
		stopping = true;
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	try {
		await store.migrate();
		await store.initCursor(CODEX_READER, identity.id);
		let lastBeat = Date.now();
		let lastActivity = Date.now();
		const resSyncTracker: ReservationSyncTracker = { lastSyncMs: 0 };

		while (!stopping) {
			if (parentPid && !pidAlive(parentPid)) break;
			if (!parentPid && Date.now() - lastActivity > CODEX_WATCH_IDLE_MS) break;

			try {
				const res = await codexWatchTick(store, identity, sessionId, stateDir, { tryQueue: supportsQueue });
				if (res.steers > 0 || res.pending > 0) lastActivity = Date.now();
				await syncCrossMachineReservations(store, stateDir, { tracker: resSyncTracker });
			} catch {
				// transient error; retry next tick
			}

			const now = Date.now();
			if (now - lastBeat >= CODEX_WATCH_BEAT_MS) {
				lastBeat = now;
				const saved = readJsonSafe<CodexSessionState>(codexSessionStatePath(sessionId, stateDir));
				if (saved && saved.updatedAt > lastActivity) lastActivity = saved.updatedAt;
				try {
					await store.heartbeat(identity, { label: saved?.label ?? null });
				} catch {
					// transient
				}
			}

			await sleep(CODEX_WATCH_POLL_MS);
		}
	} finally {
		try {
			await store.setStatus(identity.id, "offline");
		} catch {
			// best effort
		}
		await store.close().catch(() => {});
		try {
			if (readPidFile(pidFile) === process.pid) rmSync(pidFile, { force: true });
		} catch {
			// ignore
		}
	}
	return 0;
}
