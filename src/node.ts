/**
 * `peer-bus node` — zero-port, pull-based compute & agent worker daemon.
 *
 * Advertises live host telemetry (`sessions.meta.node`), claims eligible offload tasks
 * using headroom-weighted jitter, reconstructs isolated git worktrees, enforces PGID /
 * `systemd-run --user --scope` containment + `LeaseKeeper` `onClaimLost` kills, redacts
 * secrets from output, and wakes requesting peers on completion.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch as osArch, cpus as osCpus, freemem, homedir, loadavg, platform as osPlatform, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { CEILING_MAX_ATTACH_BYTES } from "./attachments.ts";
import { LeaseKeeper, type LeaseLossReason } from "./lease-keeper.ts";
import {
	evaluateOffloadPolicy,
	isProtectedBranchName,
	normalizeRepoSlug,
	redactSecrets,
	scrubChildEnv,
	type NodeExecutionPolicy,
} from "./node-policy.ts";
import {
	MAX_INLINE_TAIL_BYTES,
	MAX_LOG_ATTACHMENT_BYTES,
	NonceReplayCache,
	extractOffloadSpec,
	loadTrustedKeys,
	resolveNodeSecret,
	verifyOffloadAuthorization,
	type NodeAuthMode,
	type NodeTelemetryV1,
	type OffloadAgentHarness,
	type OffloadMode,
	type OffloadResultV1,
	type OffloadSpecV1,
} from "./node-spec.ts";
import {
	SAFE_GIT_ARGS,
	cleanupWorkerWorkspace,
	prepareWorkerWorkspace,
	slotCacheEnv,
	sweepOrphanedWorktrees,
	type DownloadedWorkspaceArtifacts,
} from "./node-sync.ts";
import { STATE_DIR } from "./protocol.ts";
import { validateHandoffV1, type HandoffV1Packet } from "./swarm.ts";
import {
	BusError,
	localHost,
	sleep,
	type AttachmentMeta,
	type BusStore,
	type Identity,
	type TaskRow,
} from "./store/index.ts";

export interface NodeHostMetrics {
	cpuCount: number;
	load1m: number;
	memFreeMb: number;
	memTotalMb: number;
	platform: NodeJS.Platform;
	arch: string;
}

export interface NodeDaemonConfig {
	host?: string;
	nodeId?: string;
	name?: string;
	channel?: string;
	slotsMax: number;
	maxLoadRatio: number;
	minFreeMemMb: number;
	pollMs?: number;
	beatMs?: number;
	leaseSeconds?: number;
	capabilities: string[];
	autoCaps?: boolean;
	distro?: string | null;
	gpu?: string | null;
	policy: NodeExecutionPolicy;
	nodeSecret?: string | null;
	trustedKeys?: Record<string, string>;
	allowLocalUnsigned?: boolean;
	allowGitPush?: boolean;
	systemdScope?: boolean;
	systemdCpuQuota?: string;
	systemdMemoryMax?: string;
	stateDir?: string;
	homeDir?: string;
	localRepoSeeds?: Record<string, string>;
	agentBinaries?: Partial<Record<OffloadAgentHarness, string>>;
	/** Override host metrics (used in tests to simulate saturated vs idle nodes). */
	metricsProvider?: () => NodeHostMetrics;
	/** Scale factor for claim jitter (default 1; set 0 in deterministic tests or custom). */
	jitterScale?: number;
	rng?: () => number;
	log?: (line: string) => void;
}

export interface ActiveNodeJob {
	taskId: number;
	epoch: number;
	slot: number;
	spec: OffloadSpecV1;
	kill: (reason: string) => void;
	done: Promise<void>;
}

export interface NodeRuntimeState {
	config: NodeDaemonConfig;
	identity: Identity;
	capabilities: string[];
	distro: string | null;
	gpu: string | null;
	authMode: NodeAuthMode;
	draining: boolean;
	dirtyTelemetry: boolean;
	lastBeatAt: number;
	activeJobs: Map<number, ActiveNodeJob>;
	busySlots: Set<number>;
	replayCache: NonceReplayCache;
	leaseKeeper: LeaseKeeper;
	controlCursorInit: boolean;
	nodeCacheDir: string;
	nodeWorkDir: string;
	inFlightClaims: Set<number>;
	log: (line: string) => void;
}

const NODE_CONTROL_READER = "node";

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

function whichBinary(name: string): string | null {
	const cmd = process.platform === "win32" ? "where" : "which";
	const res = spawnSync(cmd, [name], { encoding: "utf8", timeout: 2000 });
	if (res.status !== 0 || !res.stdout) return null;
	const first = res.stdout.split(/\r?\n/)[0]?.trim();
	return first || null;
}

export function detectLocalDistro(): string | null {
	if (process.platform === "darwin") return "macos";
	if (process.platform === "win32") return "windows";
	try {
		if (existsSync("/etc/os-release")) {
			const raw = readFileSync("/etc/os-release", "utf8");
			if (/omarchy/i.test(raw) || existsSync("/usr/share/omarchy")) return "omarchy";
			const idMatch = /^ID=["']?([a-z0-9._-]+)["']?$/im.exec(raw);
			if (idMatch?.[1]) return idMatch[1].toLowerCase();
		}
	} catch {
		// ignore
	}
	return osPlatform();
}

export function detectLocalGpu(): string | null {
	if (process.platform === "darwin" && osArch() === "arm64") {
		return "apple-silicon";
	}
	const nv = spawnSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], {
		encoding: "utf8",
		timeout: 2000,
	});
	if (nv.status === 0 && nv.stdout?.trim()) {
		const first = nv.stdout.trim().split(/\r?\n/)[0]!.trim();
		return first.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "nvidia";
	}
	const rocm = whichBinary("rocm-smi");
	if (rocm) return "amd-rocm";
	return null;
}

export function detectLocalCapabilities(extraCaps: readonly string[] = []): string[] {
	const caps = new Set<string>();
	caps.add(osPlatform());
	caps.add(osArch());
	const distro = detectLocalDistro();
	if (distro) caps.add(distro);
	const gpu = detectLocalGpu();
	if (gpu) {
		caps.add("gpu");
		caps.add(gpu);
	}
	const toolProbes: Array<[string, string]> = [
		["cargo", "rust"],
		["bun", "bun"],
		["node", "node"],
		["python3", "python"],
		["pytest", "pytest"],
		["go", "go"],
		["docker", "docker"],
		["podman", "podman"],
		["nix", "nix"],
		["uv", "uv"],
		["make", "make"],
		["just", "just"],
		["claude", "claude"],
		["codex", "codex"],
		["agy", "agy"],
		["omp", "omp"],
	];
	for (const [bin, cap] of toolProbes) {
		if (whichBinary(bin)) caps.add(cap);
	}
	for (const raw of extraCaps) {
		const clean = raw.trim().toLowerCase();
		if (clean) caps.add(clean);
	}
	return [...caps];
}

