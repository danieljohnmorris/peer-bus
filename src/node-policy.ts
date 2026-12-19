/**
 * Deny-by-default execution policy, patch/path validators, env scrubbing, and
 * output secret redaction for `peer-bus node`.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { CEILING_MAX_ATTACH_BYTES, isSensitiveAttachmentPath } from "./attachments.ts";
import type { OffloadAgentHarness, OffloadMode, OffloadSpecV1 } from "./node-spec.ts";
import { INLINE_SECRET_PATTERNS, scanTextForInjection, scanTextForSecrets } from "./security.ts";

export const BLOCKED_SHELL_BINARIES = new Set([
	"sh",
	"bash",
	"zsh",
	"fish",
	"dash",
	"ksh",
	"csh",
	"tcsh",
	"ash",
	"cmd",
	"cmd.exe",
	"powershell",
	"pwsh",
	"eval",
	"exec",
	"env",
	"xargs",
	"nohup",
	"sudo",
	"su",
	"doas",
	"osascript",
]);

export const PROTECTED_BRANCH_RE = /^(?:main|master|production|prod|release\/.+)$/i;

export const MAX_UNTRACKED_FILES = 200;
export const MAX_UNTRACKED_SINGLE_FILE_BYTES = 262_144; // 256 KB

const SCRUBBED_ALWAYS_KEYS = new Set([
	"PEER_BUS_URL",
	"OMP_PEER_BUS_URL",
	"DATABASE_URL",
	"NEON_URL",
	"PEER_BUS_NODE_SECRET",
	"PEER_BUS_UI_TOKEN",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"NPM_TOKEN",
	"NPM_CONFIG__AUTHTOKEN",
	"STRIPE_API_KEY",
	"STRIPE_SECRET_KEY",
	"SLACK_TOKEN",
	"SLACK_BOT_TOKEN",
	"ANTIGRAVITY_CSRF_TOKEN",
	"ANTIGRAVITY_LS_ADDRESS",
]);

const SCRUBBED_COMPUTE_ONLY_KEYS = new Set([
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENROUTER_API_KEY",
	"DEEPSEEK_API_KEY",
]);

export interface NodeExecutionPolicy {
	allowModes: readonly OffloadMode[];
	allowCmd: readonly string[];
	allowAgents: readonly OffloadAgentHarness[];
	allowRepos: readonly string[];
	dangerouslyAllowAnyCmd?: boolean;
	allowDefaultBranch?: boolean;
	allowTailscaleRsync?: boolean;
	allowTailscaleHosts?: readonly string[];
	blockInjectedPrompts?: boolean;
}

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

export interface UntrackedFileEntry {
	path: string;
	content: string;
	mode: "0644" | "0755";
	sha256: string;
}

export function normalizeRepoSlug(raw: string): string {
	return raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
}

export function isValidRepoSlug(raw: string): boolean {
	const clean = normalizeRepoSlug(raw);
	if (!clean || clean.length > 200) return false;
	if (/\s|\x00/.test(clean)) return false;
	const parts = clean.split("/");
	if (parts.some((p) => !p || p === "." || p === ".." || !/^[a-z0-9._-]+$/.test(p))) return false;
	return true;
}

function globToRegExp(pattern: string): RegExp {
	const escaped = pattern
		.trim()
		.toLowerCase()
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

export function matchesRepoPattern(repo: string, patterns: readonly string[]): boolean {
	if (!isValidRepoSlug(repo) || patterns.length === 0) return false;
	const norm = normalizeRepoSlug(repo);
	for (const pat of patterns) {
		const cleanPat = pat.trim().replace(/\.git$/i, "");
		if (!cleanPat) continue;
		if (cleanPat === "*") return true;
		if (globToRegExp(cleanPat).test(norm)) return true;
	}
	return false;
}

export function isProtectedBranchName(branch: string): boolean {
	const clean = branch.trim().replace(/^refs\/heads\//i, "");
	return !clean || PROTECTED_BRANCH_RE.test(clean);
}

export function isValidGitBranchName(branch: string): boolean {
	const clean = branch.trim();
	if (!clean || clean.length > 160) return false;
	if (clean.startsWith("-") || clean.startsWith("/") || clean.endsWith("/") || clean.endsWith(".")) return false;
	if (clean.includes("..") || clean.includes("@{") || /[\x00-\x1f\x7f ~^:?*[\]\\]/.test(clean)) return false;
	return true;
}

export function isSafeRelativeRepoPath(rawPath: string): { ok: true; normalized: string } | { ok: false; reason: string } {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		return { ok: false, reason: "empty path" };
	}
	if (/[\x00-\x1f\x7f]/.test(rawPath)) {
		return { ok: false, reason: "path contains control characters" };
	}
	const slashNorm = rawPath.replace(/\\/g, "/");
	if (slashNorm.startsWith("/") || /^[A-Za-z]:/.test(slashNorm)) {
		return { ok: false, reason: `absolute path forbidden: '${rawPath}'` };
	}
	const parts = slashNorm.split("/").filter((p) => p.length > 0);
	if (parts.length === 0) return { ok: false, reason: "empty path" };
	for (const seg of parts) {
		if (seg === "." || seg === "..") {
			return { ok: false, reason: `path traversal forbidden: '${rawPath}'` };
		}
		if (seg.toLowerCase() === ".git" || seg.toLowerCase() === ".gitmodules") {
			return { ok: false, reason: `git metadata path forbidden: '${rawPath}'` };
		}
	}
	const normalized = parts.join("/");
	if (isSensitiveAttachmentPath(normalized)) {
		return { ok: false, reason: `sensitive file path blocked: '${normalized}'` };
	}
	return { ok: true, normalized };
}

/**
 * Validate a Tailscale rsync source (`[user@]host:/abs/path`) against strict allowlists.
 */
