/**
 * `peer-bus offload` — client submitter, synchronous waiter, Ctrl-C remote canceller,
 * and atomic race-free `--fallback-local` runner.
 */
import { spawn } from "node:child_process";
import { homedir, arch as osArch, platform as osPlatform } from "node:os";
import { isProtectedBranchName, isValidGitBranchName } from "./node-policy.ts";
import {
	DEFAULT_SPEC_TTL_MS,
	MAX_OFFLOAD_DEPTH,
	clampOffloadTimeoutSeconds,
	extractOffloadResult,
	generateNonce,
	loadOrCreateNodeIdentityKey,
	resolveNodeSecret,
	signOffloadSpecEd25519,
	signOffloadSpecHmac,
	type OffloadAgentHarness,
	type OffloadMode,
	type OffloadResultV1,
	type OffloadSpecV1,
	type OffloadSyncMode,
} from "./node-spec.ts";
import { captureWorkspaceArtifacts } from "./node-sync.ts";
import { inferTrustZone } from "./security.ts";
import {
	BusError,
	localHost,
	sleep,
	type BusStore,
	type Identity,
} from "./store/index.ts";

export interface OffloadOptions {
	me: Identity;
	cwd: string;
	mode: OffloadMode;
	argv?: string[];
	harness?: OffloadAgentHarness;
	prompt?: string;
	model?: string;
	pushBranch?: string;
	allowDefaultBranch?: boolean;
	returnDiff?: boolean;
	channel?: string;
	syncMode?: OffloadSyncMode;
	repoOverride?: string;
	baseRefOverride?: string;
	cloneUrlOverride?: string;
	tailscaleSource?: string;
	requireCaps?: string[];
	requireOs?: string;
	requireArch?: string;
	requireHost?: string;
	minFreeMemMb?: number;
	timeoutSeconds?: number;
	queueTimeoutMs?: number;
	fallbackLocal?: boolean;
	async?: boolean;
	replyToSession?: string;
	allowSensitive?: boolean;
	nodeSecret?: string | null;
	useEd25519?: boolean;
	allowLocalUnsigned?: boolean;
	homeDir?: string;
	pollMs?: number;
	env?: NodeJS.ProcessEnv;
	onStdout?: (text: string) => void;
	onStderr?: (text: string) => void;
}

export interface OffloadRunOutcome {
	taskId: number;
	exitCode: number;
	async: boolean;
	fallbackLocal: boolean;
	result?: OffloadResultV1 | null;
	warnings: string[];
}

function runLocalCompute(
	argv: string[],
	cwd: string,
	onStdout?: (s: string) => void,
	onStderr?: (s: string) => void,
): Promise<number> {
	return new Promise<number>((resolveCode) => {
		const child = spawn(argv[0]!, argv.slice(1), {
			cwd,
			shell: false,
			stdio: onStdout || onStderr ? ["ignore", "pipe", "pipe"] : "inherit",
		});
		if (onStdout) {
			child.stdout?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => onStdout(chunk));
		}
		if (onStderr) {
			child.stderr?.setEncoding("utf8");
			child.stderr?.on("data", (chunk: string) => onStderr(chunk));
		}
		child.once("error", () => resolveCode(127));
		child.once("close", (code) => resolveCode(code ?? 1));
	});
}