export function defaultHostMetrics(): NodeHostMetrics {
	const cpuCount = Math.max(1, osCpus().length);
	const load1m = loadavg()[0] ?? 0;
	const memFreeMb = Math.round(freemem() / (1024 * 1024));
	const memTotalMb = Math.max(1, Math.round(totalmem() / (1024 * 1024)));
	return {
		cpuCount,
		load1m,
		memFreeMb,
		memTotalMb,
		platform: osPlatform(),
		arch: osArch(),
	};
}

export function collectNodeTelemetry(
	state: Pick<NodeRuntimeState, "config" | "distro" | "gpu" | "draining" | "activeJobs" | "authMode">,
): NodeTelemetryV1 {
	const metrics = state.config.metricsProvider ? state.config.metricsProvider() : defaultHostMetrics();
	const cpuCount = Math.max(1, metrics.cpuCount);
	const loadRatio = Number((metrics.load1m / cpuCount).toFixed(3));
	return {
		schema: "node/v1",
		slots_max: Math.max(1, state.config.slotsMax),
		slots_busy: state.activeJobs.size,
		active_task_ids: [...state.activeJobs.keys()].sort((a, b) => a - b),
		cpu_count: cpuCount,
		load_1m: Number(metrics.load1m.toFixed(2)),
		load_ratio: loadRatio,
		mem_free_mb: Math.max(0, Math.round(metrics.memFreeMb)),
		mem_total_mb: Math.max(1, Math.round(metrics.memTotalMb)),
		platform: metrics.platform,
		arch: metrics.arch,
		distro: state.distro,
		gpu: state.gpu,
		allow_modes: [...state.config.policy.allowModes],
		allow_agents: [...state.config.policy.allowAgents],
		allow_repos: [...state.config.policy.allowRepos],
		max_load_ratio: state.config.maxLoadRatio,
		min_free_mem_mb: state.config.minFreeMemMb,
		draining: state.draining,
		auth_mode: state.authMode,
	};
}

export function computeHeadroom(telemetry: NodeTelemetryV1): number {
	if (telemetry.draining) return 0;
	if (telemetry.slots_busy >= telemetry.slots_max) return 0;
	if (telemetry.load_ratio > telemetry.max_load_ratio) return 0;
	if (telemetry.mem_free_mb < telemetry.min_free_mem_mb) return 0;
	const cpuAvail = clamp(1 - telemetry.load_ratio, 0, 1);
	const slotAvail = clamp((telemetry.slots_max - telemetry.slots_busy) / Math.max(1, telemetry.slots_max), 0, 1);
	return clamp(cpuAvail * slotAvail, 0, 1);
}

export function isNodeEligibleToClaim(telemetry: NodeTelemetryV1): boolean {
	return (
		!telemetry.draining &&
		telemetry.slots_busy < telemetry.slots_max &&
		telemetry.load_ratio <= telemetry.max_load_ratio &&
		telemetry.mem_free_mb >= telemetry.min_free_mem_mb
	);
}

export function computeClaimJitterMs(headroom: number, rng: () => number = Math.random, scale = 1): number {
	if (scale <= 0) return 0;
	const h = clamp(headroom, 0, 1);
	return Math.round(((1 - h) * 1500 + rng() * 150) * scale);
}

export function matchesPlacementConstraints(
	spec: OffloadSpecV1,
	telemetry: NodeTelemetryV1,
	capabilities: readonly string[],
	hostName: string,
): { ok: true } | { ok: false; reason: string } {
	if (spec.require_host && spec.require_host.trim().toLowerCase() !== hostName.toLowerCase()) {
		return { ok: false, reason: `host '${hostName}' != require_host '${spec.require_host}'` };
	}
	if (spec.require_os && spec.require_os.trim().toLowerCase() !== telemetry.platform.toLowerCase()) {
		return { ok: false, reason: `os '${telemetry.platform}' != require_os '${spec.require_os}'` };
	}
	if (spec.require_arch && spec.require_arch.trim().toLowerCase() !== telemetry.arch.toLowerCase()) {
		return { ok: false, reason: `arch '${telemetry.arch}' != require_arch '${spec.require_arch}'` };
	}
	if (typeof spec.min_free_mem_mb === "number" && telemetry.mem_free_mb < spec.min_free_mem_mb) {
		return { ok: false, reason: `free RAM ${telemetry.mem_free_mb}MB < min_free_mem_mb ${spec.min_free_mem_mb}MB` };
	}
	if (spec.require_caps && spec.require_caps.length > 0) {
		const capSet = new Set(capabilities.map((c) => c.trim().toLowerCase()));
		for (const req of spec.require_caps) {
			const norm = req.trim().toLowerCase();
			if (norm && !capSet.has(norm)) {
				return { ok: false, reason: `missing capability '${norm}'` };
			}
		}
	}
	return { ok: true };
}

/**
 * Bounded UTF-8 tail buffer so noisy builds never OOM the worker node.
 */
export class TailBuffer {
	private chunks: Buffer[] = [];
	private totalBytes = 0;
	private readonly maxBytes: number;
	truncated = false;

	constructor(maxBytes = MAX_LOG_ATTACHMENT_BYTES) {
		this.maxBytes = Math.max(1024, maxBytes);
	}

	append(chunk: Buffer | string): void {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		if (buf.length === 0) return;
		this.chunks.push(buf);
		this.totalBytes += buf.length;
		if (this.totalBytes > this.maxBytes) {
			this.truncated = true;
			const merged = Buffer.concat(this.chunks);
			const sliced = merged.subarray(merged.length - this.maxBytes);
			this.chunks = [Buffer.from(sliced)];
			this.totalBytes = sliced.length;
		}
	}

	toString(tailBytes?: number): string {
		if (this.totalBytes === 0) return "";
		const merged = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
		if (tailBytes !== undefined && merged.length > tailBytes) {
			return merged.subarray(merged.length - tailBytes).toString("utf8");
		}
		return merged.toString("utf8");
	}
}