export function validateTailscaleSource(
	source: string,
	allowHosts: readonly string[],
): { ok: true; userHost: string; host: string; remotePath: string } | { ok: false; reason: string } {
	const trimmed = source.trim();
	if (!trimmed || /[\x00-\x1f\x7f\s;&|`$<>\\'"(){}]/.test(trimmed)) {
		return { ok: false, reason: "invalid tailscale_source characters" };
	}
	const colonIdx = trimmed.indexOf(":");
	if (colonIdx <= 0) return { ok: false, reason: "tailscale_source must be '[user@]host:/abs/path'" };
	const userHost = trimmed.slice(0, colonIdx);
	const remotePath = trimmed.slice(colonIdx + 1);
	if (userHost.startsWith("-") || !/^(?:[a-zA-Z0-9._-]+@)?[a-zA-Z0-9.-]+$/.test(userHost)) {
		return { ok: false, reason: `invalid tailscale host '${userHost}'` };
	}
	const host = userHost.includes("@") ? userHost.slice(userHost.indexOf("@") + 1) : userHost;
	if (!remotePath.startsWith("/") || remotePath.includes("..") || remotePath.startsWith("-")) {
		return { ok: false, reason: `invalid tailscale remote path '${remotePath}'` };
	}
	const allowed = allowHosts.some((pat) => pat.trim() === "*" || globToRegExp(pat).test(host));
	if (!allowed) {
		return { ok: false, reason: `tailscale host '${host}' is not in --allow-tailscale-host` };
	}
	return { ok: true, userHost, host, remotePath };
}

export function evaluateOffloadPolicy(spec: OffloadSpecV1, policy: NodeExecutionPolicy): PolicyDecision {
	if (!policy.allowModes.includes(spec.mode)) {
		return { allowed: false, reason: `mode '${spec.mode}' is not enabled on this node` };
	}

	// Workspace policy
	if (spec.workspace.sync_mode !== "none") {
		if (!spec.workspace.repo || !isValidRepoSlug(spec.workspace.repo)) {
			return { allowed: false, reason: `invalid or missing workspace.repo '${String(spec.workspace.repo ?? "")}'` };
		}
		if (!matchesRepoPattern(spec.workspace.repo, policy.allowRepos)) {
			return { allowed: false, reason: `repo '${spec.workspace.repo}' is not in node allowRepos` };
		}
	}
	if (spec.workspace.sync_mode === "tailscale-rsync") {
		if (!policy.allowTailscaleRsync) {
			return { allowed: false, reason: "tailscale-rsync sync is disabled on this node" };
		}
		if (!spec.workspace.tailscale_source) {
			return { allowed: false, reason: "tailscale-rsync requires workspace.tailscale_source" };
		}
		const tsCheck = validateTailscaleSource(spec.workspace.tailscale_source, policy.allowTailscaleHosts ?? []);
		if (!tsCheck.ok) return { allowed: false, reason: tsCheck.reason };
	}

	if (spec.mode === "compute") {
		const argv = spec.argv ?? [];
		if (argv.length === 0) return { allowed: false, reason: "empty argv" };
		for (const arg of argv) {
			if (typeof arg !== "string" || arg.includes("\x00")) {
				return { allowed: false, reason: "argv contains invalid or NUL-byte argument" };
			}
		}
		const binName = basename(argv[0]!).toLowerCase();
		if (!binName) return { allowed: false, reason: "empty command binary" };
		if (!policy.dangerouslyAllowAnyCmd) {
			if (BLOCKED_SHELL_BINARIES.has(binName)) {
				return {
					allowed: false,
					reason: `shell/wrapper binary '${binName}' is blocked (pass argv directly without a shell)`,
				};
			}
			const allowedBins = new Set(policy.allowCmd.map((c) => basename(c.trim()).toLowerCase()).filter(Boolean));
			if (!allowedBins.has(binName)) {
				return { allowed: false, reason: `command '${binName}' is not in node --allow-cmd allowlist` };
			}
		}
		return { allowed: true };
	}

	// agent mode
	if (!spec.harness || !policy.allowAgents.includes(spec.harness)) {
		return { allowed: false, reason: `agent harness '${String(spec.harness ?? "")}' is not in --allow-agents` };
	}
	const prompt = spec.prompt?.trim() ?? "";
	if (!prompt) return { allowed: false, reason: "agent prompt cannot be empty" };
	if (policy.blockInjectedPrompts) {
		const inj = scanTextForInjection(prompt);
		if (inj.flagged) {
			return { allowed: false, reason: `agent prompt blocked by injection scanner (${inj.findings.join(", ")})` };
		}
	}
	if (spec.push_branch) {
		if (!isValidGitBranchName(spec.push_branch)) {
			return { allowed: false, reason: `invalid push_branch '${spec.push_branch}'` };
		}
		if (!policy.allowDefaultBranch && isProtectedBranchName(spec.push_branch)) {
			return { allowed: false, reason: `push_branch '${spec.push_branch}' is protected (set --allow-default-branch to override)` };
		}
	}
	return { allowed: true };
}

function stripGitDiffPrefix(raw: string): string {
	let s = raw.trim();
	// Strip surrounding quotes if git quoted a path
	if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
		s = s.slice(1, -1);
	}
	// Strip optional timestamp tab suffix on --- / +++ lines
	const tabIdx = s.indexOf("\t");
	if (tabIdx !== -1) s = s.slice(0, tabIdx);
	if (s === "/dev/null") return "/dev/null";
	if (s.startsWith("a/") || s.startsWith("b/")) return s.slice(2);
	return s;
}

/**
 * Inspect unified git diff headers before `git apply` to block symlink creation (`120000`),
 * `.git/` / `.gitmodules` writes, path traversal (`..`), absolute paths, and sensitive files.
 */
export function validateUnifiedPatch(patchText: string): { ok: true; files: string[] } | { ok: false; reason: string } {
	if (!patchText) return { ok: true, files: [] };
	if (patchText.includes("\x00")) {
		return { ok: false, reason: "patch contains NUL byte" };
	}
	const files = new Set<string>();
	const lines = patchText.split(/\r?\n/);
	for (const line of lines) {
		if (/^(?:old|new|new file|deleted file) mode\s+120000\b/.test(line)) {
			return { ok: false, reason: "symlink file mode 120000 is forbidden in offloaded patches" };
		}
		if (line.startsWith("diff --git ")) {
			const rest = line.slice("diff --git ".length).trim();
			// Handle quoted or unquoted `a/<p1> b/<p2>`
			const m = /^(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))$/.exec(rest);
			if (!m) return { ok: false, reason: `malformed diff header: '${line.slice(0, 120)}'` };
			for (const candidate of [m[1] ?? m[2]!, m[3] ?? m[4]!]) {
				const stripped = stripGitDiffPrefix(candidate);
				if (stripped === "/dev/null") continue;
				const check = isSafeRelativeRepoPath(stripped);
				if (!check.ok) return check;
				files.add(check.normalized);
			}
			continue;
		}
		for (const prefix of ["--- ", "+++ ", "rename from ", "rename to ", "copy from ", "copy to "]) {
			if (!line.startsWith(prefix)) continue;
			const stripped = stripGitDiffPrefix(line.slice(prefix.length));
			if (stripped === "/dev/null") break;
			const check = isSafeRelativeRepoPath(stripped);
			if (!check.ok) return check;
			files.add(check.normalized);
			break;
		}
	}
	return { ok: true, files: [...files] };
}

export function validateUntrackedManifest(
	raw: unknown,
	options: { allowSensitive?: boolean } = {},
): { ok: true; entries: UntrackedFileEntry[] } | { ok: false; reason: string } {
	if (!Array.isArray(raw)) {
		return { ok: false, reason: "untracked manifest must be an array" };
	}
	if (raw.length > MAX_UNTRACKED_FILES) {
		return { ok: false, reason: `untracked manifest exceeds ${MAX_UNTRACKED_FILES} files` };
	}
	const entries: UntrackedFileEntry[] = [];
	const seen = new Set<string>();
	let totalBytes = 0;
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { ok: false, reason: "untracked entry must be an object" };
		}
		const e = item as Record<string, unknown>;
		if (typeof e.path !== "string" || typeof e.content !== "string" || typeof e.sha256 !== "string") {
			return { ok: false, reason: "untracked entry requires path, content, and sha256 strings" };
		}
		const pathCheck = isSafeRelativeRepoPath(e.path);
		if (!pathCheck.ok) return pathCheck;
		if (seen.has(pathCheck.normalized)) {
			return { ok: false, reason: `duplicate untracked file path '${pathCheck.normalized}'` };
		}
		seen.add(pathCheck.normalized);

		const mode = e.mode === "0755" ? "0755" : "0644";
		const byteLen = Buffer.byteLength(e.content, "utf8");
		if (byteLen > MAX_UNTRACKED_SINGLE_FILE_BYTES) {
			return { ok: false, reason: `untracked file '${pathCheck.normalized}' exceeds 256 KB` };
		}
		totalBytes += byteLen;
		if (totalBytes > CEILING_MAX_ATTACH_BYTES) {
			return { ok: false, reason: "untracked manifest total size exceeds 1 MB" };
		}
		const actualSha = createHash("sha256").update(e.content, "utf8").digest("hex");
		if (actualSha !== e.sha256.trim().toLowerCase()) {
			return { ok: false, reason: `SHA-256 mismatch for untracked file '${pathCheck.normalized}'` };
		}
		if (!options.allowSensitive) {
			const secrets = scanTextForSecrets(e.content);
			if (secrets.length > 0) {
				return {
					ok: false,
					reason: `inline secret (${secrets.join(", ")}) detected in untracked file '${pathCheck.normalized}'`,
				};
			}
		}
		entries.push({ path: pathCheck.normalized, content: e.content, mode, sha256: actualSha });
	}
	return { ok: true, entries };
}

/**
 * Redact inline secrets from captured stdout/stderr/logs before persisting onto the bus.
 * Reuses `INLINE_SECRET_PATTERNS` from `src/security.ts` as the single source of truth.
 */
export function redactSecrets(text: string): { text: string; count: number } {
	if (!text) return { text: "", count: 0 };
	let out = text;
	let count = 0;
	for (const pat of INLINE_SECRET_PATTERNS) {
		const flags = pat.re.flags.includes("g") ? pat.re.flags : `${pat.re.flags}g`;
		const globalRe = new RegExp(pat.re.source, flags);
		out = out.replace(globalRe, () => {
			count++;
			return `[REDACTED:${pat.name}]`;
		});
	}
	return { text: out, count };
}

export interface ScrubChildEnvOptions {
	mode: OffloadMode;
	taskId: number;
	nodeHost: string;
	offloadDepth: number;
	extraEnv?: Record<string, string>;
}

/**
 * Build a scrubbed environment for offloaded jobs (never leaks bus DB URLs, node HMAC
 * secrets, or host cloud credentials into offloaded commands).
 */
export function scrubChildEnv(
	baseEnv: NodeJS.ProcessEnv,
	options: ScrubChildEnvOptions,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, val] of Object.entries(baseEnv)) {
		if (val === undefined) continue;
		const upper = key.toUpperCase();
		if (SCRUBBED_ALWAYS_KEYS.has(upper)) continue;
		if (options.mode === "compute" && SCRUBBED_COMPUTE_ONLY_KEYS.has(upper)) continue;
		out[key] = val;
	}
	if (options.extraEnv) {
		for (const [k, v] of Object.entries(options.extraEnv)) {
			out[k] = v;
		}
	}
	out.PEER_BUS_OFFLOAD_TASK_ID = String(options.taskId);
	out.PEER_BUS_OFFLOAD_NODE = options.nodeHost;
	out.PEER_BUS_OFFLOAD_DEPTH = String(options.offloadDepth);
	return out;
}
