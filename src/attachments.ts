/**
 * Bounded, symlink-safe message attachment helpers for peer-bus.
 *
 * Security invariants:
 *   - Max 4 attachments per message.
 *   - Default cap 256 KB (`PEER_BUS_MAX_ATTACH_BYTES`, hard ceiling 1 MB).
 *   - TOCTOU-safe size checks both BEFORE reading (`stat.size`) and AFTER reading (`buf.length`).
 *   - Regular files only (rejects directories, FIFOs, sockets, devices).
 *   - Sensitive-file denylist evaluated against BOTH the supplied path and `realpathSync()`.
 *   - MCP rejects symlinks outright and never overrides the sensitive-file denylist.
 *   - Basenames sanitized strictly to strip path separators, `..`, quotes, and control chars.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { BusError, type AttachmentMeta } from "./store/types.ts";

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const DEFAULT_MAX_ATTACH_BYTES = 262_144; // 256 KB
export const CEILING_MAX_ATTACH_BYTES = 1_048_576; // 1 MB
export const MAX_PREVIEW_UTF8_BYTES = 16_384; // 16 KB
export const MAX_ATTACHMENT_NAME_CHARS = 120;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface AttachmentInput {
	path?: string;
	text?: string;
	name?: string;
	mime?: string;
}

export interface AttachmentLoadOptions {
	/** CLI allows symlinks (still checked via realpathSync against denylist); MCP forbids symlinks outright. */
	allowSymlinks?: boolean;
	/** CLI `--allow-sensitive` overrides denylist ONLY (never size or regular-file limits); MCP always false. */
	allowSensitive?: boolean;
	/** Explicit byte cap override (still clamped to CEILING_MAX_ATTACH_BYTES). */
	maxBytes?: number;
	env?: NodeJS.ProcessEnv;
}

const EXTENSION_MIMES: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	svg: "image/svg+xml",
	html: "text/html",
	htm: "text/html",
	txt: "text/plain",
	md: "text/markdown",
	markdown: "text/markdown",
	json: "application/json",
	log: "text/plain",
	diff: "text/x-diff",
	patch: "text/x-diff",
	ts: "text/typescript",
	tsx: "text/typescript",
	js: "text/javascript",
	mjs: "text/javascript",
	cjs: "text/javascript",
	jsx: "text/javascript",
	pdf: "application/pdf",
};

export function resolveMaxAttachBytes(override?: number, env: NodeJS.ProcessEnv = process.env): number {
	const raw = override ?? (env.PEER_BUS_MAX_ATTACH_BYTES ? Number(env.PEER_BUS_MAX_ATTACH_BYTES) : DEFAULT_MAX_ATTACH_BYTES);
	if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_ATTACH_BYTES;
	return Math.min(CEILING_MAX_ATTACH_BYTES, Math.max(1, Math.floor(raw)));
}