let cachedSystemdRun: boolean | null = null;

export function hasSystemdRunUser(): boolean {
	if (process.platform !== "linux") return false;
	if (cachedSystemdRun !== null) return cachedSystemdRun;
	const res = spawnSync("systemd-run", ["--user", "--version"], { encoding: "utf8", timeout: 2000 });
	cachedSystemdRun = res.status === 0;
	return cachedSystemdRun;
}

export function buildAgentHarnessArgv(
	harness: OffloadAgentHarness,
	prompt: string,
	options: { model?: string; binaryOverride?: string } = {},
): string[] {
	const bin = options.binaryOverride?.trim() || harness;
	switch (harness) {
		case "claude": {
			const args = [bin, "-p", prompt];
			if (options.model) args.push("--model", options.model);
			args.push("--output-format", "text");
			return args;
		}
		case "codex": {
			const args = [bin, "exec"];
			if (options.model) args.push("--model", options.model);
			args.push(prompt);
			return args;
		}
		case "agy": {
			const args = [bin, "-p", prompt];
			if (options.model) args.push("--model", options.model);
			return args;
		}
		case "omp": {
			const args = [bin, "-p", prompt];
			if (options.model) args.push("--model", options.model);
			return args;
		}
	}
}

export interface ManagedJobResult {
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	cancelled: boolean;
	durationMs: number;
	stdoutFull: string;
	stderrFull: string;
	stdoutTail: string;
	stderrTail: string;
}

export interface ManagedJobHandle {
	promise: Promise<ManagedJobResult>;
	kill: (reason: string) => void;
}

