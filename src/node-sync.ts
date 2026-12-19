/**
 * Git workspace capture, bare-mirror mutex, hardened worktree reconstruction,
 * slot-scoped build caches, and opt-in Tailscale rsync for `peer-bus node` / `peer-bus offload`.
 *
 * All worker git commands run with:
 *   `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.symlinks=false`
 * to eliminate repo-config / hook-based RCE during checkout and patch application.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	CEILING_MAX_ATTACH_BYTES,
	isSensitiveAttachmentPath,
} from "./attachments.ts";
import { detectGitContext } from "./context.ts";
import {
	MAX_UNTRACKED_FILES,
	MAX_UNTRACKED_SINGLE_FILE_BYTES,
	isSafeRelativeRepoPath,
	normalizeRepoSlug,
	validateTailscaleSource,
	validateUnifiedPatch,
	validateUntrackedManifest,
	type UntrackedFileEntry,
} from "./node-policy.ts";
import type { OffloadSyncMode, OffloadWorkspaceSpec } from "./node-spec.ts";
import { scanTextForSecrets } from "./security.ts";
import { BusError, type AttachmentMeta } from "./store/types.ts";

export const SAFE_GIT_ARGS: readonly string[] = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.symlinks=false",
];

const repoMutexes = new Map<string, Promise<void>>();

/**
 * In-process async mutex keyed by bare mirror path + cross-process atomic lockdir
 * (`mkdirSync`) with stale PID reclamation so concurrent slots never race on git refs.
 */
