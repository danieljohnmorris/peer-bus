/**
 * Advisory file / workspace path reservation leases for peer-bus.
 *
 * Stored inside `tasks.meta.reservation` so reservations inherit atomic claims,
 * TTL leases, monotonic fencing epochs (`claim_lost`), `LeaseKeeper` auto-renewal,
 * and full 3-backend parity (SQLite, Markdown, Postgres) with 0 new MCP tools.
 *
 * Also maintains a lightweight local cache (`~/.peer-bus/reservations.json`) so
 * `PreToolUse` hooks can warn/block colliding file edits in <2ms with 0 DB calls.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { detectGitContext } from "./context.ts";
import { STATE_DIR } from "./protocol.ts";
import { BusError, isLeaseActive, type TaskRow } from "./store/types.ts";

export const MAX_RESERVATION_PATHS = 32;
export const MAX_RESERVATION_PATH_CHARS = 200;

export interface TaskReservationMeta {
	repo: string;
	paths: string[];
	exclusive: boolean;
}

export interface ReservationConflict {
	task_id: number;
	holder_id: string;
	holder_name: string;
	lease_expires_at: string | null;
	overlapping_paths: string[];
	exclusive: boolean;
}

export interface LocalReservationEntry {
	task_id: number;
	repo: string;
	paths: string[];
	exclusive: boolean;
	holder_id: string;
	holder_name: string;
	expires_at: string | null;
	waiting_human: boolean;
}

export function normalizeRepoKey(raw?: string | null, fallbackCwd?: string | null): string {
	const explicit = raw?.trim();
	if (explicit) return explicit.toLowerCase();
	const git = detectGitContext(fallbackCwd);
	if (git.repo) return git.repo.toLowerCase();
	if (fallbackCwd?.trim()) return resolve(fallbackCwd).toLowerCase();
	return "default";
}

export function normalizeReservationPath(raw: string): string {
	if (typeof raw !== "string") {
		throw new BusError("validation_error", "reservation path must be a string");
	}
	let cleaned = raw.trim().replace(/\\/g, "/");
	if (!cleaned) {
		throw new BusError("validation_error", "reservation path must not be empty");
	}
	if (cleaned.startsWith("/")) {
		throw new BusError("validation_error", `reservation path '${raw}' must be repo-relative (not absolute)`);
	}
	cleaned = cleaned.replace(/^\.\//, "").replace(/\/+/g, "/");
	const segments = cleaned.split("/").filter((s, idx, arr) => s.length > 0 || idx === arr.length - 1);
	if (segments.some((s) => s === "..")) {
		throw new BusError("validation_error", `reservation path '${raw}' must not contain '..'`);
	}
	if (cleaned.length > MAX_RESERVATION_PATH_CHARS) {
		throw new BusError("validation_error", `reservation path exceeds ${MAX_RESERVATION_PATH_CHARS} characters`);
	}
	// Normalize trailing `/**` to directory prefix `/`
	if (cleaned.endsWith("/**")) {
		cleaned = `${cleaned.slice(0, -3)}/`;
	}
	return cleaned === "./" ? "." : cleaned;
}

export function normalizeReservationPaths(raw?: readonly string[] | null): string[] {
	if (!raw || !Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const norm = normalizeReservationPath(String(item));
		if (!seen.has(norm)) {
			seen.add(norm);
			out.push(norm);
		}
	}
	if (out.length > MAX_RESERVATION_PATHS) {
		throw new BusError("validation_error", `at most ${MAX_RESERVATION_PATHS} reservation paths per task`);
	}
	return out;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				re += ".*";
				i++;
			} else {
				re += "[^/]*";
			}
		} else if (ch === "?") {
			re += "[^/]";
		} else {
			re += escapeRegExp(ch);
		}
	}
	re += "$";
	return new RegExp(re);
}

function isDirPrefix(p: string): boolean {
	return p === "." || p.endsWith("/");
}

function stripTrailingSlash(p: string): string {
	return p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
}

function hasGlob(p: string): boolean {
	return p.includes("*") || p.includes("?");
}

function matchesConcretePath(pattern: string, concretePath: string): boolean {
	if (pattern === "." || pattern === "**" || pattern === "./") return true;
	if (isDirPrefix(pattern)) {
		const base = stripTrailingSlash(pattern);
		return concretePath === base || concretePath.startsWith(`${base}/`);
	}
	if (hasGlob(pattern)) {
		return globToRegex(pattern).test(concretePath);
	}
	return (
		concretePath === pattern ||
		concretePath.startsWith(`${pattern}/`)
	);
}

/**
 * Determine whether two normalized repo-relative reservation patterns can touch the same file.
 * Zero external dependencies: handles exact paths, directory prefixes (`src/auth/`),
 * recursive globs (`src/**`), and single-segment globs (`src/*.ts`).
 */