export function spawnManagedJob(options: {
	argv: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutSeconds: number;
	systemdScope?: boolean;
	systemdUnit?: string;
	systemdCpuQuota?: string;
	systemdMemoryMax?: string;
}): ManagedJobHandle {
	const startedAt = Date.now();
	const useSystemd = Boolean(options.systemdScope && options.systemdUnit && hasSystemdRunUser());
	let spawnBin = options.argv[0]!;
	let spawnArgs = options.argv.slice(1);
	if (useSystemd) {
		const sdArgs = ["--user", "--scope", "--quiet", `--unit=${options.systemdUnit}`];
		if (options.systemdCpuQuota) sdArgs.push(`-p`, `CPUQuota=${options.systemdCpuQuota}`);
		if (options.systemdMemoryMax) sdArgs.push(`-p`, `MemoryMax=${options.systemdMemoryMax}`);
		sdArgs.push("--", spawnBin, ...spawnArgs);
		spawnBin = "systemd-run";
		spawnArgs = sdArgs;
	}

	const child = spawn(spawnBin, spawnArgs, {
		cwd: options.cwd,
		env: options.env,
		shell: false,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});

	const stdoutBuf = new TailBuffer(MAX_LOG_ATTACHMENT_BYTES);
	const stderrBuf = new TailBuffer(MAX_LOG_ATTACHMENT_BYTES);
	child.stdout?.on("data", (chunk: Buffer) => stdoutBuf.append(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderrBuf.append(chunk));

	let settled = false;
	let timedOut = false;
	let cancelled = false;
	let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

	const terminateTree = (sig: NodeJS.Signals) => {
		if (child.pid && child.pid > 0) {
			if (process.platform !== "win32") {
				try {
					process.kill(-child.pid, sig);
				} catch {
					try {
						child.kill(sig);
					} catch {
						// already exited
					}
				}
			} else {
				try {
					child.kill(sig);
				} catch {
					// already exited
				}
			}
		}
		if (useSystemd && options.systemdUnit && sig === "SIGKILL") {
			try {
				spawnSync("systemctl", ["--user", "stop", `${options.systemdUnit}.scope`], { timeout: 3000 });
			} catch {
				// best effort
			}
		}
	};

	const kill = (reason: string) => {
		if (settled) return;
		if (reason === "timeout") timedOut = true;
		else cancelled = true;
		terminateTree("SIGTERM");
		if (!forceKillTimer) {
			forceKillTimer = setTimeout(() => {
				if (!settled) terminateTree("SIGKILL");
			}, 5_000);
			forceKillTimer.unref?.();
		}
	};

	const timeoutTimer = setTimeout(() => {
		kill("timeout");
	}, Math.max(1, options.timeoutSeconds) * 1000);
	timeoutTimer.unref?.();

	const promise = new Promise<ManagedJobResult>((resolveJob) => {
		const finish = (exitCode: number | null, signal: NodeJS.Signals | null, errText?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			if (errText) stderrBuf.append(`\n${errText}\n`);
			resolveJob({
				exitCode,
				signal,
				timedOut,
				cancelled,
				durationMs: Date.now() - startedAt,
				stdoutFull: stdoutBuf.toString(),
				stderrFull: stderrBuf.toString(),
				stdoutTail: stdoutBuf.toString(MAX_INLINE_TAIL_BYTES),
				stderrTail: stderrBuf.toString(MAX_INLINE_TAIL_BYTES),
			});
		};
		child.once("error", (err) => finish(127, null, err.message));
		child.once("close", (code, sig) => finish(code, sig));
	});

	return { promise, kill };
}

export function createNodeRuntimeState(store: BusStore, config: NodeDaemonConfig): NodeRuntimeState {
	const host = config.host?.trim() || localHost();
	const tag = randomBytes(2).toString("hex");
	const id = config.nodeId?.trim() || `node:${host}:${process.pid}:${tag}`;
	const name = config.name?.trim() || `node@${host}#${tag}`;
	const stateDir = config.stateDir ?? STATE_DIR;
	const homeDir = config.homeDir ?? homedir();
	const distro = config.distro !== undefined ? config.distro : detectLocalDistro();
	const gpu = config.gpu !== undefined ? config.gpu : detectLocalGpu();
	const capabilities = config.autoCaps === false ? [...config.capabilities] : detectLocalCapabilities(config.capabilities);
	const hasHmac = Boolean(config.nodeSecret);
	const hasEd = Boolean(config.trustedKeys && Object.keys(config.trustedKeys).length > 0);
	const authMode: NodeAuthMode =
		hasHmac && hasEd
			? "hmac+ed25519"
			: hasHmac
				? "hmac"
				: hasEd
					? "ed25519"
					: "local_unsigned";

	const state: NodeRuntimeState = {
		config: { ...config, host, stateDir, homeDir },
		identity: {
			id,
			name,
			host,
			agent: "node",
			cwd: join(stateDir, "node-work"),
			model: null,
			pid: process.pid,
		},
		capabilities,
		distro,
		gpu,
		authMode,
		draining: false,
		dirtyTelemetry: true,
		lastBeatAt: 0,
		activeJobs: new Map(),
		busySlots: new Set(),
		replayCache: new NonceReplayCache(),
		leaseKeeper: new LeaseKeeper(store, {
			autoTimer: false,
			minRenewMs: Math.min(5_000, Math.floor(((config.leaseSeconds ?? 900) * 1000) / 3)),
			onClaimLost: (taskId: number, reason: LeaseLossReason) => {
				const job = state.activeJobs.get(taskId);
				if (job) {
					state.log(`task #${taskId} lost lease (${reason}) — killing PGID`);
					job.kill(reason);
				}
			},
		}),
		controlCursorInit: false,
		nodeCacheDir: join(stateDir, "node-cache"),
		nodeWorkDir: join(stateDir, "node-work"),
		inFlightClaims: new Set(),
		log: config.log ?? (() => {}),
	};
	return state;
}

function allocateSlot(state: NodeRuntimeState): number | null {
	for (let s = 0; s < state.config.slotsMax; s++) {
		if (!state.busySlots.has(s)) {
			state.busySlots.add(s);
			return s;
		}
	}
	return null;
}

async function downloadArtifactsForSpec(
	store: BusStore,
	spec: OffloadSpecV1,
): Promise<DownloadedWorkspaceArtifacts> {
	const ws = spec.workspace;
	const out: DownloadedWorkspaceArtifacts = {};
	if (!ws.carrier_message_id) return out;
	const msg = await store.getMessage(ws.carrier_message_id);
	if (!msg) {
		throw new BusError("validation_error", `carrier message #${ws.carrier_message_id} not found`);
	}
	const rawAtts = Array.isArray(msg.meta?.attachments) ? (msg.meta.attachments as AttachmentMeta[]) : [];
	for (let i = 0; i < rawAtts.length; i++) {
		const meta = rawAtts[i]!;
		if (meta.name !== "commits.bundle" && meta.name !== "tracked.patch" && meta.name !== "untracked.json") continue;
		const loaded = await store.getAttachmentData(ws.carrier_message_id, i);
		if (!loaded) continue;
		if (meta.name === "commits.bundle") out.bundle = loaded.data;
		else if (meta.name === "tracked.patch") out.trackedPatch = loaded.data;
		else if (meta.name === "untracked.json") out.untrackedJson = loaded.data;
	}
	return out;
}

function captureResultGitState(
	workDir: string,
	baseSha: string | null,
	branchName: string | undefined,
	allowGitPush: boolean,
	options: { pushRemote?: string; allowDefaultBranch?: boolean; onWarn?: (msg: string) => void } = {},
): {
	resultBranch?: string;
	resultCommit?: string;
	pushed: boolean;
	patchBuf?: Buffer;
	changedFiles: Array<{ path: string; action: "modified" | "created" | "deleted" }>;
} {
	const changedFiles: Array<{ path: string; action: "modified" | "created" | "deleted" }> = [];
	const headRes = spawnSync("git", [...SAFE_GIT_ARGS, "rev-parse", "HEAD"], { cwd: workDir, encoding: "utf8" });
	const headSha = headRes.status === 0 ? headRes.stdout.trim() : null;
	const hasNewCommit = Boolean(headSha && baseSha && headSha !== baseSha);
	let resultBranch: string | undefined;
	let resultCommit: string | undefined;
	let pushed = false;

	if (hasNewCommit && headSha) {
		resultCommit = headSha;
		const branchAllowed = Boolean(branchName && (options.allowDefaultBranch || !isProtectedBranchName(branchName)));
		if (branchName && branchAllowed) {
			resultBranch = branchName;
			if (allowGitPush) {
				const remote = options.pushRemote?.trim() || "origin";
				const pushRes = spawnSync("git", [...SAFE_GIT_ARGS, "push", remote, `HEAD:refs/heads/${branchName}`], {
					cwd: workDir,
					encoding: "utf8",
					timeout: 60_000,
				});
				if (pushRes.status === 0) {
					pushed = true;
				} else {
					options.onWarn?.(`git push ${remote} ${branchName} failed: ${(pushRes.stderr || "").trim()}`);
				}
			}
		}
	}

	const diffBase = baseSha || "HEAD";
	const diffRes = spawnSync("git", [...SAFE_GIT_ARGS, "diff", "--binary", diffBase], {
		cwd: workDir,
		maxBuffer: 8 * 1024 * 1024,
	});
	let patchBuf: Buffer | undefined;
	if (diffRes.status === 0 && Buffer.isBuffer(diffRes.stdout) && diffRes.stdout.length > 0) {
		if (diffRes.stdout.length <= CEILING_MAX_ATTACH_BYTES) {
			patchBuf = diffRes.stdout;
		}
	}

	const nameStatus = spawnSync("git", [...SAFE_GIT_ARGS, "diff", "--name-status", diffBase], {
		cwd: workDir,
		encoding: "utf8",
	});
	if (nameStatus.status === 0 && nameStatus.stdout) {
		for (const line of nameStatus.stdout.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const ren = /^R\d*\t[^\t]+\t(.+)$/.exec(trimmed);
			const m = ren ? null : /^([AMD])\t(.+)$/.exec(trimmed);
			const p = (ren ? ren[1] : m?.[2])?.trim();
			if (!p || p.startsWith("/") || p.split("/").includes("..")) continue;
			const action = ren ? "modified" : m?.[1] === "A" ? "created" : m?.[1] === "D" ? "deleted" : "modified";
			changedFiles.push({ path: p, action });
			if (changedFiles.length >= 32) break;
		}
	}

	return { resultBranch, resultCommit, pushed, patchBuf, changedFiles };
}

async function executeClaimedOffloadTask(
	store: BusStore,
	state: NodeRuntimeState,
	task: TaskRow,
	spec: OffloadSpecV1,
	slot: number,
): Promise<void> {
	const worktreeDir = join(state.nodeWorkDir, `task-${task.id}-e${task.epoch}`);
	let mirrorDir: string | null = null;
	let baseSha: string | null = null;
	let jobKill = (_reason: string) => {};

	const activeEntry: ActiveNodeJob = {
		taskId: task.id,
		epoch: task.epoch,
		slot,
		spec,
		kill: (reason) => jobKill(reason),
		done: Promise.resolve(),
	};

	const runPromise = (async () => {
		const startedAt = Date.now();
		try {
			const artifacts = await downloadArtifactsForSpec(store, spec);
			const checkoutBranch =
				spec.mode === "agent" ? spec.push_branch?.trim() || `peer-bus/task-${task.id}` : undefined;
			const prepared = await prepareWorkerWorkspace(worktreeDir, state.nodeCacheDir, spec.workspace, artifacts, {
				localRepoSeeds: state.config.localRepoSeeds,
				checkoutBranch,
				allowTailscaleHosts: state.config.policy.allowTailscaleHosts,
			});
			mirrorDir = prepared.mirrorDir;
			baseSha = prepared.baseSha;

			const cacheEnv = slotCacheEnv(state.nodeCacheDir, slot, spec.workspace.repo);
			const childEnv = scrubChildEnv(process.env, {
				mode: spec.mode,
				taskId: task.id,
				nodeHost: state.identity.host,
				offloadDepth: spec.offload_depth + 1,
				extraEnv: cacheEnv,
			});

			const argv =
				spec.mode === "compute"
					? spec.argv!
					: buildAgentHarnessArgv(spec.harness!, spec.prompt!, {
							model: spec.model,
							binaryOverride: state.config.agentBinaries?.[spec.harness!],
						});

			const managed = spawnManagedJob({
				argv,
				cwd: prepared.workDir,
				env: childEnv,
				timeoutSeconds: spec.timeout_seconds,
				systemdScope: state.config.systemdScope,
				systemdUnit: `peer-bus-task-${task.id}-e${task.epoch}`,
				systemdCpuQuota: state.config.systemdCpuQuota,
				systemdMemoryMax: state.config.systemdMemoryMax,
			});
			jobKill = managed.kill;

			const runRes = await managed.promise;
			const redOutTail = redactSecrets(runRes.stdoutTail);
			const redErrTail = redactSecrets(runRes.stderrTail);
			const redOutFull = redactSecrets(runRes.stdoutFull);
			const redErrFull = redactSecrets(runRes.stderrFull);
			const redactedCount = redOutFull.count + redErrFull.count;

			// Capture git diff / branch / commit for agent mode or when return_diff is requested
			let gitResult: ReturnType<typeof captureResultGitState> = { pushed: false, changedFiles: [] };
			if (
				!runRes.cancelled &&
				(spec.mode === "agent" || spec.return_diff) &&
				spec.workspace.sync_mode !== "none"
			) {
				gitResult = captureResultGitState(
					prepared.workDir,
					baseSha,
					checkoutBranch,
					Boolean(state.config.allowGitPush),
					{
						pushRemote: spec.workspace.clone_url,
						allowDefaultBranch: Boolean(state.config.policy.allowDefaultBranch),
						onWarn: (msg) => state.log(`task #${task.id}: ${msg}`),
					},
				);
			}

			// Publish full logs / result.patch attachment if needed
			let artifactMsgId: number | undefined;
			const attachments: AttachmentMeta[] = [];
			const combinedLog = [
				redOutFull.text ? `=== stdout ===\n${redOutFull.text}` : "",
				redErrFull.text ? `=== stderr ===\n${redErrFull.text}` : "",
			]
				.filter(Boolean)
				.join("\n");
			const needsLogAtt =
				Buffer.byteLength(redOutFull.text, "utf8") > MAX_INLINE_TAIL_BYTES ||
				Buffer.byteLength(redErrFull.text, "utf8") > MAX_INLINE_TAIL_BYTES;
			if (needsLogAtt && combinedLog) {
				const buf = Buffer.from(combinedLog, "utf8").subarray(0, CEILING_MAX_ATTACH_BYTES);
				attachments.push({
					name: `task-${task.id}-output.log`,
					mime: "text/plain",
					size: buf.length,
					sha256: createHash("sha256").update(buf).digest("hex"),
					inline: true,
					data_base64: buf.toString("base64"),
				});
			}
			if (gitResult.patchBuf) {
				const redPatch = redactSecrets(gitResult.patchBuf.toString("utf8"));
				const patchBytes = Buffer.from(redPatch.text, "utf8");
				if (patchBytes.length > 0 && patchBytes.length <= CEILING_MAX_ATTACH_BYTES) {
					attachments.push({
						name: "result.patch",
						mime: "text/x-diff",
						size: patchBytes.length,
						sha256: createHash("sha256").update(patchBytes).digest("hex"),
						inline: true,
						data_base64: patchBytes.toString("base64"),
					});
				}
			}
			if (attachments.length > 0) {
				try {
					const sent = await store.send(
						state.identity,
						`#${task.channel ?? "offload"}`,
						"note",
						`offload artifacts for task #${task.id} (${state.identity.host}, exit=${runRes.exitCode ?? "null"})`,
						{ attachments, labels: { kind: "offload-artifact", task_id: String(task.id) } },
					);
					artifactMsgId = sent.id;
				} catch {
					// best effort
				}
			}

			const offloadResult: OffloadResultV1 = {
				schema: "offload-result/v1",
				host: state.identity.host,
				node_id: state.identity.id,
				slot,
				exit_code: runRes.exitCode,
				...(runRes.signal ? { signal: runRes.signal } : {}),
				...(runRes.timedOut ? { timed_out: true } : {}),
				...(runRes.cancelled ? { cancelled: true } : {}),
				duration_ms: runRes.durationMs,
				stdout_tail: redOutTail.text,
				stderr_tail: redErrTail.text,
				secrets_redacted_count: redactedCount,
				...(gitResult.resultBranch ? { result_branch: gitResult.resultBranch } : {}),
				...(gitResult.resultCommit ? { result_commit: gitResult.resultCommit } : {}),
				...(artifactMsgId !== undefined ? { artifact_message_id: artifactMsgId } : {}),
			};

			const succeeded = runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled;
			const summaryParts = [
				`node=${state.identity.host}`,
				`exit=${runRes.exitCode ?? "null"}`,
				`${runRes.durationMs}ms`,
				...(runRes.timedOut ? ["timed_out"] : []),
				...(runRes.cancelled ? ["cancelled"] : []),
				...(gitResult.resultBranch ? [`branch=${gitResult.resultBranch}`] : []),
				...(gitResult.resultCommit ? [`commit=${gitResult.resultCommit.slice(0, 8)}`] : []),
			];
			const inlineSnippet = (redOutTail.text || redErrTail.text).trim().slice(-600);
			const resultText = inlineSnippet ? `${summaryParts.join(" ")} | ${inlineSnippet}` : summaryParts.join(" ");

			if (!runRes.cancelled) {
				try {
					if (succeeded) {
						await store.completeTask(task.id, task.epoch, state.identity, resultText, Date.now(), {
							offload_result: offloadResult,
						});
					} else {
						await store.failTask(task.id, task.epoch, state.identity, resultText, Date.now(), {
							offload_result: offloadResult,
						});
					}
				} catch (err) {
					state.log(`task #${task.id} terminal update skipped: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			// Wake requesting session if reply_to_session is set
			if (spec.reply_to_session && !runRes.cancelled) {
				try {
					if (spec.mode === "agent") {
						const handoff: HandoffV1Packet = validateHandoffV1({
							schema: "handoff/v1",
							id: `offload_${task.id}`,
							version: 1,
							task: {
								id: `task-${task.id}`,
								title: task.title,
								from_agent: state.identity.name,
								to_agent: spec.reply_to_session,
								next_action: succeeded
									? gitResult.resultBranch
										? `Review branch ${gitResult.resultBranch} (${gitResult.resultCommit?.slice(0, 8) ?? "head"})`
										: "Review offloaded agent output and result.patch"
									: `Inspect failed remote agent task #${task.id} (exit=${runRes.exitCode ?? "null"})`,
							},
							status: succeeded ? "done" : "failed",
							facts: [
								{ key: "node_host", value: state.identity.host },
								{ key: "exit_code", value: runRes.exitCode ?? -1 },
								{ key: "duration_ms", value: runRes.durationMs },
								...(gitResult.resultBranch ? [{ key: "result_branch", value: gitResult.resultBranch }] : []),
								...(gitResult.resultCommit ? [{ key: "result_commit", value: gitResult.resultCommit }] : []),
								...(gitResult.resultBranch ? [{ key: "branch_pushed", value: gitResult.pushed }] : []),
								...(artifactMsgId !== undefined ? [{ key: "artifact_message_id", value: artifactMsgId }] : []),
							],
							decisions: [],
							blockers: [],
							files: gitResult.changedFiles,
							checks: [
								{
									name: `agent_${spec.harness}`,
									outcome: succeeded ? "pass" : "fail",
									detail: `exit=${runRes.exitCode ?? "null"}`,
								},
							],
						});
						await store.send(
							state.identity,
							spec.reply_to_session,
							"note",
							`Offloaded agent task #${task.id} ${succeeded ? "completed" : "failed"} on ${state.identity.host} (${summaryParts.join(", ")})`,
							{ data: handoff as unknown as Record<string, unknown>, labels: { kind: "offload-complete" } },
						);
					} else {
						await store.send(
							state.identity,
							spec.reply_to_session,
							"note",
							`Offloaded task #${task.id} (${task.title}) ${succeeded ? "completed" : "failed"} on ${state.identity.host}: ${summaryParts.join(", ")}`,
							{
								data: { offload_result: offloadResult },
								labels: { kind: "offload-complete", task_id: String(task.id) },
							},
						);
					}
				} catch {
					// best effort wake
				}
			}
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			const redErr = redactSecrets(errMsg);
			const failResult: OffloadResultV1 = {
				schema: "offload-result/v1",
				host: state.identity.host,
				node_id: state.identity.id,
				slot,
				exit_code: 1,
				duration_ms: Date.now() - startedAt,
				stdout_tail: "",
				stderr_tail: redErr.text.slice(0, MAX_INLINE_TAIL_BYTES),
				secrets_redacted_count: redErr.count,
			};
			try {
				await store.failTask(task.id, task.epoch, state.identity, `node setup error: ${redErr.text}`, Date.now(), {
					offload_result: failResult,
				});
			} catch {
				// ignore if claim lost
			}
			if (spec.reply_to_session) {
				try {
					await store.send(
						state.identity,
						spec.reply_to_session,
						"note",
						`Offloaded task #${task.id} failed on ${state.identity.host}: ${redErr.text.slice(0, 300)}`,
						{ data: { offload_result: failResult }, labels: { kind: "offload-complete" } },
					);
				} catch {
					// best effort
				}
			}
		} finally {
			state.leaseKeeper.untrack(task.id);
			state.activeJobs.delete(task.id);
			state.busySlots.delete(slot);
			state.dirtyTelemetry = true;
			await cleanupWorkerWorkspace(worktreeDir, mirrorDir);
		}
	})();

	activeEntry.done = runPromise;
	state.activeJobs.set(task.id, activeEntry);
	state.dirtyTelemetry = true;
}

