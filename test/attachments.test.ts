import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CEILING_MAX_ATTACH_BYTES,
	DEFAULT_MAX_ATTACH_BYTES,
	isSensitiveAttachmentPath,
	loadAttachmentFromFile,
	prepareAttachments,
	resolveMaxAttachBytes,
	sanitizeAttachmentName,
} from "../src/attachments.ts";
import { createDaemonEngine, type DaemonSocketLike } from "../src/daemon-engine.ts";
import { formatMessage } from "../src/format.ts";
import type { FromDaemon } from "../src/protocol.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	localHost,
	type DbClient,
	type Identity,
} from "../src/store/index.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-attach-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makePeer(id: string, name: string): Identity {
	return { id, name, host: localHost(), agent: "omp", cwd: "/tmp", pid: process.pid };
}

describe("Bounded Message Attachments: guardrails & denylist (FR-24, FR-25)", () => {
	test("enforces 4-file cap, 256 KB default / 1 MB ceiling, regular-file check, and basename sanitization", () => {
		const dir = makeTempDir();
		const okFile = join(dir, "patch.diff");
		writeFileSync(okFile, "diff --git a/a b/a\n+hello\n", "utf8");

		// Default cap & 1 MB ceiling clamping
		expect(resolveMaxAttachBytes(undefined, {})).toBe(DEFAULT_MAX_ATTACH_BYTES);
		expect(resolveMaxAttachBytes(undefined, { PEER_BUS_MAX_ATTACH_BYTES: "524288" })).toBe(524_288);
		expect(resolveMaxAttachBytes(undefined, { PEER_BUS_MAX_ATTACH_BYTES: "99999999" })).toBe(CEILING_MAX_ATTACH_BYTES);

		// Max 4 attachments per message
		const four = prepareAttachments(
			[{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }],
			{ allowSymlinks: false, allowSensitive: false },
		);
		expect(four).toHaveLength(4);
		expect(() =>
			prepareAttachments([{ text: "1" }, { text: "2" }, { text: "3" }, { text: "4" }, { text: "5" }]),
		).toThrow(BusError);

		// Size limit enforced on both files and inline text
		const bigFile = join(dir, "big.txt");
		writeFileSync(bigFile, Buffer.alloc(DEFAULT_MAX_ATTACH_BYTES + 1, 0x41));
		expect(() => loadAttachmentFromFile(bigFile, { allowSymlinks: true })).toThrow(BusError);
		expect(() =>
			prepareAttachments([{ text: "x".repeat(DEFAULT_MAX_ATTACH_BYTES + 1), name: "huge.txt" }]),
		).toThrow(BusError);

		// Rejects non-regular files (directories)
		expect(() => loadAttachmentFromFile(dir, { allowSymlinks: true, allowSensitive: true })).toThrow(BusError);

		// Exactly one of path or text
		expect(() => prepareAttachments([{}])).toThrow(BusError);
		expect(() => prepareAttachments([{ path: okFile, text: "both" }])).toThrow(BusError);

		// Basename sanitization strips traversal, quotes, control chars, caps at 120 chars
		expect(sanitizeAttachmentName("../../etc/evil\"name\n.txt")).toBe("evilname.txt");
		expect(sanitizeAttachmentName("..")).toBe("attachment.bin");
		const longName = sanitizeAttachmentName(`${"a".repeat(200)}.patch`);
		expect(longName.length).toBeLessThanOrEqual(120);
		expect(longName.endsWith(".patch")).toBe(true);
	});

	test("symlink-safe sensitive-file denylist blocks credential patterns and symlinks cleanly", () => {
		const sensitiveNames = [
			".env",
			".env.local",
			".env.production",
			".envrc",
			"postgres.env",
			"server.pem",
			"private.key",
			"AuthKey.p8",
			"cert.p12",
			"cert.pfx",
			"id_rsa",
			"id_rsa.pub",
			"id_ed25519",
			"id_ed25519.pub",
			"/home/u/.aws/credentials",
			"credentials.json",
			".npmrc",
			".netrc",
			"secrets.yaml",
		];
		for (const sample of sensitiveNames) {
			expect(isSensitiveAttachmentPath(sample), `expected denylisted: ${sample}`).toBe(true);
		}
		expect(isSensitiveAttachmentPath("src/app.ts")).toBe(false);
		expect(isSensitiveAttachmentPath("diff.patch")).toBe(false);

		const dir = makeTempDir();
		const envFile = join(dir, ".env");
		writeFileSync(envFile, "SECRET=123\n", "utf8");
		const benignFile = join(dir, "notes.txt");
		writeFileSync(benignFile, "hello notes\n", "utf8");

		// Symlink disguised as harmless filename pointing to `.env`
		const evilLink = join(dir, "innocent.txt");
		symlinkSync(envFile, evilLink);
		// Symlink pointing to benign file
		const benignLink = join(dir, "link-notes.txt");
		symlinkSync(benignFile, benignLink);

		// Both direct `.env` and symlink->`.env` throw `sensitive_attachment_blocked` even with allowSymlinks: true (CLI)
		try {
			loadAttachmentFromFile(envFile, { allowSymlinks: true, allowSensitive: false });
			expect.unreachable("should block .env");
		} catch (err) {
			expect(err).toBeInstanceOf(BusError);
			expect((err as BusError).code).toBe("sensitive_attachment_blocked");
		}
		try {
			loadAttachmentFromFile(evilLink, { allowSymlinks: true, allowSensitive: false });
			expect.unreachable("should block symlink pointing to .env");
		} catch (err) {
			expect(err).toBeInstanceOf(BusError);
			expect((err as BusError).code).toBe("sensitive_attachment_blocked");
		}

		// MCP mode (`allowSymlinks: false`) rejects even symlinks to benign files
		try {
			loadAttachmentFromFile(benignLink, { allowSymlinks: false, allowSensitive: false });
			expect.unreachable("MCP mode should block symlinks");
		} catch (err) {
			expect(err).toBeInstanceOf(BusError);
			expect((err as BusError).code).toBe("sensitive_attachment_blocked");
		}

		// CLI mode (`allowSymlinks: true`) allows symlink to benign file, and `allowSensitive: true` overrides denylist ONLY
		const okViaLink = loadAttachmentFromFile(benignLink, { allowSymlinks: true, allowSensitive: false });
		expect(okViaLink.size).toBe(12);
		const overridden = loadAttachmentFromFile(envFile, { allowSymlinks: true, allowSensitive: true });
		expect(overridden.size).toBe(11);
	});
});

