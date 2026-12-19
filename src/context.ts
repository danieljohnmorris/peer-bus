/**
 * Zero-dependency agent environment context detection & output token budgeting.
 *
 * - Detects git repo slug & branch purely via filesystem reads (handles both standard
 *   `.git/` directories and git worktrees; zero subprocess spawns, <0.3ms).
 * - Captures Rex terminal pane metadata (`$REX_BLOCK`, `$REX_SESSION`) when present.
 * - Enforces bounded response budgets with SHA-256 content digests so single tool calls
 *   never dump hundreds of kilobytes into an agent's context window.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface GitContext {
	repo: string | null;
	branch: string | null;
	rootDir: string | null;
}

const DEFAULT_MAX_OUTPUT_BYTES = 16_384;
const MIN_OUTPUT_BYTES = 1024;
const MAX_OUTPUT_BYTES = 262_144;

function parseOriginSlug(configText: string): string | null {
	const remoteMatch = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(configText);
	if (!remoteMatch) return null;
	const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(remoteMatch[1]!);
	if (!urlMatch) return null;
	const raw = urlMatch[1]!.trim().replace(/\.git$/i, "");
	// Handle git@github.com:org/repo or https://github.com/org/repo
	const sshMatch = /:([^/]+\/[^/]+)$/.exec(raw);
	if (sshMatch) return sshMatch[1]!;
	const httpsMatch = /\/([^/]+\/[^/]+)$/.exec(raw);
	if (httpsMatch) return httpsMatch[1]!;
	return basename(raw) || null;
}

/**
 * Resolve git repo slug, branch name, and repo root from `cwd` without spawning `git`.
 * Works for both normal repositories and linked git worktrees (`.git` file with `gitdir:`).
 */
export function detectGitContext(cwd?: string | null): GitContext {
	if (!cwd || !cwd.trim()) return { repo: null, branch: null, rootDir: null };
	let dir: string;
	try {
		dir = resolve(cwd);
	} catch {
		return { repo: null, branch: null, rootDir: null };
	}

	for (let depth = 0; depth < 32; depth++) {
		const gitEntry = join(dir, ".git");
		if (existsSync(gitEntry)) {
			try {
				const st = statSync(gitEntry);
				let gitDir = gitEntry;
				let commonDir = gitEntry;
				if (st.isFile()) {
					const raw = readFileSync(gitEntry, "utf8");
					const match = /^gitdir:\s*(.+)$/m.exec(raw);
					if (match) {
						const target = match[1]!.trim();
						gitDir = isAbsolute(target) ? target : resolve(dir, target);
						const commonFile = join(gitDir, "commondir");
						if (existsSync(commonFile)) {
							const relCommon = readFileSync(commonFile, "utf8").trim();
							commonDir = isAbsolute(relCommon) ? relCommon : resolve(gitDir, relCommon);
						} else {
							commonDir = gitDir;
						}
					}
				}

				let branch: string | null = null;
				const headFile = join(gitDir, "HEAD");
				if (existsSync(headFile)) {
					const head = readFileSync(headFile, "utf8").trim();
					if (head.startsWith("ref:")) {
						const ref = head.slice(4).trim();
						branch = ref.replace(/^refs\/heads\//, "") || null;
					} else if (/^[0-9a-f]{7,40}$/i.test(head)) {
						branch = head.slice(0, 8);
					}
				}

				let repo: string | null = null;
				const configFile = join(commonDir, "config");
				if (existsSync(configFile)) {
					repo = parseOriginSlug(readFileSync(configFile, "utf8"));
				}
				if (!repo) repo = basename(dir) || null;
				return { repo, branch, rootDir: dir };
			} catch {
				return { repo: basename(dir) || null, branch: null, rootDir: dir };
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	return { repo: null, branch: null, rootDir: null };
}

/**
 * Build compact non-empty environment metadata for `sessions.meta` (git repo/branch + Rex pane).
 */
export function detectEnvironmentMeta(
	cwd?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
	const meta: Record<string, unknown> = {};
	const git = detectGitContext(cwd);
	if (git.repo) meta.repo = git.repo;
	if (git.branch) meta.branch = git.branch;
	const rexBlock = env.REX_BLOCK?.trim();
	if (rexBlock) meta.rex_block = rexBlock;
	const rexSession = env.REX_SESSION?.trim();
	if (rexSession) meta.rex_session = rexSession;
	return meta;
}

export function resolveOutputBudgetBytes(override?: number): number {
	const raw = override ?? Number(process.env.PEER_BUS_MAX_OUTPUT_BYTES ?? DEFAULT_MAX_OUTPUT_BYTES);
	if (!Number.isFinite(raw)) return DEFAULT_MAX_OUTPUT_BYTES;
	return Math.min(MAX_OUTPUT_BYTES, Math.max(MIN_OUTPUT_BYTES, Math.floor(raw)));
}

/**
 * Cap verbose tool output to a deterministic byte budget with a SHA-256 content digest
 * so a single `peer_receive` or `peer_tasks list` call never blows up agent context.
 */
export function budgetOutput(
	text: string,
	options: { maxBytes?: number; hint?: string } = {},
): string {
	const maxBytes = resolveOutputBudgetBytes(options.maxBytes);
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= maxBytes) return text;

	const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
	const hint = options.hint ?? "narrow with channel/labels/search/limit or fetch by id";
	const footer = `\n… [truncated: showed <=${maxBytes}/${totalBytes} bytes, digest=sha256:${digest}; ${hint}]`;
	const footerBytes = Buffer.byteLength(footer, "utf8");
	const allowed = Math.max(256, maxBytes - footerBytes);

	// Slice safely on UTF-8 byte boundary, preferring a clean newline break
	const buf = Buffer.from(text, "utf8");
	let sliced = buf.subarray(0, allowed).toString("utf8");
	// Strip trailing replacement character if a multi-byte char was split
	sliced = sliced.replace(/\uFFFD+$/, "");
	const lastNewline = sliced.lastIndexOf("\n");
	if (lastNewline > sliced.length * 0.5) {
		sliced = sliced.slice(0, lastNewline);
	}
	return `${sliced}${footer}`;
}