async function pollNodeControlMessages(store: BusStore, state: NodeRuntimeState): Promise<void> {
	if (!state.controlCursorInit) {
		await store.initCursor(NODE_CONTROL_READER, state.identity.id);
		state.controlCursorInit = true;
	}
	const rows = await store.poll(NODE_CONTROL_READER, state.identity.id, 10, { materialize: false });
	for (const row of rows) {
		if (row.to_id !== state.identity.id) continue;
		const data = row.meta?.data as Record<string, unknown> | undefined;
		const action = typeof data?.node_control === "string" ? data.node_control : "";
		if (action === "drain") {
			if (!state.draining) {
				state.draining = true;
				state.dirtyTelemetry = true;
				state.log(`draining requested by ${row.from_name}`);
			}
		} else if (action === "resume") {
			if (state.draining) {
				state.draining = false;
				state.dirtyTelemetry = true;
				state.log(`resumed by ${row.from_name}`);
			}
		}
	}
}

export async function sendNodeControl(
	store: BusStore,
	sender: { id: string; name: string },
	targetRef: string,
	action: "drain" | "resume",
): Promise<{ messageId: number; targetName: string }> {
	const needle = targetRef.trim().toLowerCase();
	const all = await store.listSessions(200);
	const nodes = all.filter((s) => s.agent === "node" || s.role === "node");
	const exactNode = nodes.find(
		(s) =>
			s.id === targetRef.trim() ||
			s.name.toLowerCase() === needle ||
			s.host.toLowerCase() === needle ||
			`host:${s.host.toLowerCase()}` === needle,
	);
	const partialNode =
		exactNode ??
		nodes.find((s) => s.name.toLowerCase().includes(needle) || s.host.toLowerCase().includes(needle));
	const chosen = partialNode ?? (await store.findSessions(targetRef))[0];
	if (!chosen) {
		throw new BusError("validation_error", `no live node matches '${targetRef}'`);
	}
	const res = await store.send(sender, chosen.id, "note", `node control: ${action}`, {
		labels: { kind: "node-control", action },
		data: { node_control: action },
	});
	return { messageId: res.id, targetName: chosen.name };
}