export async function withRepoMirrorLock<T>(
	mirrorDir: string,
	fn: () => Promise<T> | T,
	options: { timeoutMs?: number } = {},
): Promise<T> {
	const key = resolve(mirrorDir);
	const prev = repoMutexes.get(key) ?? Promise.resolve();
	let releaseInProc!: () => void;
	const gate = new Promise<void>((r) => {
		releaseInProc = r;
	});
	const next = prev.then(() => gate);
	repoMutexes.set(key, next);
	await prev;

	const lockDir = `${key}.lock`;
	const pidFile = join(lockDir, "pid");
	const timeoutMs = options.timeoutMs ?? 30_000;
	const deadline = Date.now() + timeoutMs;
	let acquiredDisk = false;

	try {
		mkdirSync(dirname(lockDir), { recursive: true, mode: 0o700 });
		while (!acquiredDisk) {
			try {
				mkdirSync(lockDir, { mode: 0o700 });
				writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
				acquiredDisk = true;
			} catch {
				// Check stale PID owner
				let stale = false;
				try {
					const rawPid = readFileSync(pidFile, "utf8").trim();
					const owner = Number(rawPid);
					if (Number.isInteger(owner) && owner > 0) {
						try {
							process.kill(owner, 0);
						} catch {
							stale = true;
						}
					} else if (Date.now() - lstatSync(lockDir).mtimeMs > 60_000) {
						stale = true;
					}
				} catch {
					try {
						if (Date.now() - lstatSync(lockDir).mtimeMs > 5_000) stale = true;
					} catch {
						// disappeared concurrently
					}
				}
				if (stale) {
					try {
						rmSync(lockDir, { recursive: true, force: true });
					} catch {
						// ignore race
					}
					continue;
				}
				if (Date.now() >= deadline) {
					throw new BusError("validation_error", `timed out acquiring git mirror lock for '${mirrorDir}'`);
				}
				await new Promise((r) => setTimeout(r, 40));
			}
		}
		return await fn();
	} finally {
		if (acquiredDisk) {
			try {
				rmSync(lockDir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		}
		releaseInProc();
		if (repoMutexes.get(key) === next) repoMutexes.delete(key);
	}
}

function runGit(
	args: string[],
	options: { cwd?: string; safe?: boolean; timeoutMs?: number; input?: Buffer | string } = {},
): { ok: boolean; stdout: string; stderr: string; stdoutBuf: Buffer } {
	const fullArgs = options.safe ? [...SAFE_GIT_ARGS, ...args] : args;
	const res = spawnSync("git", fullArgs, {
		cwd: options.cwd,
		input: options.input,
		timeout: options.timeoutMs ?? 60_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	const stdoutBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
	const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? "");
	return {
		ok: res.status === 0 && !res.error,
		stdout: stdoutBuf.toString("utf8"),
		stderr: stderr || res.error?.message || "",
		stdoutBuf,
	};
}

function sha256Hex(buf: Buffer | string): string {
	return createHash("sha256").update(buf).digest("hex");
}

function makeAttachment(name: string, mime: string, buf: Buffer): AttachmentMeta {
	if (buf.length > CEILING_MAX_ATTACH_BYTES) {
		throw new BusError(
			"validation_error",
			`offload artifact '${name}' is ${buf.length} bytes (exceeds 1 MB ceiling) — push your branch first or pass --sync tailscale-rsync`,
		);
	}
	return {
		name,
		mime,
		size: buf.length,
		sha256: sha256Hex(buf),
		inline: true,
		data_base64: buf.toString("base64"),
	};
}

export interface CapturedWorkspace {
	workspaceSpec: OffloadWorkspaceSpec;
	attachments: AttachmentMeta[];
	warnings: string[];
	gitRoot: string | null;
}

export interface CaptureWorkspaceOptions {
	syncMode?: OffloadSyncMode;
	repoOverride?: string;
	baseRefOverride?: string;
	cloneUrlOverride?: string;
	tailscaleSource?: string;
	allowSensitive?: boolean;
	maxBytes?: number;
}

/**
 * Capture the local git repository state cleanly without requiring `git push`:
 *   1. `commits.bundle` (`git bundle create` for unpushed commits since merge-base)
 *   2. `tracked.patch` (`git diff --binary HEAD`)
 *   3. `untracked.json` (non-ignored untracked text files, filtered through denylist + secret scanner)
 */
export function captureWorkspaceArtifacts(
	cwd: string,
	options: CaptureWorkspaceOptions = {},
): CapturedWorkspace {
	const syncMode = options.syncMode ?? "git-bundle";
	if (syncMode === "none") {
		return {
			workspaceSpec: { sync_mode: "none" },
			attachments: [],
			warnings: [],
			gitRoot: null,
		};
	}

	const gitCtx = detectGitContext(cwd);
	const topRes = runGit(["rev-parse", "--show-toplevel"], { cwd });
	const gitRoot = topRes.ok ? topRes.stdout.trim() : gitCtx.rootDir;
	if (!gitRoot) {
		throw new BusError("validation_error", `cannot capture git workspace: '${cwd}' is not inside a git repository (use --sync none for repo-less commands)`);
	}

	const originUrlRes = runGit(["config", "--get", "remote.origin.url"], { cwd: gitRoot });
	const cloneUrl = options.cloneUrlOverride?.trim() || (originUrlRes.ok ? originUrlRes.stdout.trim() : undefined);
	const repoSlug = normalizeRepoSlug(options.repoOverride || gitCtx.repo || gitRoot.split(/[/\\]/).pop() || "repo");

	if (syncMode === "tailscale-rsync") {
		if (!options.tailscaleSource) {
			throw new BusError("validation_error", "tailscale-rsync sync requires tailscaleSource ('[user@]host:/abs/path')");
		}
		return {
			workspaceSpec: {
				sync_mode: "tailscale-rsync",
				repo: repoSlug,
				tailscale_source: options.tailscaleSource,
			},
			attachments: [],
			warnings: [],
			gitRoot,
		};
	}

	const headRes = runGit(["rev-parse", "HEAD"], { cwd: gitRoot });
	if (!headRes.ok || !headRes.stdout.trim()) {
		throw new BusError("validation_error", "git repository has no commits yet (HEAD cannot be resolved)");
	}
	const headSha = headRes.stdout.trim();

	// Find remote-reachable merge base so we only bundle unpushed local commits
	let baseRef = options.baseRefOverride?.trim() || "";
	if (!baseRef) {
		for (const candidate of ["@{upstream}", "origin/HEAD", "origin/main", "origin/master"]) {
			const mb = runGit(["merge-base", "HEAD", candidate], { cwd: gitRoot });
			if (mb.ok && mb.stdout.trim()) {
				baseRef = mb.stdout.trim();
				break;
			}
		}
	}
	if (!baseRef) baseRef = headSha;

	const maxBytes = Math.min(CEILING_MAX_ATTACH_BYTES, options.maxBytes ?? CEILING_MAX_ATTACH_BYTES);
	const attachments: AttachmentMeta[] = [];
	const warnings: string[] = [];
	let bundleSha: string | undefined;
	let trackedPatchSha: string | undefined;
	let untrackedSha: string | undefined;

	if (syncMode === "git-bundle") {
		// 1. Unpushed commits bundle
		if (baseRef !== headSha) {
			const tmpDir = mkdtempSync(join(tmpdir(), "peer-bus-bundle-"));
			const bundlePath = join(tmpDir, "commits.bundle");
			try {
				const bRes = runGit(["bundle", "create", bundlePath, `${baseRef}..HEAD`], { cwd: gitRoot });
				if (!bRes.ok) {
					throw new BusError("validation_error", `git bundle create failed: ${bRes.stderr.trim()}`);
				}
				const buf = readFileSync(bundlePath);
				if (buf.length > maxBytes) {
					throw new BusError(
						"validation_error",
						`commits.bundle is ${buf.length} bytes (exceeds ${maxBytes} bytes) — push your branch first or pass --sync tailscale-rsync`,
					);
				}
				const att = makeAttachment("commits.bundle", "application/octet-stream", buf);
				bundleSha = att.sha256;
				attachments.push(att);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		}

		// 2. Dirty tracked diff
		const diffRes = runGit(["diff", "--binary", "HEAD"], { cwd: gitRoot });
		if (!diffRes.ok) {
			throw new BusError("validation_error", `git diff HEAD failed: ${diffRes.stderr.trim()}`);
		}
		if (diffRes.stdoutBuf.length > 0) {
			const patchText = diffRes.stdoutBuf.toString("utf8");
			const patchCheck = validateUnifiedPatch(patchText);
			if (!patchCheck.ok) {
				throw new BusError("validation_error", `dirty tracked diff rejected: ${patchCheck.reason}`);
			}
			if (!options.allowSensitive) {
				const secretHits = scanTextForSecrets(patchText);
				if (secretHits.length > 0) {
					throw new BusError(
						"sensitive_attachment_blocked",
						`inline secret (${secretHits.join(", ")}) detected in dirty git diff; remove credentials before offloading`,
					);
				}
			}
			if (diffRes.stdoutBuf.length > maxBytes) {
				throw new BusError(
					"validation_error",
					`tracked.patch is ${diffRes.stdoutBuf.length} bytes (exceeds ${maxBytes} bytes) — commit & push or pass --sync tailscale-rsync`,
				);
			}
			const att = makeAttachment("tracked.patch", "text/x-diff", diffRes.stdoutBuf);
			trackedPatchSha = att.sha256;
			attachments.push(att);
		}

		// 3. Untracked non-ignored files
		const lsRes = runGit(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: gitRoot });
		if (lsRes.ok && lsRes.stdout.length > 0) {
			const rawPaths = lsRes.stdout.split("\0").filter(Boolean);
			const manifest: UntrackedFileEntry[] = [];
			let totalManifestBytes = 0;

			for (const relPath of rawPaths) {
				if (manifest.length >= MAX_UNTRACKED_FILES) {
					warnings.push(`untracked file limit (${MAX_UNTRACKED_FILES}) reached; remaining files skipped`);
					break;
				}
				const safeCheck = isSafeRelativeRepoPath(relPath);
				if (!safeCheck.ok) {
					warnings.push(`skipped untracked '${relPath}': ${safeCheck.reason}`);
					continue;
				}
				const fullPath = join(gitRoot, safeCheck.normalized);
				let lst;
				try {
					lst = lstatSync(fullPath);
				} catch {
					continue;
				}
				if (lst.isSymbolicLink() || !lst.isFile()) {
					warnings.push(`skipped non-regular untracked '${safeCheck.normalized}'`);
					continue;
				}
				if (isSensitiveAttachmentPath(safeCheck.normalized)) {
					warnings.push(`skipped sensitive untracked '${safeCheck.normalized}'`);
					continue;
				}
				if (lst.size > MAX_UNTRACKED_SINGLE_FILE_BYTES) {
					warnings.push(`skipped oversized untracked '${safeCheck.normalized}' (${lst.size} bytes > 256 KB)`);
					continue;
				}
				const buf = readFileSync(fullPath);
				if (buf.includes(0)) {
					warnings.push(`skipped binary untracked '${safeCheck.normalized}'`);
					continue;
				}
				const text = buf.toString("utf8");
				if (!options.allowSensitive) {
					const secretHits = scanTextForSecrets(text);
					if (secretHits.length > 0) {
						throw new BusError(
							"sensitive_attachment_blocked",
							`inline secret (${secretHits.join(", ")}) detected in untracked file '${safeCheck.normalized}'`,
						);
					}
				}
				totalManifestBytes += buf.length;
				if (totalManifestBytes > maxBytes) {
					throw new BusError(
						"validation_error",
						`untracked files total size exceeds ${maxBytes} bytes — commit & push or pass --sync tailscale-rsync`,
					);
				}
				const isExec = (lst.mode & 0o111) !== 0;
				manifest.push({
					path: safeCheck.normalized,
					content: text,
					mode: isExec ? "0755" : "0644",
					sha256: sha256Hex(text),
				});
			}

			if (manifest.length > 0) {
				const jsonBuf = Buffer.from(JSON.stringify(manifest), "utf8");
				if (jsonBuf.length > maxBytes) {
					throw new BusError(
						"validation_error",
						`untracked.json is ${jsonBuf.length} bytes (exceeds ${maxBytes} bytes) — commit & push or pass --sync tailscale-rsync`,
					);
				}
				const att = makeAttachment("untracked.json", "application/json", jsonBuf);
				untrackedSha = att.sha256;
				attachments.push(att);
			}
		}
	}

	const workspaceSpec: OffloadWorkspaceSpec = {
		sync_mode: syncMode,
		repo: repoSlug,
		...(cloneUrl ? { clone_url: cloneUrl } : {}),
		base_ref: baseRef,
		head_sha: headSha,
		...(bundleSha ? { bundle_sha256: bundleSha } : {}),
		...(trackedPatchSha ? { tracked_patch_sha256: trackedPatchSha } : {}),
		...(untrackedSha ? { untracked_sha256: untrackedSha } : {}),
	};

	return { workspaceSpec, attachments, warnings, gitRoot };
}

export function safeMirrorDirName(repoSlug: string): string {
	return `${normalizeRepoSlug(repoSlug).replace(/[^a-z0-9._-]/g, "__")}.git`;
}

export interface DownloadedWorkspaceArtifacts {
	bundle?: Buffer;
	trackedPatch?: Buffer;
	untrackedJson?: Buffer;
}

export interface PrepareWorkspaceOptions {
	/** Optional local repo roots (e.g. `~/code`) to seed bare mirrors without network fetch. */
	localRepoSeeds?: Record<string, string>;
	/** Optional branch name to create in the worktree (used by `agent` mode). */
	checkoutBranch?: string;
	/** Tailscale rsync allowlist (only used when sync_mode === "tailscale-rsync"). */
	allowTailscaleHosts?: readonly string[];
	/** Allow writing sensitive files in untracked manifest (default false). */
	allowSensitive?: boolean;
}

export interface PreparedWorkspace {
	workDir: string;
	mirrorDir: string | null;
	baseSha: string | null;
}

function writeFileNoFollow(filePath: string, content: string, modeNum: number): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const flags =
		fsConstants.O_WRONLY |
		fsConstants.O_CREAT |
		fsConstants.O_TRUNC |
		(typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
	const fd = openSync(filePath, flags, modeNum);
	try {
		writeFileSync(fd, content, "utf8");
	} finally {
		closeSync(fd);
	}
	try {
		chmodSync(filePath, modeNum);
	} catch {
		// best effort
	}
}

export function buildTailscaleRsyncArgs(
	source: string,
	destDir: string,
	allowHosts: readonly string[],
): string[] {
	const check = validateTailscaleSource(source, allowHosts);
	if (!check.ok) throw new BusError("permission_denied", check.reason);
	if (!destDir || destDir.startsWith("-") || destDir.includes("\x00")) {
		throw new BusError("validation_error", "invalid rsync destination directory");
	}
	const cleanSrc = check.remotePath.endsWith("/") ? `${check.userHost}:${check.remotePath}` : `${check.userHost}:${check.remotePath}/`;
	const cleanDest = destDir.endsWith("/") ? destDir : `${destDir}/`;
	return [
		"-az",
		"--delete",
		"--rsh=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
		"--exclude=.git/",
		"--exclude=.env",
		"--exclude=.env.*",
		"--exclude=postgres.env",
		"--exclude=*.pem",
		"--exclude=*.key",
		"--exclude=credentials.json",
		"--filter=:- .gitignore",
		cleanSrc,
		cleanDest,
	];
}

/**
 * Reconstruct an isolated worker workspace from a signed `OffloadWorkspaceSpec` + verified artifacts.
 */
export async function prepareWorkerWorkspace(
	worktreeDir: string,
	mirrorCacheDir: string,
	wsSpec: OffloadWorkspaceSpec,
	artifacts: DownloadedWorkspaceArtifacts = {},
	options: PrepareWorkspaceOptions = {},
): Promise<PreparedWorkspace> {
	if (wsSpec.sync_mode === "none") {
		mkdirSync(worktreeDir, { recursive: true, mode: 0o700 });
		return { workDir: worktreeDir, mirrorDir: null, baseSha: null };
	}

	if (wsSpec.sync_mode === "tailscale-rsync") {
		if (!wsSpec.tailscale_source) {
			throw new BusError("validation_error", "tailscale-rsync requires tailscale_source");
		}
		mkdirSync(worktreeDir, { recursive: true, mode: 0o700 });
		const args = buildTailscaleRsyncArgs(wsSpec.tailscale_source, worktreeDir, options.allowTailscaleHosts ?? []);
		const res = spawnSync("rsync", args, { encoding: "utf8", timeout: 120_000 });
		if (res.status !== 0) {
			throw new BusError("validation_error", `tailscale rsync failed: ${(res.stderr || res.error?.message || "").trim()}`);
		}
		return { workDir: worktreeDir, mirrorDir: null, baseSha: null };
	}

	// Verify artifact SHA-256 hashes BEFORE touching git or disk
	if (wsSpec.bundle_sha256) {
		if (!artifacts.bundle) throw new BusError("validation_error", "missing commits.bundle artifact");
		if (sha256Hex(artifacts.bundle) !== wsSpec.bundle_sha256) {
			throw new BusError("validation_error", "commits.bundle SHA-256 mismatch against signed spec");
		}
	}
	if (wsSpec.tracked_patch_sha256) {
		if (!artifacts.trackedPatch) throw new BusError("validation_error", "missing tracked.patch artifact");
		if (sha256Hex(artifacts.trackedPatch) !== wsSpec.tracked_patch_sha256) {
			throw new BusError("validation_error", "tracked.patch SHA-256 mismatch against signed spec");
		}
	}
	if (wsSpec.untracked_sha256) {
		if (!artifacts.untrackedJson) throw new BusError("validation_error", "missing untracked.json artifact");
		if (sha256Hex(artifacts.untrackedJson) !== wsSpec.untracked_sha256) {
			throw new BusError("validation_error", "untracked.json SHA-256 mismatch against signed spec");
		}
	}

	if (!wsSpec.repo) throw new BusError("validation_error", "workspace.repo is required");
	const normRepo = normalizeRepoSlug(wsSpec.repo);
	mkdirSync(mirrorCacheDir, { recursive: true, mode: 0o700 });
	const mirrorDir = join(mirrorCacheDir, safeMirrorDirName(normRepo));
	const baseRef = wsSpec.base_ref?.trim() || "HEAD";

	await withRepoMirrorLock(mirrorDir, async () => {
		if (!existsSync(mirrorDir)) {
			const seed = options.localRepoSeeds?.[normRepo] ?? wsSpec.clone_url;
			if (!seed) {
				throw new BusError("validation_error", `no local seed or clone_url available for repo '${normRepo}'`);
			}
			const cloneRes = runGit(["clone", "--bare", "--no-tags", seed, mirrorDir], { safe: true, timeoutMs: 120_000 });
			if (!cloneRes.ok) {
				throw new BusError("validation_error", `bare clone failed for '${normRepo}': ${cloneRes.stderr.trim()}`);
			}
		}
		// Ensure base_ref commit exists in mirror
		const hasCommit = runGit(["cat-file", "-e", `${baseRef}^{commit}`], { cwd: mirrorDir, safe: true });
		if (!hasCommit.ok) {
			const fetchTarget = options.localRepoSeeds?.[normRepo] ?? "origin";
			const fetchRes = runGit(["fetch", "--no-tags", fetchTarget, baseRef], {
				cwd: mirrorDir,
				safe: true,
				timeoutMs: 120_000,
			});
			if (!fetchRes.ok) {
				// Fallback fetch all refs from origin/seed
				const fetchAll = runGit(["fetch", "--no-tags", fetchTarget, "+refs/heads/*:refs/heads/*"], {
					cwd: mirrorDir,
					safe: true,
					timeoutMs: 120_000,
				});
				if (!fetchAll.ok) {
					throw new BusError("validation_error", `failed to fetch '${baseRef}' into mirror: ${fetchRes.stderr.trim()}`);
				}
			}
		}

		// Clean any pre-existing target directory
		if (existsSync(worktreeDir)) rmSync(worktreeDir, { recursive: true, force: true });
		mkdirSync(dirname(worktreeDir), { recursive: true, mode: 0o700 });
		const wtRes = runGit(["worktree", "add", "--detach", worktreeDir, baseRef], { cwd: mirrorDir, safe: true });
		if (!wtRes.ok) {
			throw new BusError("validation_error", `git worktree add failed: ${wtRes.stderr.trim()}`);
		}
	});

	// Apply unpushed commits bundle if provided
	if (artifacts.bundle) {
		const tmpDir = mkdtempSync(join(tmpdir(), "peer-bus-unbundle-"));
		const bundleFile = join(tmpDir, "commits.bundle");
		try {
			writeFileSync(bundleFile, artifacts.bundle, { mode: 0o600 });
			const fetchRes = runGit(["fetch", bundleFile, "HEAD"], { cwd: worktreeDir, safe: true });
			if (!fetchRes.ok) {
				throw new BusError("validation_error", `git fetch bundle failed: ${fetchRes.stderr.trim()}`);
			}
			const coRes = runGit(["checkout", "--detach", "FETCH_HEAD"], { cwd: worktreeDir, safe: true });
			if (!coRes.ok) {
				throw new BusError("validation_error", `git checkout FETCH_HEAD failed: ${coRes.stderr.trim()}`);
			}
			if (wsSpec.head_sha) {
				const actualHead = runGit(["rev-parse", "HEAD"], { cwd: worktreeDir, safe: true }).stdout.trim();
				if (actualHead !== wsSpec.head_sha) {
					throw new BusError(
						"validation_error",
						`unbundled HEAD '${actualHead}' does not match expected head_sha '${wsSpec.head_sha}'`,
					);
				}
			}
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	// Optionally create a named feature branch for agent mode
	if (options.checkoutBranch) {
		const brRes = runGit(["checkout", "-B", options.checkoutBranch], { cwd: worktreeDir, safe: true });
		if (!brRes.ok) {
			throw new BusError("validation_error", `git checkout -B '${options.checkoutBranch}' failed: ${brRes.stderr.trim()}`);
		}
	}

	// Validate & apply tracked dirty patch
	if (artifacts.trackedPatch && artifacts.trackedPatch.length > 0) {
		const patchText = artifacts.trackedPatch.toString("utf8");
		const check = validateUnifiedPatch(patchText);
		if (!check.ok) {
			throw new BusError("validation_error", `refusing unsafe tracked.patch: ${check.reason}`);
		}
		const checkApply = runGit(["apply", "--check"], { cwd: worktreeDir, safe: true, input: artifacts.trackedPatch });
		if (!checkApply.ok) {
			throw new BusError("validation_error", `git apply --check failed: ${checkApply.stderr.trim()}`);
		}
		const applyRes = runGit(["apply"], { cwd: worktreeDir, safe: true, input: artifacts.trackedPatch });
		if (!applyRes.ok) {
			throw new BusError("validation_error", `git apply failed: ${applyRes.stderr.trim()}`);
		}
	}

	// Validate & materialize untracked files
	if (artifacts.untrackedJson && artifacts.untrackedJson.length > 0) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(artifacts.untrackedJson.toString("utf8"));
		} catch {
			throw new BusError("validation_error", "invalid untracked.json payload");
		}
		const check = validateUntrackedManifest(parsed, { allowSensitive: options.allowSensitive });
		if (!check.ok) {
			throw new BusError("validation_error", `refusing unsafe untracked.json: ${check.reason}`);
		}
		for (const entry of check.entries) {
			const dest = join(worktreeDir, entry.path);
			writeFileNoFollow(dest, entry.content, entry.mode === "0755" ? 0o755 : 0o644);
		}
	}

	const finalBase = runGit(["rev-parse", "HEAD"], { cwd: worktreeDir, safe: true });
	return {
		workDir: worktreeDir,
		mirrorDir,
		baseSha: finalBase.ok ? finalBase.stdout.trim() : null,
	};
}

export async function cleanupWorkerWorkspace(worktreeDir: string, mirrorDir: string | null): Promise<void> {
	if (mirrorDir && existsSync(mirrorDir)) {
		try {
			await withRepoMirrorLock(mirrorDir, () => {
				runGit(["worktree", "remove", "--force", worktreeDir], { cwd: mirrorDir, safe: true });
				runGit(["worktree", "prune"], { cwd: mirrorDir, safe: true });
			});
		} catch {
			// fall through to rmSync
		}
	}
	try {
		rmSync(worktreeDir, { recursive: true, force: true });
	} catch {
		// best effort
	}
}

/**
 * Clean up orphaned `node-work/task-*` directories left behind after a hard crash or reboot.
 */
export async function sweepOrphanedWorktrees(nodeWorkDir: string, mirrorCacheDir: string): Promise<number> {
	let removed = 0;
	if (existsSync(nodeWorkDir)) {
		try {
			for (const entry of readdirSync(nodeWorkDir)) {
				if (!entry.startsWith("task-")) continue;
				const full = join(nodeWorkDir, entry);
				rmSync(full, { recursive: true, force: true });
				removed++;
			}
		} catch {
			// best effort
		}
	}
	if (existsSync(mirrorCacheDir)) {
		try {
			for (const entry of readdirSync(mirrorCacheDir)) {
				if (!entry.endsWith(".git")) continue;
				const mirrorDir = join(mirrorCacheDir, entry);
				await withRepoMirrorLock(mirrorDir, () => {
					runGit(["worktree", "prune"], { cwd: mirrorDir, safe: true });
				});
			}
		} catch {
			// best effort
		}
	}
	return removed;
}

/**
 * Compute slot-scoped write build cache env (prevents `.cargo-lock` serialization across
 * parallel slots) alongside host-shared read-mostly download caches.
 */
export function slotCacheEnv(nodeCacheDir: string, slot: number, repoSlug?: string | null): Record<string, string> {
	const safeRepo = repoSlug ? normalizeRepoSlug(repoSlug).replace(/[^a-z0-9._-]/g, "_") : "default";
	const slotTargetDir = join(nodeCacheDir, `slot-${slot}`, safeRepo, "cargo-target");
	const cargoHome = join(nodeCacheDir, "shared", "cargo-home");
	const bunCache = join(nodeCacheDir, "shared", "bun-cache");
	const uvCache = join(nodeCacheDir, "shared", "uv-cache");
	const npmCache = join(nodeCacheDir, "shared", "npm-cache");
	const goModCache = join(nodeCacheDir, "shared", "gomodcache");
	for (const d of [slotTargetDir, cargoHome, bunCache, uvCache, npmCache, goModCache]) {
		mkdirSync(d, { recursive: true, mode: 0o700 });
	}
	return {
		CARGO_TARGET_DIR: slotTargetDir,
		CARGO_HOME: cargoHome,
		BUN_INSTALL_CACHE_DIR: bunCache,
		UV_CACHE_DIR: uvCache,
		npm_config_cache: npmCache,
		GOMODCACHE: goModCache,
	};
}