export function pathsOverlap(aRaw: string, bRaw: string): boolean {
	const a = aRaw.replace(/\/+$/, (m) => (m.length > 0 ? "/" : ""));
	const b = bRaw.replace(/\/+$/, (m) => (m.length > 0 ? "/" : ""));
	if (a === b) return true;
	if (a === "." || b === "." || a === "**" || b === "**") return true;

	const aGlob = hasGlob(a);
	const bGlob = hasGlob(b);

	if (!aGlob && !bGlob) {
		const aBase = stripTrailingSlash(a);
		const bBase = stripTrailingSlash(b);
		return aBase === bBase || aBase.startsWith(`${bBase}/`) || bBase.startsWith(`${aBase}/`);
	}
	if (aGlob && !bGlob) {
		if (matchesConcretePath(a, stripTrailingSlash(b))) return true;
		// Directory `src/` overlaps `src/*.ts` or `src/sub/*.ts`
		if (isDirPrefix(b) && a.startsWith(b)) return true;
		return false;
	}
	if (!aGlob && bGlob) {
		if (matchesConcretePath(b, stripTrailingSlash(a))) return true;
		if (isDirPrefix(a) && b.startsWith(a)) return true;
		return false;
	}

	// Both have globs: compare static directory prefixes before first glob segment
	const aDir = a.includes("/") ? a.slice(0, a.lastIndexOf("/") + 1) : "";
	const bDir = b.includes("/") ? b.slice(0, b.lastIndexOf("/") + 1) : "";
	if (a.includes("**") || b.includes("**")) {
		const aPrefix = a.slice(0, a.indexOf("*"));
		const bPrefix = b.slice(0, b.indexOf("*"));
		return aPrefix.startsWith(bPrefix) || bPrefix.startsWith(aPrefix);
	}
	if (aDir !== bDir) return false;
	// Same directory, single-level globs (e.g. `src/*.ts` vs `src/auth.*` -> can overlap on `src/auth.ts`;
	// `src/*.ts` vs `src/*.md` -> disjoint extensions!)
	const aLeaf = a.slice(aDir.length);
	const bLeaf = b.slice(bDir.length);
	const aExt = /^\*\.([a-z0-9_-]+)$/i.exec(aLeaf);
	const bExt = /^\*\.([a-z0-9_-]+)$/i.exec(bLeaf);
	if (aExt && bExt && aExt[1]!.toLowerCase() !== bExt[1]!.toLowerCase()) return false;
	return true;
}

export function extractTaskReservation(meta: unknown): TaskReservationMeta | null {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
	const raw = (meta as Record<string, unknown>).reservation;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.repo !== "string" || !r.repo.trim() || !Array.isArray(r.paths)) return null;
	const paths = r.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
	if (paths.length === 0) return null;
	return {
		repo: r.repo.trim().toLowerCase(),
		paths,
		exclusive: r.exclusive !== false,
	};
}

export function isTaskReservationActive(task: TaskRow, nowMs = Date.now()): boolean {
	if (task.status === "waiting_human") return Boolean(task.claimed_by_id);
	if (task.status === "claimed") return Boolean(task.claimed_by_id) && isLeaseActive(task, nowMs);
	return false;
}

export function findReservationConflicts(
	tasks: readonly TaskRow[],
	candidate: TaskReservationMeta,
	callerId: string,
	nowMs = Date.now(),
	excludeTaskId?: number,
): ReservationConflict[] {
	const conflicts: ReservationConflict[] = [];
	const targetRepo = candidate.repo.toLowerCase();
	for (const task of tasks) {
		if (excludeTaskId !== undefined && task.id === excludeTaskId) continue;
		if (!isTaskReservationActive(task, nowMs)) continue;
		if (task.claimed_by_id === callerId) continue;
		const existing = extractTaskReservation(task.meta);
		if (!existing) continue;
		if (existing.repo !== targetRepo) continue;
		if (!candidate.exclusive && !existing.exclusive) continue;

		const overlaps: string[] = [];
		for (const cp of candidate.paths) {
			for (const ep of existing.paths) {
				if (pathsOverlap(cp, ep)) {
					if (!overlaps.includes(ep)) overlaps.push(ep);
				}
			}
		}
		if (overlaps.length > 0) {
			conflicts.push({
				task_id: task.id,
				holder_id: task.claimed_by_id!,
				holder_name: task.claimed_by_name ?? task.claimed_by_id!,
				lease_expires_at: task.lease_expires_at,
				overlapping_paths: overlaps,
				exclusive: existing.exclusive,
			});
		}
	}
	return conflicts;
}

export function formatReservationConflictError(conflicts: readonly ReservationConflict[]): string {
	const first = conflicts[0]!;
	const until = first.lease_expires_at ? ` until ${first.lease_expires_at}` : " (waiting_human)";
	return `path reservation conflict with ${first.holder_name} (task #${first.task_id}${until}) on ${first.overlapping_paths.join(", ")}`;
}