/**
 * Single tick of the `peer-bus node` worker loop (fully unit-testable).
 * Returns the number of new offload tasks claimed & launched on this tick.
 */
export async function runNodeTick(store: BusStore, state: NodeRuntimeState, nowMs = Date.now()): Promise<number> {
	const beatMs = state.config.beatMs ?? 15_000;
	const telemetry = collectNodeTelemetry(state);

	// 1. Heartbeat telemetry on cadence or state change
	if (state.dirtyTelemetry || nowMs - state.lastBeatAt >= beatMs) {
		state.dirtyTelemetry = false;
		state.lastBeatAt = nowMs;
		const status = state.activeJobs.size > 0 ? "working" : "idle";
		await store.heartbeat(state.identity, {
			status,
			label: state.draining
				? `draining (${state.activeJobs.size}/${state.config.slotsMax})`
				: `slots ${state.activeJobs.size}/${state.config.slotsMax}`,
			meta: {
				role: "node",
				capabilities: state.capabilities,
				node: telemetry,
			},
		});
	}

	// 2. Process drain/resume control messages and tick LeaseKeeper
	await pollNodeControlMessages(store, state);
	await state.leaseKeeper.tick(nowMs);

	// 3. Re-evaluate eligibility after control messages — 0 task queries when saturated/draining!
	const currentTel = collectNodeTelemetry(state);
	if (!isNodeEligibleToClaim(currentTel)) return 0;

	const readyTasks = await store.listTasks({
		status: "ready",
		channel: state.config.channel,
		limit: 20,
		nowMs,
	});
	if (readyTasks.length === 0) return 0;

	const headroom = computeHeadroom(currentTel);
	const jitterScale = state.config.jitterScale ?? 1;
	const rng = state.config.rng ?? Math.random;
	let claimedCount = 0;

	for (const candidate of readyTasks) {
		if (state.inFlightClaims.has(candidate.id) || state.activeJobs.has(candidate.id)) continue;
		const liveTel = collectNodeTelemetry(state);
		if (!isNodeEligibleToClaim(liveTel)) break;

		const spec = extractOffloadSpec(candidate);
		if (!spec) continue;

		// Pre-claim placement, crypto auth, and policy checks (zero claim/release churn)
		const place = matchesPlacementConstraints(spec, liveTel, state.capabilities, state.identity.host);
		if (!place.ok) continue;

		const auth = verifyOffloadAuthorization(candidate, spec, {
			nodeSecret: state.config.nodeSecret,
			trustedKeys: state.config.trustedKeys,
			allowLocalUnsigned: state.config.allowLocalUnsigned,
			localHostName: state.identity.host,
			replayCache: state.replayCache,
			nowMs,
		});
		if (!auth.ok) {
			state.log(`skip task #${candidate.id}: ${auth.reason}`);
			continue;
		}

		const pol = evaluateOffloadPolicy(spec, state.config.policy);
		if (!pol.allowed) {
			state.log(`skip task #${candidate.id}: ${pol.reason}`);
			continue;
		}

		// Headroom-weighted jitter so idle nodes naturally win claimTask() before busy nodes
		const jitterMs = computeClaimJitterMs(headroom, rng, jitterScale);
		if (jitterMs > 0) await sleep(jitterMs);
		if (state.draining) break;

		const slot = allocateSlot(state);
		if (slot === null) break;
		state.inFlightClaims.add(candidate.id);
		try {
			const leaseSeconds = Math.max(60, Math.min(state.config.leaseSeconds ?? 900, spec.timeout_seconds + 60));
			let claimed: TaskRow | null = null;
			try {
				claimed = await store.claimTask(state.identity, {
					id: candidate.id,
					leaseSeconds,
					nowMs: Date.now(),
				});
			} catch (err) {
				// Another node may have claimed, completed, or cancelled this task during headroom jitter
				if (
					err instanceof BusError &&
					(err.code === "validation_error" || err.code === "claim_lost" || err.code === "task_not_found")
				) {
					claimed = null;
				} else {
					throw err;
				}
			}
			if (!claimed) {
				state.busySlots.delete(slot);
				continue;
			}
			// Re-verify spec signature post-claim (defends against concurrent brief edits)
			const claimedSpec = extractOffloadSpec(claimed);
			const reAuth = claimedSpec
				? verifyOffloadAuthorization(claimed, claimedSpec, {
						nodeSecret: state.config.nodeSecret,
						trustedKeys: state.config.trustedKeys,
						allowLocalUnsigned: state.config.allowLocalUnsigned,
						localHostName: state.identity.host,
						replayCache: state.replayCache,
						nowMs: Date.now(),
					})
				: { ok: false as const, reason: "missing offload spec post-claim" };
			if (!claimedSpec || !reAuth.ok) {
				await store.releaseTask(claimed.id, claimed.epoch, state.identity);
				state.busySlots.delete(slot);
				continue;
			}

			state.replayCache.record(claimedSpec.nonce);
			state.leaseKeeper.track(claimed.id, state.identity, leaseSeconds, claimed.epoch);
			void executeClaimedOffloadTask(store, state, claimed, claimedSpec, slot);
			claimedCount++;
		} finally {
			state.inFlightClaims.delete(candidate.id);
		}
	}

	return claimedCount;
}