describe("Bounded Message Attachments: Storage Parity, Blob GC, Daemon & CLI (FR-24..FR-26)", () => {
	test("SQLite & Markdown round-trip SHA-256, Markdown omits base64 + enforces 0600 blobs + GC in pruneAll, and formatMessage never leaks base64", async () => {
		const dir = makeTempDir("peer-bus-att-stores-");
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const pngFile = join(dir, "screen.png");
		writeFileSync(pngFile, pngBytes);
		const patchFile = join(dir, "fix.patch");
		writeFileSync(patchFile, "--- a/x\n+++ b/x\n+fixed\n", "utf8");
		const expectedPngHash = createHash("sha256").update(pngBytes).digest("hex");

		const atts = prepareAttachments([{ path: pngFile }, { path: patchFile }], { allowSymlinks: false });
		const alice = makePeer("alice-a", "alice@h#a");

		// 1. SQLite backend
		const sqlStore = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await sqlStore.migrate();
			await sqlStore.heartbeat(alice, { status: "idle" });
			const res = await sqlStore.send(alice, "#dev", "note", "attached screenshot", { attachments: atts });
			const row = (await sqlStore.getMessage(res.id))!;
			const formatted = formatMessage(row, alice.id);
			expect(formatted).toContain("[attachments: #0 screen.png (12 B, image/png), #1 fix.patch");
			expect(formatted).not.toContain(atts[0]!.data_base64!);

			const loaded0 = await sqlStore.getAttachmentData(res.id, 0);
			expect(loaded0).not.toBeNull();
			expect(loaded0!.meta.sha256).toBe(expectedPngHash);
			expect(loaded0!.data.equals(pngBytes)).toBe(true);
		} finally {
			await sqlStore.close();
		}

		// 2. Markdown backend (sidecar blobs, 0600 perms, zero base64 in messages.md, GC in pruneAll)
		const mdDir = join(dir, "md-bus");
		mkdirSync(mdDir, { recursive: true });
		const mdStore = new MarkdownBusStore(mdDir);
		try {
			await mdStore.migrate();
			await mdStore.heartbeat(alice, { status: "idle" });
			const oldMsg = await mdStore.send(alice, "#dev", "note", "old with png", { attachments: [atts[0]!] });
			const keepMsg = await mdStore.send(alice, "#dev", "note", "keep with patch", { attachments: [atts[1]!] });

			// messages.md MUST NOT contain raw base64 payload; stores blob_ref instead
			const mdRaw = readFileSync(mdStore.messagesFile, "utf8");
			expect(mdRaw).not.toContain("data_base64");
			expect(mdRaw).toContain(`"blob_ref":"${expectedPngHash}"`);

			// Blob file exists with 0600 perms, dir has 0700 perms
			const blobPath = join(mdStore.attachmentsDir, expectedPngHash);
			expect(existsSync(blobPath)).toBe(true);
			expect(statSync(blobPath).mode & 0o777).toBe(0o600);
			expect(statSync(mdStore.attachmentsDir).mode & 0o777).toBe(0o700);

			// Round-trip read works
			const loadedMd = await mdStore.getAttachmentData(oldMsg.id, 0);
			expect(loadedMd!.data.equals(pngBytes)).toBe(true);

			// Backdate oldMsg and run pruneAll(14) -> unreferenced PNG blob is garbage-collected, patch blob kept!
			const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
			writeFileSync(
				mdStore.messagesFile,
				mdRaw.replace(new RegExp(`("id":${oldMsg.id},"ts":")[^"]+(")`), `$1${oldIso}$2`),
				"utf8",
			);
			const report = await mdStore.pruneAll(14);
			expect(report.messages).toBe(1);
			expect(report.blobs).toBe(1);
			expect(existsSync(blobPath)).toBe(false);
			expect(existsSync(join(mdStore.attachmentsDir, atts[1]!.sha256))).toBe(true);
			expect((await mdStore.getAttachmentData(keepMsg.id, 0))!.data.toString("utf8")).toContain("+fixed");
		} finally {
			await mdStore.close();
		}
	});

	test("Postgres mock stores validated attachments in meta JSONB and decodes via getAttachmentData", async () => {
		const atts = prepareAttachments([{ text: "hello pg", name: "hello.txt" }]);
		let storedMeta: Record<string, unknown> = {};
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
				const norm = query.replace(/\s+/g, " ").trim().toLowerCase();
				if (norm.startsWith("select id, name, host")) return [] as T[];
				if (norm.startsWith("insert into bus.messages")) {
					storedMeta = JSON.parse(String(params[9])) as Record<string, unknown>;
					return [{ id: "7" }] as T[];
				}
				if (norm.startsWith("select id, ts, from_id") && norm.includes("where id = $1")) {
					return [
						{
							id: 7,
							ts: "2026-01-01T00:00:00.000Z",
							from_id: "a",
							from_name: "alice",
							to_id: null,
							kind: "note",
							text: "pg msg",
							reply_to: null,
							channel: "dev",
							thread_id: 7,
							labels: {},
							meta: storedMeta,
						},
					] as T[];
				}
				return [] as T[];
			},
			async close() {},
		};
		const pg = new PostgresBusStore("postgres://mock/test", undefined, mockClient);
		const sent = await pg.send({ id: "a", name: "alice" }, "#dev", "note", "pg msg", { attachments: atts });
		expect(sent.id).toBe(7);
		const loaded = await pg.getAttachmentData(7, 0);
		expect(loaded!.data.toString("utf8")).toBe("hello pg");
		expect(loaded!.meta.name).toBe("hello.txt");
	});

	test("daemon supports SendRequest.attachments and DM-isolated InboxRequest.attachmentIndex preview", async () => {
		const dir = makeTempDir("peer-bus-att-daemon-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const engine = createDaemonEngine(store);
			const makeSock = () => {
				const frames: FromDaemon[] = [];
				const sock: DaemonSocketLike = {
					write(chunk: string) {
						for (const line of chunk.split("\n").filter(Boolean)) frames.push(JSON.parse(line) as FromDaemon);
						return true;
					},
					end() {},
					destroy() {},
				};
				return { sock, frames };
			};
			const host = localHost();
			const a = makeSock();
			const b = makeSock();
			const c = makeSock();
			const aH = await engine.dispatchFrame(a.sock, null, { t: "hello", session: { id: "a1", name: "a@h#1", host } });
			const bH = await engine.dispatchFrame(b.sock, null, { t: "hello", session: { id: "b1", name: "b@h#2", host } });
			const cH = await engine.dispatchFrame(c.sock, null, { t: "hello", session: { id: "c1", name: "c@h#3", host } });

			const atts = prepareAttachments([{ text: "line1\nline2\n", name: "log.txt" }]);
			await engine.dispatchFrame(a.sock, aH.conn, {
				t: "send",
				n: 1,
				to: "b@h#2",
				kind: "note",
				text: "private log",
				attachments: atts,
			});
			const msgId = (a.frames.find((f) => f.t === "reply" && f.n === 1) as { messageId: number }).messageId;

			// Bob previews attachment #0
			await engine.dispatchFrame(b.sock, bH.conn, { t: "inbox", n: 2, msgId, attachmentIndex: 0 });
			const bobReply = b.frames.find((f) => f.t === "reply" && f.n === 2) as { ok: boolean; text?: string };
			expect(bobReply.ok).toBe(true);
			expect(bobReply.text).toContain("line1\nline2");

			// Bystander Carol is denied DM attachment preview
			await engine.dispatchFrame(c.sock, cH.conn, { t: "inbox", n: 3, msgId, attachmentIndex: 0 });
			const carolReply = c.frames.find((f) => f.t === "reply" && f.n === 3) as { ok: boolean };
			expect(carolReply.ok).toBe(false);
		} finally {
			await store.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))("CLI send --attach and attach --out round-trip SHA-256 and block .env without --allow-sensitive", () => {
		const dir = makeTempDir("peer-bus-att-cli-");
		const dbPath = join(dir, "bus.sqlite");
		const f1 = join(dir, "diff.patch");
		const f2 = join(dir, "img.png");
		const envFile = join(dir, ".env");
		const outPath = join(dir, "extracted.png");
		const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
		writeFileSync(f1, "+hello diff\n", "utf8");
		writeFileSync(f2, imgBytes);
		writeFileSync(envFile, "TOKEN=secret\n", "utf8");

		const run = (args: string[]) =>
			spawnSync(process.execPath, [DIST_BUS_BIN, ...args, "--backend", "sqlite", "--path", dbPath], {
				encoding: "utf8",
			});

		// Denylist blocks .env without --allow-sensitive
		const blocked = run(["send", "#dev", "oops", "--attach", envFile, "--name", "alice"]);
		expect(blocked.status).toBe(1);
		expect(blocked.stderr).toContain("sensitive");

		// --allow-sensitive overrides denylist
		const allowed = run(["send", "#dev", "explicit", "--attach", envFile, "--allow-sensitive", "--name", "alice"]);
		expect(allowed.status).toBe(0);

		// Multi --attach round-trip + extract + SHA-256 check
		const sent = run(["send", "#dev", "two files", "--attach", f1, "--attach", f2, "--name", "alice"]);
		expect(sent.status).toBe(0);

		const inbox = run(["inbox", "--name", "alice"]);
		expect(inbox.status).toBe(0);
		expect(inbox.stdout).toContain("[attachments: #0 diff.patch");
		expect(inbox.stdout).toContain("#1 img.png");
		expect(inbox.stdout).not.toContain(imgBytes.toString("base64"));

		const extracted = run(["attach", "2", "1", "--out", outPath]);
		expect(extracted.status).toBe(0);
		expect(readFileSync(outPath).equals(imgBytes)).toBe(true);
	});
});