export function sanitizeAttachmentName(raw: string, fallback = "attachment.bin"): string {
	const leaf = String(raw ?? "")
		.split(/[/\\]/)
		.pop() ?? "";
	let cleaned = leaf
		.replace(/[\x00-\x1f\x7f"']/g, "")
		.replace(/\.\.+/g, ".")
		.replace(/\s+/g, " ")
		.trim();
	// Strip leading/trailing dots that could hide dotfiles or turn into `.`
	cleaned = cleaned.replace(/^\.+/, "").replace(/\.+$/, "");
	if (!cleaned) cleaned = fallback;
	if (cleaned.length > MAX_ATTACHMENT_NAME_CHARS) {
		const dot = cleaned.lastIndexOf(".");
		if (dot > 0 && cleaned.length - dot <= 16) {
			const ext = cleaned.slice(dot);
			cleaned = cleaned.slice(0, MAX_ATTACHMENT_NAME_CHARS - ext.length) + ext;
		} else {
			cleaned = cleaned.slice(0, MAX_ATTACHMENT_NAME_CHARS);
		}
	}
	return cleaned;
}

export function guessMimeFromName(name: string): string {
	const dot = name.lastIndexOf(".");
	if (dot > 0 && dot < name.length - 1) {
		const ext = name.slice(dot + 1).toLowerCase();
		if (ext in EXTENSION_MIMES) return EXTENSION_MIMES[ext]!;
	}
	return "application/octet-stream";
}

function normalizeMime(raw: string | undefined, fallbackName: string): string {
	if (!raw || !raw.trim()) return guessMimeFromName(fallbackName);
	const clean = raw.trim().toLowerCase().split(";")[0]!.trim();
	if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(clean)) {
		return guessMimeFromName(fallbackName);
	}
	return clean;
}

/**
 * Case-insensitive sensitive-file denylist evaluated on both supplied path and realpathSync().
 */
export function isSensitiveAttachmentPath(filePath: string): boolean {
	const normalized = String(filePath ?? "").replace(/\\/g, "/").toLowerCase();
	if (/(^|\/)\.aws\/credentials$/.test(normalized)) return true;
	const base = normalized.split("/").pop() ?? "";
	if (!base) return false;
	if (base === ".env" || base.startsWith(".env.") || base === ".envrc") return true;
	if (base === "postgres.env" || base === "credentials.json" || base === ".npmrc" || base === ".netrc") return true;
	if (base === "id_rsa" || base.startsWith("id_rsa.") || base === "id_ed25519" || base.startsWith("id_ed25519.")) {
		return true;
	}
	if (base.startsWith("secrets.")) return true;
	if (/\.(pem|key|p8|p12|pfx)$/.test(base)) return true;
	return false;
}

export function loadAttachmentFromFile(filePath: string, options: AttachmentLoadOptions = {}): AttachmentMeta {
	const trimmed = String(filePath ?? "").trim();
	if (!trimmed) throw new BusError("validation_error", "attachment path cannot be empty");
	const maxBytes = resolveMaxAttachBytes(options.maxBytes, options.env);
	const allowSymlinks = Boolean(options.allowSymlinks);
	const allowSensitive = Boolean(options.allowSensitive);

	let lst;
	try {
		lst = lstatSync(trimmed);
	} catch (error) {
		throw new BusError(
			"validation_error",
			`cannot stat attachment '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (lst.isSymbolicLink() && !allowSymlinks) {
		throw new BusError(
			"sensitive_attachment_blocked",
			`refusing symlink attachment '${trimmed}' (symlinks are blocked in MCP/agent mode)`,
		);
	}

	let real: string;
	try {
		real = realpathSync(trimmed);
	} catch (error) {
		throw new BusError(
			"validation_error",
			`cannot resolve attachment '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (!allowSensitive && (isSensitiveAttachmentPath(trimmed) || isSensitiveAttachmentPath(real))) {
		throw new BusError(
			"sensitive_attachment_blocked",
			`refusing sensitive file attachment '${trimmed}' (matches credential/secret denylist)`,
		);
	}

	let st;
	try {
		st = statSync(real);
	} catch (error) {
		throw new BusError(
			"validation_error",
			`cannot stat resolved attachment '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (!st.isFile()) {
		throw new BusError("validation_error", `attachment '${trimmed}' is not a regular file`);
	}

	// Pre-stat size check (TOCTOU guard 1/2)
	if (st.size > maxBytes) {
		throw new BusError(
			"validation_error",
			`attachment '${trimmed}' (${st.size} bytes) exceeds limit of ${maxBytes} bytes`,
		);
	}

	const buf = readFileSync(real);

	// Post-read size check (TOCTOU guard 2/2)
	if (buf.length > maxBytes) {
		throw new BusError(
			"validation_error",
			`attachment '${trimmed}' (${buf.length} bytes after read) exceeds limit of ${maxBytes} bytes`,
		);
	}

	const name = sanitizeAttachmentName(trimmed);
	const mime = guessMimeFromName(name);
	const sha256 = createHash("sha256").update(buf).digest("hex");
	return {
		name,
		mime,
		size: buf.length,
		sha256,
		inline: true,
		data_base64: buf.toString("base64"),
	};
}

export function loadAttachmentFromText(
	text: string,
	name?: string,
	mime?: string,
	options: AttachmentLoadOptions = {},
): AttachmentMeta {
	if (typeof text !== "string") {
		throw new BusError("validation_error", "inline attachment text must be a string");
	}
	const maxBytes = resolveMaxAttachBytes(options.maxBytes, options.env);
	const buf = Buffer.from(text, "utf8");
	if (buf.length > maxBytes) {
		throw new BusError(
			"validation_error",
			`inline text attachment (${buf.length} bytes) exceeds limit of ${maxBytes} bytes`,
		);
	}
	const cleanName = sanitizeAttachmentName(name ?? "snippet.txt", "snippet.txt");
	const cleanMime = normalizeMime(mime, cleanName === "snippet.txt" ? "snippet.txt" : cleanName);
	const resolvedMime = !mime && cleanMime === "application/octet-stream" ? "text/plain" : cleanMime;
	const sha256 = createHash("sha256").update(buf).digest("hex");
	return {
		name: cleanName,
		mime: resolvedMime,
		size: buf.length,
		sha256,
		inline: true,
		data_base64: buf.toString("base64"),
	};
}

export function prepareAttachments(
	inputs: readonly AttachmentInput[],
	options: AttachmentLoadOptions = {},
): AttachmentMeta[] {
	if (!Array.isArray(inputs)) {
		throw new BusError("validation_error", "attachments must be an array");
	}
	if (inputs.length > MAX_ATTACHMENTS_PER_MESSAGE) {
		throw new BusError(
			"validation_error",
			`too many attachments (${inputs.length}; max ${MAX_ATTACHMENTS_PER_MESSAGE} per message)`,
		);
	}
	const prepared: AttachmentMeta[] = [];
	for (const item of inputs) {
		if (!item || typeof item !== "object") {
			throw new BusError("validation_error", "each attachment entry must be an object");
		}
		const hasPath = typeof item.path === "string" && item.path.trim().length > 0;
		const hasText = typeof item.text === "string";
		if (hasPath === hasText) {
			throw new BusError("validation_error", "each attachment must specify exactly one of 'path' or 'text'");
		}
		if (hasPath) {
			const meta = loadAttachmentFromFile(item.path!, options);
			if (item.name) meta.name = sanitizeAttachmentName(item.name, meta.name);
			if (item.mime) meta.mime = normalizeMime(item.mime, meta.name);
			prepared.push(meta);
		} else {
			prepared.push(loadAttachmentFromText(item.text!, item.name, item.mime, options));
		}
	}
	return prepared;
}

export function validateAttachmentMetaList(raw: unknown, maxBytes = CEILING_MAX_ATTACH_BYTES): AttachmentMeta[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new BusError("validation_error", "attachments must be an array");
	if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
		throw new BusError(
			"validation_error",
			`too many attachments (${raw.length}; max ${MAX_ATTACHMENTS_PER_MESSAGE} per message)`,
		);
	}
	const ceiling = Math.min(CEILING_MAX_ATTACH_BYTES, Math.max(1, maxBytes));
	const out: AttachmentMeta[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") {
			throw new BusError("validation_error", "invalid attachment metadata");
		}
		const rec = item as Partial<AttachmentMeta>;
		const name = sanitizeAttachmentName(rec.name ?? "attachment.bin");
		const mime = normalizeMime(rec.mime, name);
		if (typeof rec.data_base64 === "string") {
			const buf = Buffer.from(rec.data_base64, "base64");
			if (buf.length > ceiling) {
				throw new BusError("validation_error", `attachment '${name}' (${buf.length} bytes) exceeds ${ceiling} byte limit`);
			}
			const sha256 = createHash("sha256").update(buf).digest("hex");
			if (rec.sha256 && rec.sha256 !== sha256) {
				throw new BusError("validation_error", `attachment '${name}' sha256 mismatch`);
			}
			out.push({
				name,
				mime,
				size: buf.length,
				sha256,
				inline: true,
				data_base64: buf.toString("base64"),
			});
		} else if (typeof rec.blob_ref === "string") {
			if (!SHA256_HEX_RE.test(rec.blob_ref)) {
				throw new BusError("validation_error", `invalid attachment blob_ref '${rec.blob_ref}'`);
			}
			const size = Number(rec.size ?? 0);
			if (!Number.isInteger(size) || size < 0 || size > ceiling) {
				throw new BusError("validation_error", `invalid attachment size for '${name}'`);
			}
			const sha256 = rec.sha256 && SHA256_HEX_RE.test(rec.sha256) ? rec.sha256 : rec.blob_ref;
			out.push({
				name,
				mime,
				size,
				sha256,
				inline: true,
				blob_ref: rec.blob_ref,
			});
		} else {
			throw new BusError("validation_error", `attachment '${name}' missing data_base64 or blob_ref`);
		}
	}
	return out;
}

export function extractAttachmentsFromMeta(meta: Record<string, unknown> | undefined | null): AttachmentMeta[] {
	if (!meta || !Array.isArray(meta.attachments)) return [];
	const out: AttachmentMeta[] = [];
	for (const item of meta.attachments) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Partial<AttachmentMeta>;
		if (typeof rec.name !== "string" || typeof rec.mime !== "string" || typeof rec.sha256 !== "string") continue;
		out.push({
			name: sanitizeAttachmentName(rec.name),
			mime: rec.mime,
			size: Number(rec.size ?? 0),
			sha256: rec.sha256,
			inline: true,
			...(typeof rec.data_base64 === "string" ? { data_base64: rec.data_base64 } : {}),
			...(typeof rec.blob_ref === "string" ? { blob_ref: rec.blob_ref } : {}),
		});
	}
	return out;
}

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatAttachmentSummary(attachments: readonly AttachmentMeta[]): string {
	const items = attachments.map(
		(att, idx) => `#${idx} ${att.name} (${formatByteSize(att.size)}, ${att.mime})`,
	);
	return `[attachments: ${items.join(", ")}]`;
}

export function isTextPreviewMime(mime: string): boolean {
	const m = mime.toLowerCase();
	return m.startsWith("text/") || m === "application/json" || m.endsWith("+json");
}

export function formatAttachmentPreview(
	att: AttachmentMeta,
	data: Buffer,
	messageId: number,
	index: number,
): string {
	const header = `attachment #${index} on message #${messageId}: ${att.name} (${formatByteSize(att.size)}, ${att.mime}, sha256=${att.sha256.slice(0, 12)})`;
	if (!isTextPreviewMime(att.mime)) {
		return `${header}\n(binary payload — extract locally with: peer-bus attach ${messageId} ${index} --out ${att.name})`;
	}
	const truncated = data.length > MAX_PREVIEW_UTF8_BYTES;
	const slice = truncated ? data.subarray(0, MAX_PREVIEW_UTF8_BYTES) : data;
	const text = slice.toString("utf8");
	return truncated
		? `${header}\n\n${text}\n\n[truncated at ${MAX_PREVIEW_UTF8_BYTES} bytes of ${data.length}; run \`peer-bus attach ${messageId} ${index} --out ${att.name}\` for full file]`
		: `${header}\n\n${text}`;
}