export async function runNodeDaemon(store: BusStore, config: NodeDaemonConfig): Promise<number> {
	const homeDir = config.homeDir ?? homedir();
	const effectiveConfig: NodeDaemonConfig = {
		...config,
		nodeSecret: config.nodeSecret !== undefined ? config.nodeSecret : resolveNodeSecret(process.env, undefined, homeDir),
		trustedKeys: config.trustedKeys ?? loadTrustedKeys(homeDir),
	};
	if (
		!effectiveConfig.nodeSecret &&
		(!effectiveConfig.trustedKeys || Object.keys(effectiveConfig.trustedKeys).length === 0) &&
		!effectiveConfig.allowLocalUnsigned
	) {
		throw new BusError(
			"validation_error",
			"peer-bus node requires PEER_BUS_NODE_SECRET (run `peer-bus node init-secret`), trusted Ed25519 keys, or --allow-local-unsigned for single-host local dev",
		);
	}
	if (
		!effectiveConfig.policy.dangerouslyAllowAnyCmd &&
		effectiveConfig.policy.allowCmd.length === 0 &&
		effectiveConfig.policy.allowAgents.length === 0
	) {
		throw new BusError(
			"validation_error",
			"peer-bus node is deny-by-default — pass --allow-cmd <list> and/or --allow-agents <list> (or --dangerously-allow-any-cmd in an isolated VM)",
		);
	}

	const state = createNodeRuntimeState(store, effectiveConfig);
	await store.migrate();
	const swept = await sweepOrphanedWorktrees(state.nodeWorkDir, state.nodeCacheDir);
	if (swept > 0) state.log(`swept ${swept} orphaned worktree(s) on startup`);

	let forceStop = false;
	let signalCount = 0;
	const onSignal = () => {
		signalCount++;
		if (signalCount === 1) {
			state.draining = true;
			state.dirtyTelemetry = true;
			state.log("SIGINT/SIGTERM received — draining active jobs (send again to force-kill)");
		} else {
			forceStop = true;
			state.log("second signal received — killing active jobs and releasing tasks");
			for (const job of state.activeJobs.values()) {
				job.kill("signal");
			}
		}
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const pollMs = Math.max(100, effectiveConfig.pollMs ?? 2_500);
	try {
		while (!forceStop) {
			try {
				await runNodeTick(store, state);
			} catch (err) {
				state.log(`tick error: ${err instanceof Error ? err.message : String(err)}`);
			}
			if (state.draining && state.activeJobs.size === 0) {
				break;
			}
			await sleep(pollMs);
		}
		if (forceStop && state.activeJobs.size > 0) {
			for (const job of state.activeJobs.values()) {
				job.kill("force_stop");
				try {
					await store.releaseTask(job.taskId, job.epoch, state.identity);
				} catch {
					// best effort
				}
			}
			await Promise.allSettled([...state.activeJobs.values()].map((j) => j.done));
		}
		try {
			await store.setStatus(state.identity.id, "offline");
		} catch {
			// best effort
		}
	} finally {
		state.leaseKeeper.stop();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	return forceStop ? 130 : 0;
}

// ── Secret Bootstrap & Service Installers (Omarchy/Linux systemd & macOS launchd) ─

export function initNodeSecret(options: { envFile?: string; homeDir?: string; dryRun?: boolean } = {}): {
	envFile: string;
	created: boolean;
	secretPreview: string;
} {
	const homeDir = options.homeDir ?? homedir();
	const envFile = options.envFile?.trim() || join(homeDir, ".config", "peer-bus", "postgres.env");
	const existing = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
	const match = /^\s*(?:export\s+)?PEER_BUS_NODE_SECRET\s*=\s*(.+)$/m.exec(existing);
	if (match?.[1]?.trim()) {
		const clean = match[1].trim().replace(/^["']|["']$/g, "");
		return { envFile, created: false, secretPreview: `${clean.slice(0, 6)}…${clean.slice(-4)}` };
	}
	const secret = randomBytes(32).toString("hex");
	if (!options.dryRun) {
		mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
		const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
		writeFileSync(envFile, `${existing}${prefix}PEER_BUS_NODE_SECRET=${secret}\n`, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(envFile, 0o600);
		} catch {
			// best effort
		}
	}
	return { envFile, created: true, secretPreview: `${secret.slice(0, 6)}…${secret.slice(-4)}` };
}

export interface ServiceInstallOptions {
	execPath?: string;
	busEntry?: string;
	nodeArgs: string[];
	homeDir?: string;
	dryRun?: boolean;
}

export function renderSystemdUserUnit(options: ServiceInstallOptions): string {
	const execPath = options.execPath || process.execPath;
	const entry = options.busEntry || process.argv[1] || "peer-bus";
	const cmd = [execPath, entry, "node", ...options.nodeArgs]
		.map((a) => (/[\s"'\\]/.test(a) ? JSON.stringify(a) : a))
		.join(" ");
	return [
		"[Unit]",
		"Description=peer-bus offload worker node",
		"After=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		"EnvironmentFile=-%h/.config/peer-bus/postgres.env",
		`ExecStart=${cmd}`,
		"Restart=on-failure",
		"RestartSec=5",
		"KillMode=control-group",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

export function installNodeSystemd(options: ServiceInstallOptions): { path: string; content: string; written: boolean } {
	const homeDir = options.homeDir ?? homedir();
	const unitPath = join(homeDir, ".config", "systemd", "user", "peer-bus-node.service");
	const content = renderSystemdUserUnit(options);
	if (!options.dryRun) {
		mkdirSync(dirname(unitPath), { recursive: true, mode: 0o755 });
		writeFileSync(unitPath, content, { encoding: "utf8", mode: 0o644 });
	}
	return { path: unitPath, content, written: !options.dryRun };
}

function escapeXml(raw: string): string {
	return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderLaunchdPlist(options: ServiceInstallOptions): string {
	const execPath = options.execPath || process.execPath;
	const entry = options.busEntry || process.argv[1] || "peer-bus";
	const homeDir = options.homeDir ?? homedir();
	const argv = [execPath, entry, "node", ...options.nodeArgs];
	const logPath = join(homeDir, ".peer-bus", "node.log");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"  <key>Label</key>",
		"  <string>io.peer-bus.node</string>",
		"  <key>ProgramArguments</key>",
		"  <array>",
		...argv.map((a) => `    <string>${escapeXml(a)}</string>`),
		"  </array>",
		"  <key>RunAtLoad</key>",
		"  <true/>",
		"  <key>KeepAlive</key>",
		"  <dict><key>SuccessfulExit</key><false/></dict>",
		"  <key>StandardOutPath</key>",
		`  <string>${escapeXml(logPath)}</string>`,
		"  <key>StandardErrorPath</key>",
		`  <string>${escapeXml(logPath)}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

export function installNodeLaunchd(options: ServiceInstallOptions): { path: string; content: string; written: boolean } {
	const homeDir = options.homeDir ?? homedir();
	const plistPath = join(homeDir, "Library", "LaunchAgents", "io.peer-bus.node.plist");
	const content = renderLaunchdPlist(options);
	if (!options.dryRun) {
		mkdirSync(dirname(plistPath), { recursive: true, mode: 0o755 });
		writeFileSync(plistPath, content, { encoding: "utf8", mode: 0o644 });
	}
	return { path: plistPath, content, written: !options.dryRun };
}