/** Build a compact map of `sessionId -> reserved paths[]` for passive display in `peer_sessions`. */
export function buildReservationsBySession(
	tasks: readonly TaskRow[],
	nowMs = Date.now(),
): Record<string, string[]> {
	const bySession: Record<string, string[]> = {};
	for (const task of tasks) {
		if (!isTaskReservationActive(task, nowMs) || !task.claimed_by_id) continue;
		const res = extractTaskReservation(task.meta);
		if (!res) continue;
		const list = bySession[task.claimed_by_id] ?? [];
		for (const p of res.paths) {
			if (!list.includes(p)) list.push(p);
		}
		bySession[task.claimed_by_id] = list;
	}
	return bySession;
}

export function reservationCachePath(stateDir = STATE_DIR): string {
	return join(stateDir, "reservations.json");
}

/** Atomically mirror active reservations to `~/.peer-bus/reservations.json` for `<2ms` hook checks. */
export function syncLocalReservationCache(
	tasks: readonly TaskRow[],
	stateDir = STATE_DIR,
	nowMs = Date.now(),
): void {
	try {
		const entries: LocalReservationEntry[] = [];
		for (const task of tasks) {
			if (!isTaskReservationActive(task, nowMs) || !task.claimed_by_id) continue;
			const res = extractTaskReservation(task.meta);
			if (!res) continue;
			entries.push({
				task_id: task.id,
				repo: res.repo,
				paths: res.paths,
				exclusive: res.exclusive,
				holder_id: task.claimed_by_id,
				holder_name: task.claimed_by_name ?? task.claimed_by_id,
				expires_at: task.lease_expires_at,
				waiting_human: task.status === "waiting_human",
			});
		}
		const filePath = reservationCachePath(stateDir);
		mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
		const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ updated_at: nowMs, entries }, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		try {
			chmodSync(tmp, 0o600);
		} catch {
			// best effort
		}
		renameSync(tmp, filePath);
	} catch {
		// never break store mutations if local cache fails
	}
}

/**
 * Pure zero-DB `<2ms` check used by `PreToolUse` hooks before Edit/Write/MultiEdit/apply_patch.
 */
export function checkLocalReservationCollision(
	targetFilePath: string,
	cwd: string,
	callerSessionId: string,
	stateDir = STATE_DIR,
	nowMs = Date.now(),
): LocalReservationEntry | null {
	const cacheFile = reservationCachePath(stateDir);
	if (!existsSync(cacheFile)) return null;
	let parsed: { updated_at?: number; entries?: LocalReservationEntry[] };
	try {
		parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as { updated_at?: number; entries?: LocalReservationEntry[] };
	} catch {
		return null;
	}
	if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) return null;

	const git = detectGitContext(cwd);
	const repoKey = normalizeRepoKey(git.repo, cwd);
	const baseRoot = git.rootDir ?? resolve(cwd);
	const absTarget = isAbsolute(targetFilePath) ? resolve(targetFilePath) : resolve(cwd, targetFilePath);
	const relRaw = relative(baseRoot, absTarget).replace(/\\/g, "/");
	if (!relRaw || relRaw.startsWith("..")) return null;

	for (const entry of parsed.entries) {
		if (!entry.exclusive) continue;
		if (entry.holder_id === callerSessionId) continue;
		if (!entry.waiting_human && entry.expires_at && Date.parse(entry.expires_at) <= nowMs) continue;
		if (entry.repo !== repoKey && entry.repo !== "default") continue;
		if (entry.paths.some((p) => pathsOverlap(p, relRaw))) {
			return entry;
		}
	}
	return null;
}

/** Extract target file path(s) from Claude Code / Codex Edit/Write/MultiEdit/apply_patch tool inputs. */
export function extractEditedPathsFromToolInput(
	toolName?: string,
	rawToolInput?: unknown,
): string[] {
	if (!toolName || !rawToolInput || typeof rawToolInput !== "object" || Array.isArray(rawToolInput)) return [];
	const toolInput = rawToolInput as Record<string, unknown>;
	const name = toolName.trim().toLowerCase();
	if (!/^(edit|write|multiedit|multi_edit|notebookedit|apply_patch|patch)$/.test(name)) {
		return [];
	}
	const out: string[] = [];
	const add = (val: unknown) => {
		if (typeof val === "string" && val.trim()) out.push(val.trim());
	};
	add(toolInput.file_path);
	add(toolInput.path);
	add(toolInput.notebook_path);
	if (Array.isArray(toolInput.edits)) {
		for (const e of toolInput.edits) {
			if (e && typeof e === "object") add((e as Record<string, unknown>).file_path ?? (e as Record<string, unknown>).path);
		}
	}
	// Parse `*** Update File: path` / `*** Add File: path` / `*** Delete File: path` from Codex `apply_patch`
	const patchText =
		typeof toolInput.patch === "string"
			? toolInput.patch
			: typeof toolInput.input === "string"
				? toolInput.input
				: null;
	if (patchText) {
		for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
			if (m[1]) add(m[1]);
		}
	}
	return [...new Set(out)];
}