export async function runOffload(store: BusStore, options: OffloadOptions): Promise<OffloadRunOutcome> {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const currentDepth = Number(env.PEER_BUS_OFFLOAD_DEPTH ?? "0");
	if (Number.isFinite(currentDepth) && currentDepth >= MAX_OFFLOAD_DEPTH) {
		throw new BusError(
			"permission_denied",
			`nested offload blocked: PEER_BUS_OFFLOAD_DEPTH=${currentDepth} >= MAX_OFFLOAD_DEPTH (${MAX_OFFLOAD_DEPTH})`,
		);
	}

	if (options.mode === "compute" && (!options.argv || options.argv.length === 0)) {
		throw new BusError("validation_error", "offload compute mode requires a command after `--`");
	}
	if (options.mode === "agent" && (!options.harness || !options.prompt?.trim())) {
		throw new BusError("validation_error", "offload agent mode requires --agent <claude|codex|agy|omp> and a prompt");
	}
	if (options.pushBranch !== undefined) {
		const trimmedBranch = options.pushBranch.trim();
		if (!isValidGitBranchName(trimmedBranch)) {
			throw new BusError("validation_error", `invalid --branch '${options.pushBranch}'`);
		}
		if (!options.allowDefaultBranch && isProtectedBranchName(trimmedBranch)) {
			throw new BusError(
				"permission_denied",
				`refusing protected --branch '${trimmedBranch}' (pass --allow-default-branch to override)`,
			);
		}
	}

	const channel = options.channel?.trim() || "offload";
	const captured = captureWorkspaceArtifacts(options.cwd, {
		syncMode: options.syncMode ?? (options.mode === "agent" ? "git-bundle" : "git-bundle"),
		repoOverride: options.repoOverride,
		baseRefOverride: options.baseRefOverride,
		cloneUrlOverride: options.cloneUrlOverride,
		tailscaleSource: options.tailscaleSource,
		allowSensitive: options.allowSensitive,
	});

	let carrierMsgId: number | undefined;
	if (captured.attachments.length > 0) {
		const carrier = await store.send(
			options.me,
			`#${channel}`,
			"note",
			`offload workspace bundle (${captured.workspaceSpec.repo ?? "repo"}, ${captured.attachments.length} attachment(s))`,
			{
				attachments: captured.attachments,
				labels: { kind: "offload-workspace" },
			},
		);
		carrierMsgId = carrier.id;
	}

	const nowMs = Date.now();
	const timeoutSeconds = clampOffloadTimeoutSeconds(options.timeoutSeconds);
	let spec: OffloadSpecV1 = {
		schema: "offload/v1",
		mode: options.mode,
		...(options.mode === "compute"
			? { argv: options.argv }
			: {
					harness: options.harness,
					prompt: options.prompt!.trim(),
					...(options.model ? { model: options.model } : {}),
					...(options.pushBranch ? { push_branch: options.pushBranch } : {}),
				}),
		...(options.returnDiff ? { return_diff: true } : {}),
		workspace: {
			...captured.workspaceSpec,
			...(carrierMsgId !== undefined ? { carrier_message_id: carrierMsgId } : {}),
		},
		...(options.requireCaps && options.requireCaps.length > 0 ? { require_caps: options.requireCaps } : {}),
		...(options.requireOs ? { require_os: options.requireOs } : {}),
		...(options.requireArch ? { require_arch: options.requireArch } : {}),
		...(options.requireHost ? { require_host: options.requireHost } : {}),
		...(typeof options.minFreeMemMb === "number" ? { min_free_mem_mb: options.minFreeMemMb } : {}),
		timeout_seconds: timeoutSeconds,
		offload_depth: Number.isFinite(currentDepth) && currentDepth > 0 ? Math.floor(currentDepth) : 0,
		...(options.replyToSession ? { reply_to_session: options.replyToSession } : {}),
		nonce: generateNonce(),
		created_at: new Date(nowMs).toISOString(),
		expires_at: new Date(nowMs + Math.max(DEFAULT_SPEC_TTL_MS, timeoutSeconds * 1000)).toISOString(),
	};

	const nodeSecret =
		options.nodeSecret !== undefined ? options.nodeSecret : resolveNodeSecret(env, undefined, homeDir);
	if (options.useEd25519) {
		const idKey = loadOrCreateNodeIdentityKey(homeDir);
		spec = signOffloadSpecEd25519(spec, idKey);
	} else if (nodeSecret) {
		spec = signOffloadSpecHmac(spec, nodeSecret);
	} else if (!options.allowLocalUnsigned) {
		throw new BusError(
			"validation_error",
			"no PEER_BUS_NODE_SECRET configured — run `peer-bus node init-secret`, pass --ed25519, or use --allow-local-unsigned for single-host dev",
		);
	}

	const title =
		options.mode === "compute"
			? `offload: ${options.argv!.join(" ")}`.slice(0, 140)
			: `offload(${options.harness}): ${options.prompt!.replace(/\s+/g, " ").trim()}`.slice(0, 140);
	const labels: Record<string, string> = {
		kind: "offload",
		mode: options.mode,
		...(options.requireCaps && options.requireCaps.length > 0 ? { caps: options.requireCaps.join(",") } : {}),
		...(spec.workspace.repo ? { repo: spec.workspace.repo } : {}),
	};
	const host = localHost();
	const trust = inferTrustZone(options.me, host);
	const task = await store.createTask(options.me, {
		title,
		body: options.mode === "agent" ? options.prompt!.trim() : options.argv!.join(" "),
		channel,
		labels,
		meta: {
			offload: spec,
			provenance: {
				trust,
				origin_kind: options.me.agent ?? "cli",
				origin_host: host,
			},
		},
	});

	if (options.async) {
		return {
			taskId: task.id,
			exitCode: 0,
			async: true,
			fallbackLocal: false,
			warnings: captured.warnings,
		};
	}

	const crossOsConstraint =
		(options.requireOs && options.requireOs.toLowerCase() !== osPlatform().toLowerCase()) ||
		(options.requireArch && options.requireArch.toLowerCase() !== osArch().toLowerCase()) ||
		Boolean(options.requireHost && options.requireHost.toLowerCase() !== host.toLowerCase());
	const fallbackLocal =
		options.mode === "compute" &&
		options.fallbackLocal !== false &&
		!crossOsConstraint;
	const queueTimeoutMs = Math.max(50, options.queueTimeoutMs ?? 8_000);
	const pollMs = Math.max(25, options.pollMs ?? 300);

	let interrupted = false;
	const onSig = () => {
		interrupted = true;
		void store.cancelTask(task.id, options.me).catch(() => {});
	};
	process.once("SIGINT", onSig);
	process.once("SIGTERM", onSig);

	const createdAt = Date.now();
	const hardWaitDeadline = createdAt + (timeoutSeconds + 120) * 1000;

	try {
		while (!interrupted && Date.now() < hardWaitDeadline) {
			const current = await store.getTask(task.id);
			if (!current) {
				throw new BusError("task_not_found", `offload task #${task.id} disappeared`);
			}

			if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
				const res = extractOffloadResult(current);
				if (res?.stdout_tail && options.onStdout) options.onStdout(res.stdout_tail);
				if (res?.stderr_tail && options.onStderr) options.onStderr(res.stderr_tail);
				const exitCode =
					res && typeof res.exit_code === "number"
						? res.exit_code
						: current.status === "completed"
							? 0
							: current.status === "cancelled"
								? 130
								: 1;
				return {
					taskId: task.id,
					exitCode,
					async: false,
					fallbackLocal: false,
					result: res,
					warnings: captured.warnings,
				};
			}

			// Race-free `--fallback-local`: atomically claim the open task before running locally so
			// no remote node can double-execute it in the same millisecond.
			if (fallbackLocal && current.status === "open" && Date.now() - createdAt >= queueTimeoutMs) {
				let localLock = null;
				try {
					localLock = await store.claimTask(options.me, { id: task.id, leaseSeconds: 60 });
				} catch (err) {
					if (
						err instanceof BusError &&
						(err.code === "task_already_claimed" ||
							err.code === "invalid_state" ||
							err.code === "validation_error" ||
							err.code === "claim_lost" ||
							err.code === "task_not_found")
					) {
						localLock = null;
					} else {
						throw err;
					}
				}
				if (localLock) {
					await store.cancelTask(task.id, options.me);
					const localCode = await runLocalCompute(
						options.argv!,
						options.cwd,
						options.onStdout,
						options.onStderr,
					);
					return {
						taskId: task.id,
						exitCode: localCode,
						async: false,
						fallbackLocal: true,
						warnings: captured.warnings,
					};
				}
				// Another node claimed it right at the deadline — keep waiting on the remote node!
			}

			await sleep(pollMs);
		}
		if (interrupted) {
			return {
				taskId: task.id,
				exitCode: 130,
				async: false,
				fallbackLocal: false,
				warnings: captured.warnings,
			};
		}
		throw new BusError("validation_error", `timed out waiting for offload task #${task.id}`);
	} finally {
		process.off("SIGINT", onSig);
		process.off("SIGTERM", onSig);
	}
}
