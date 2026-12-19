/**
 * Lock-free, per-message spool directories for hook-based harnesses (`agy`, `claude`).
 *
 * Layout: `<baseDir>/<bucket>/<safeSessionId>/<zeroPaddedMsgId>.json`
 *
 * Writers atomically create one file per message (`tmp -> rename`, mode 0600).
 * Drainers list the directory, read matching files, and delete ONLY the exact
 * filenames they consumed — preventing read-modify-write + `rmSync` races from
 * dropping messages arriving concurrently between hook read and cleanup.
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type SpoolBucket = "steer" | "pending";

export interface SpoolMessage {
	id: number;
	ts: string;
	kind: string;
	from_name: string;
	channel?: string | null;
	direct?: boolean;
	reply_to?: number | null;
	suppress_wake?: boolean;
	trust?: string;
	sig?: string;
	injection_warning?: boolean;
	text: string;
}

export function safeSpoolId(id: string): string {
	return id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
}

export function spoolBucketDir(baseDir: string, bucket: SpoolBucket): string {
	return join(baseDir, bucket);
}

export function spoolSessionDir(baseDir: string, bucket: SpoolBucket, sessionKey: string): string {
	return join(baseDir, bucket, safeSpoolId(sessionKey));
}

function spoolFilename(msgId: number): string {
	const safeNum = Number.isFinite(msgId) && msgId >= 0 ? Math.floor(msgId) : 0;
	return `${String(safeNum).padStart(12, "0")}.json`;
}

/**
 * Atomically write one spool file per message. Safe under concurrent writers and drainers.
 */
export function enqueueSpoolMessages(
	baseDir: string,
	bucket: SpoolBucket,
	sessionKey: string,
	items: readonly SpoolMessage[],
	maxItems = 50,
): void {
	if (items.length === 0) return;
	const dir = spoolSessionDir(baseDir, bucket, sessionKey);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const item of items) {
		const target = join(dir, spoolFilename(item.id));
		const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(item)}\n`, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(tmp, 0o600);
		} catch {
			// best effort
		}
		renameSync(tmp, target);
	}
	// Best-effort cap oldest spool files so an abandoned session never accumulates unbounded files
	if (maxItems > 0) {
		try {
			const files = readdirSync(dir)
				.filter((f) => f.endsWith(".json"))
				.sort();
			if (files.length > maxItems) {
				for (const stale of files.slice(0, files.length - maxItems)) {
					rmSync(join(dir, stale), { force: true });
				}
			}
		} catch {
			// best effort
		}
	}
}

/**
 * Remove a specific message id from a spool bucket (e.g. after push wakeup succeeds).
 */
export function removeSpoolMessage(
	baseDir: string,
	bucket: SpoolBucket,
	sessionKey: string,
	msgId: number,
): void {
	const dir = spoolSessionDir(baseDir, bucket, sessionKey);
	const target = join(dir, spoolFilename(msgId));
	try {
		rmSync(target, { force: true });
	} catch {
		// ignore
	}
	cleanupEmptySpoolDir(baseDir, bucket, dir);
}

/**
 * Fast-path check (zero JSON parsing, zero DB I/O) for whether any spool message exists.
 */
export function hasSpoolMessages(baseDir: string, bucket: SpoolBucket, sessionKey?: string): boolean {
	const targetDir = sessionKey ? spoolSessionDir(baseDir, bucket, sessionKey) : spoolBucketDir(baseDir, bucket);
	if (!existsSync(targetDir)) return false;
	try {
		const entries = readdirSync(targetDir);
		if (sessionKey) {
			return entries.some((f) => f.endsWith(".json"));
		}
		for (const sub of entries) {
			const subPath = join(targetDir, sub);
			try {
				if (readdirSync(subPath).some((f) => f.endsWith(".json"))) return true;
			} catch {
				// ignore non-dir or vanished dir
			}
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Drain matching messages from a session spool directory, deleting ONLY the exact files read.
 * Returns messages sorted ascending by id.
 */
export function drainSpoolMessages(
	baseDir: string,
	bucket: SpoolBucket,
	sessionKey: string,
	predicate?: (item: SpoolMessage) => boolean,
): SpoolMessage[] {
	const dir = spoolSessionDir(baseDir, bucket, sessionKey);
	if (!existsSync(dir)) return [];
	let files: string[];
	try {
		files = readdirSync(dir)
			.filter((f) => f.endsWith(".json"))
			.sort();
	} catch {
		return [];
	}
	if (files.length === 0) {
		cleanupEmptySpoolDir(baseDir, bucket, dir);
		return [];
	}

	const drained: SpoolMessage[] = [];
	const seen = new Set<number>();
	for (const file of files) {
		const fullPath = join(dir, file);
		let parsed: SpoolMessage | null = null;
		try {
			parsed = JSON.parse(readFileSync(fullPath, "utf8")) as SpoolMessage;
		} catch {
			// Skip vanished or unreadable file; remove corrupted zero-byte/invalid JSON safely
			try {
				rmSync(fullPath, { force: true });
			} catch {
				// ignore
			}
			continue;
		}
		if (!parsed || typeof parsed.id !== "number") {
			try {
				rmSync(fullPath, { force: true });
			} catch {
				// ignore
			}
			continue;
		}
		if (predicate && !predicate(parsed)) continue;
		try {
			// Delete only this exact file; concurrent new files remain untouched
			rmSync(fullPath, { force: true });
		} catch {
			// ignore if already removed by a racing drainer
		}
		if (!seen.has(parsed.id)) {
			seen.add(parsed.id);
			drained.push(parsed);
		}
	}
	cleanupEmptySpoolDir(baseDir, bucket, dir);
	return drained.sort((a, b) => a.id - b.id);
}

function cleanupEmptySpoolDir(baseDir: string, bucket: SpoolBucket, sessionDir: string): void {
	try {
		if (readdirSync(sessionDir).length === 0) {
			rmdirSync(sessionDir);
		}
	} catch {
		// ignore non-empty or already removed
	}
	const bucketDir = spoolBucketDir(baseDir, bucket);
	try {
		if (readdirSync(bucketDir).length === 0) {
			rmdirSync(bucketDir);
		}
	} catch {
		// ignore non-empty or already removed
	}
}
