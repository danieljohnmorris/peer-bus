import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBoardCompatServer } from "../src/board-compat.ts";
import {
	BusError,
	MarkdownBusStore,
	PostgresBusStore,
	SqliteBusStore,
	isAuthorLockedLabelKey,
	isReservedBoardLabelKey,
	normalizeLabelConditions,
	normalizeLabels,
	parseLabelConditions,
	parseLabelPairs,
	type BusStore,
	type DbClient,
	type MessageRow,
} from "../src/store/index.ts";

const SRC_BUS_BIN = fileURLToPath(new URL("../bin/bus.ts", import.meta.url));
const SRC_MCP_BIN = fileURLToPath(new URL("../bin/mcp.ts", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-author-labels-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Label key validation & namespace rules (FR-1)", () => {
	test("identifies author-locked and reserved board.* label keys accurately", () => {
		expect(isAuthorLockedLabelKey("board.author.wake")).toBe(true);
		expect(isAuthorLockedLabelKey("board.author.status.v2")).toBe(true);
		expect(isAuthorLockedLabelKey("author.wake")).toBe(true);
		expect(isAuthorLockedLabelKey("author.final_decision")).toBe(true);
		expect(isAuthorLockedLabelKey("board.author.")).toBe(false);
		expect(isAuthorLockedLabelKey("author.")).toBe(false);
		expect(isAuthorLockedLabelKey("board.task")).toBe(false);
		expect(isAuthorLockedLabelKey("status")).toBe(false);

		expect(isReservedBoardLabelKey("board.task")).toBe(true);
		expect(isReservedBoardLabelKey("board.system.internal")).toBe(true);
		expect(isReservedBoardLabelKey("board.author.wake")).toBe(false);
		expect(isReservedBoardLabelKey("author.wake")).toBe(false);
		expect(isReservedBoardLabelKey("status")).toBe(false);
	});

	test("allows 64-char keys and rejects 65-char keys, prototype keys, bare prefixes, reserved board.* & control chars", () => {
		const key64 = `board.author.${"a".repeat(64 - "board.author.".length)}`;
		expect(key64.length).toBe(64);
		expect(normalizeLabels({ [key64]: "ok" })).toEqual({ [key64]: "ok" });

		const key65 = `${key64}x`;
		expect(() => normalizeLabels({ [key65]: "no" })).toThrow(/invalid label key/);

		// Prototype pollution keys (both JSON.parse object & CLI pair parsers)
		for (const bad of ["__proto__", "constructor", "prototype"]) {
			const obj = JSON.parse(`{"${bad}":"polluted"}`) as Record<string, string>;
			expect(() => normalizeLabels(obj)).toThrow(/forbidden label key/);
			expect(() => normalizeLabelConditions(obj)).toThrow(/forbidden label key/);
			expect(() => parseLabelPairs([`${bad}=polluted`])).toThrow(/forbidden label key/);
			expect(() => parseLabelConditions([`${bad}=polluted`])).toThrow(/forbidden label key/);
		}

		// Bare prefixes
		for (const bare of ["board.author.", "author.", "board."]) {
			expect(() => normalizeLabels({ [bare]: "x" })).toThrow(/prefix requires a non-empty suffix/);
		}

		// Reserved board.* keys
		for (const reserved of ["board.task", "board.state", "board.system.sync"]) {
			expect(() => normalizeLabels({ [reserved]: "open" })).toThrow(/reserved_label:/);
			expect(() => normalizeLabelConditions({ [reserved]: "open" })).toThrow(/reserved_label:/);
		}
		// Internal allowReserved override works only when explicitly requested
		expect(normalizeLabels({ "board.task": "open" }, { allowReserved: true })).toEqual({ "board.task": "open" });

		// Control characters in values
		for (const badVal of ["line1\nline2", "tab\there", "cr\rval", "esc\x1b[31m", "nul\x00x"]) {
			expect(() => normalizeLabels({ status: badVal })).toThrow(/control characters/);
			expect(() => normalizeLabelConditions({ status: badVal })).toThrow(/control characters/);
		}
	});
});

function createMockPostgresStore(): {
	store: PostgresBusStore;
	queries: string[];
	messages: Map<number, MessageRow>;
	eventsCount: () => number;
} {
	const queries: string[] = [];
	const messages = new Map<number, MessageRow>();
	let nextId = 1;
	let eventSeq = 0;

	const mockClient: DbClient = {
		async unsafe<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
			const norm = sql.replace(/\s+/g, " ").trim();
			queries.push(norm);
			if (/insert into bus\.messages/i.test(norm)) {
				const id = nextId++;
				const row: MessageRow = {
					id,
					ts: "2026-12-19T23:00:00.000Z",
					from_id: String(params[0]),
					from_name: String(params[1]),
					to_id: params[2] === null ? null : String(params[2]),
					kind: String(params[3]) as MessageRow["kind"],
					text: String(params[4]),
					reply_to: params[5] === null ? null : Number(params[5]),
					channel: params[6] === null ? null : String(params[6]),
					thread_id: id,
					labels: JSON.parse(String(params[8] ?? "{}")) as Record<string, string>,
					meta: JSON.parse(String(params[9] ?? "{}")) as Record<string, unknown>,
				};
				messages.set(id, row);
				return [{ id } as T];
			}
			if (/select id, ts, from_id.*from bus\.messages where id = \$1/i.test(norm)) {
				const row = messages.get(Number(params[0]));
				return row ? ([{ ...row, labels: { ...(row.labels ?? {}) } }] as T[]) : ([] as T[]);
			}
			if (/update bus\.messages set labels = \$2::text::jsonb where id = \$1/i.test(norm)) {
				const row = messages.get(Number(params[0]));
				if (row) row.labels = JSON.parse(String(params[1])) as Record<string, string>;
				return [] as T[];
			}
			if (/insert into bus\.events/i.test(norm)) {
				eventSeq++;
				return [{ seq: eventSeq } as T];
			}
			if (/select .* from bus\.messages/i.test(norm)) {
				return [...messages.values()].map((m) => ({ ...m, labels: { ...(m.labels ?? {}) } })) as T[];
			}
			return [] as T[];
		},
		async begin<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
			return await fn(mockClient);
		},
		async close() {},
	};

	return {
		store: new PostgresBusStore(undefined, undefined, mockClient),
		queries,
		messages,
		eventsCount: () => eventSeq,
	};
}

describe("Author-locked labels 3-backend conformance (FR-2)", () => {
	const backends: Array<{
		name: string;
		create: () => Promise<{
			store: BusStore;
			reopen?: () => Promise<BusStore>;
			getEventCount: () => Promise<number>;
		}>;
	}> = [
		{
			name: "sqlite",
			async create() {
				const dir = makeTempDir("pb-al-sqlite-");
				const store = new SqliteBusStore(join(dir, "bus.sqlite"));
				await store.migrate();
				return {
					store,
					getEventCount: async () => (await store.listEvents({ types: ["message.labels_updated"], limit: 50 })).length,
				};
			},
		},
		{
			name: "md",
			async create() {
				const dir = makeTempDir("pb-al-md-");
				const store = new MarkdownBusStore(dir);
				await store.migrate();
				return {
					store,
					reopen: async () => {
						const fresh = new MarkdownBusStore(dir);
						await fresh.migrate();
						return fresh;
					},
					getEventCount: async () => (await store.listEvents({ types: ["message.labels_updated"], limit: 50 })).length,
				};
			},
		},
		{
			name: "postgres (mock)",
			async create() {
				const pg = createMockPostgresStore();
				return {
					store: pg.store,
					getEventCount: async () => pg.eventsCount(),
				};
			},
		},
	];

	for (const backend of backends) {
		test(`[${backend.name}] enforces strict author ownership atomically across set/unset/ifMatch/force`, async () => {
			const ctx = await backend.create();
			const { store } = ctx;
			const alice = { id: "claude:alice", name: "alice@hades" };
			const bob = { id: "codex:bob", name: "bob@hades" };
			const dan = { id: "cli:dan", name: "dan@hades" };

			// Reserved board.* rejected on creation
			await expect(
				store.send(alice, "#dev", "note", "bad reserved", {
					channel: "dev",
					labels: { "board.task": "open" },
				}),
			).rejects.toMatchObject({ code: "validation_error" });

			// Author sets both board.author.* and author.* on creation
			const sent = await store.send(alice, "#dev", "note", "ship it", {
				channel: "dev",
				labels: {
					"board.author.wake": "none",
					"author.status": "draft",
					triage: "open",
				},
			});

			// Filtering by author-locked labels works for any reader
			if (backend.name !== "postgres (mock)") {
				const matched = await store.listMessages(20, { labels: { "board.author.wake": "none" } });
				expect(matched.map((m) => m.id)).toContain(sent.id);
			}

			const eventsBefore = await ctx.getEventCount();

			// Non-author mixed mutation (non-author + author-locked) MUST fail atomically with permission_denied
			await expect(
				store.updateMessageLabels(sent.id, bob, {
					set: { triage: "closed", "board.author.wake": "all" },
				}),
			).rejects.toMatchObject({ code: "permission_denied" });

			// Non-author unset of author.* MUST fail atomically with permission_denied
			await expect(
				store.updateMessageLabels(sent.id, bob, {
					set: { triage: "closed" },
					unset: ["author.status"],
				}),
			).rejects.toMatchObject({ code: "permission_denied" });

			// Non-author trying force: true WITHOUT human_supervisor trust MUST fail
			await expect(
				store.updateMessageLabels(sent.id, bob, {
					set: { "board.author.wake": "all" },
					force: true,
					actorTrust: "local_verified_peer",
				}),
			).rejects.toMatchObject({ code: "permission_denied" });

			// Zero mutations and zero events emitted after failed attempts
			const afterDenied = await store.getMessage(sent.id);
			expect(afterDenied?.labels).toEqual({
				"board.author.wake": "none",
				"author.status": "draft",
				triage: "open",
			});
			expect(await ctx.getEventCount()).toBe(eventsBefore);

			// Non-author CAN use ifMatch against board.author.* while mutating a non-author label
			const bobTriaged = await store.updateMessageLabels(sent.id, bob, {
				set: { triage: "reviewed" },
				ifMatch: { "board.author.wake": "none" },
			});
			expect(bobTriaged.labels).toEqual({
				"board.author.wake": "none",
				"author.status": "draft",
				triage: "reviewed",
			});

			// Author CAN update and unset their own author-locked labels
			const aliceUpdated = await store.updateMessageLabels(sent.id, alice, {
				set: { "board.author.wake": "mention" },
				unset: ["author.status"],
				ifMatch: { "board.author.wake": "none" },
			});
			expect(aliceUpdated.labels).toEqual({
				"board.author.wake": "mention",
				triage: "reviewed",
			});

			// Human supervisor without force still gets permission_denied (strict by default)
			await expect(
				store.updateMessageLabels(sent.id, dan, {
					set: { "board.author.wake": "all" },
					actorTrust: "human_supervisor",
				}),
			).rejects.toMatchObject({ code: "permission_denied" });

			// Human supervisor WITH explicit force: true succeeds
			const forced = await store.updateMessageLabels(sent.id, dan, {
				set: { "board.author.wake": "all" },
				force: true,
				actorTrust: "human_supervisor",
			});
			expect(forced.labels?.["board.author.wake"]).toBe("all");

			// Markdown persistence reload verification
			if (ctx.reopen) {
				const reopened = await ctx.reopen();
				const persisted = await reopened.getMessage(sent.id);
				expect(persisted?.labels).toEqual({
					"board.author.wake": "all",
					triage: "reviewed",
				});
				await reopened.close();
			}

			await store.close();
		});
	}
});

describe("board-compat HTTP POST & PATCH /messages/:id/labels + CLI (FR-3)", () => {
	test("supports POST and PATCH /messages/:id/labels with if/if_match, 403 author-lock, 400 reserved_label & 409 conflict", async () => {
		const dir = makeTempDir("pb-al-http-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		const server = await startBoardCompatServer(store, { port: 0, token: "test-token" });

		try {
			const headers = (actorId: string, actorName: string) => ({
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"X-Peer-Bus-Actor-Id": actorId,
				"X-Peer-Bus-Actor-Name": actorName,
			});

			// Capabilities include author_labels & post_message_labels
			const infoRes = await fetch(`${server.url}/api/v1/info`, {
				headers: { Authorization: "Bearer test-token" },
			});
			expect(infoRes.status).toBe(200);
			const info = (await infoRes.json()) as { capabilities: string[] };
			expect(info.capabilities).toContain("author_labels");
			expect(info.capabilities).toContain("post_message_labels");

			// Reserved board.task rejected with 400 reserved_label
			const badPost = await fetch(`${server.url}/channels/dev/messages`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({ text: "bad", labels: { "board.task": "open" } }),
			});
			expect(badPost.status).toBe(400);
			const badBody = (await badPost.json()) as { error: string };
			expect(badBody.error).toBe("reserved_label");

			// Author posts with board.author.wake=none
			const postRes = await fetch(`${server.url}/channels/dev/messages`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({
					text: "ship it",
					labels: { "board.author.wake": "none", step: "draft" },
				}),
			});
			expect(postRes.status).toBe(201);
			const posted = (await postRes.json()) as { id: number; message: MessageRow };
			expect(posted.message.labels).toEqual({ "board.author.wake": "none", step: "draft" });

			// Non-author POST /messages/:id/labels touching board.author.* -> 403 permission_denied, atomic no-op
			const deniedRes = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "POST",
				headers: headers("codex:bob", "bob"),
				body: JSON.stringify({
					set: { step: "hijacked", "board.author.wake": "all" },
				}),
			});
			expect(deniedRes.status).toBe(403);
			expect(((await deniedRes.json()) as { error: string }).error).toBe("permission_denied");

			// Verify step was NOT mutated
			const checkMsg = (await (
				await fetch(`${server.url}/messages/${posted.id}`, {
					headers: { Authorization: "Bearer test-token" },
				})
			).json()) as { message: MessageRow };
			expect(checkMsg.message.labels).toEqual({ "board.author.wake": "none", step: "draft" });

			// POST with `if` mismatch -> 409 conflict
			const conflictRes = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({
					set: { "board.author.wake": "mention" },
					if: { "board.author.wake": "wrong" },
				}),
			});
			expect(conflictRes.status).toBe(409);

			// Specifying both `if` and `if_match` -> 400
			const bothCondRes = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({
					set: { step: "ready" },
					if: { step: "draft" },
					if_match: { step: "draft" },
				}),
			});
			expect(bothCondRes.status).toBe(400);

			// Author POST with `if` -> 200
			const okPost = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({
					set: { "board.author.wake": "mention" },
					if: { "board.author.wake": "none" },
				}),
			});
			expect(okPost.status).toBe(200);
			expect(((await okPost.json()) as { message: MessageRow }).message.labels).toEqual({
				"board.author.wake": "mention",
				step: "draft",
			});

			// Non-author PATCH with `if_match` on non-author label -> 200
			const okPatch = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "PATCH",
				headers: headers("codex:bob", "bob"),
				body: JSON.stringify({
					set: { step: "triaged" },
					if_match: { "board.author.wake": "mention", step: "draft" },
				}),
			});
			expect(okPatch.status).toBe(200);
			expect(((await okPatch.json()) as { message: MessageRow }).message.labels).toEqual({
				"board.author.wake": "mention",
				step: "triaged",
			});

			// Reserved board.* via POST /messages/:id/labels -> 400 reserved_label
			const badLbl = await fetch(`${server.url}/messages/${posted.id}/labels`, {
				method: "POST",
				headers: headers("claude:alice", "alice"),
				body: JSON.stringify({ set: { "board.system": "x" } }),
			});
			expect(badLbl.status).toBe(400);
			expect(((await badLbl.json()) as { error: string }).error).toBe("reserved_label");
		} finally {
			await server.close();
			await store.close();
		}
	});

	test("CLI label-msg / msg-label enforces author lock and allows human --force only", async () => {
		const dir = makeTempDir("pb-al-cli-");
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		const alice = { id: "claude:alice", name: "alice@hades", host: "hades", agent: "claude" };
		const bob = { id: "codex:bob", name: "bob@hades", host: "hades", agent: "codex" };
		await store.heartbeat(alice, { status: "idle" });
		await store.heartbeat(bob, { status: "idle" });
		const sent = await store.send(alice, "#dev", "note", "hello", {
			channel: "dev",
			labels: { "board.author.wake": "none" },
		});
		await store.close();

		const runCli = (args: string[]) =>
			spawnSync(process.execPath, [SRC_BUS_BIN, "--backend", "sqlite", "--path", dbPath, ...args], {
				encoding: "utf8",
				env: { ...process.env, PEER_BUS_URL: "", NEON_URL: "" },
			});

		// Non-author agent fails even with --force
		const bobFail = runCli(["msg-label", String(sent.id), "board.author.wake=all", "--as", "bob@hades", "--force"]);
		expect(bobFail.status).not.toBe(0);
		expect(bobFail.stderr).toMatch(/author-locked/i);

		// Default CLI human without --force also fails
		const humanNoForce = runCli(["label-msg", String(sent.id), "board.author.wake=all"]);
		expect(humanNoForce.status).not.toBe(0);
		expect(humanNoForce.stderr).toMatch(/author-locked/i);

		// Default CLI human WITH --force succeeds
		const humanForce = runCli(["label-msg", String(sent.id), "board.author.wake=all", "--force", "--json"]);
		expect(humanForce.status).toBe(0);
		const parsed = JSON.parse(humanForce.stdout) as MessageRow;
		expect(parsed.labels?.["board.author.wake"]).toBe("all");
	});

	test("MCP peer_label propagates permission_denied and reserved_label cleanly", async () => {
		const dir = makeTempDir("pb-al-mcp-");
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		const other = { id: "claude:other", name: "other@hades" };
		const msg = await store.send(other, "#dev", "note", "authored by other", {
			channel: "dev",
			labels: { "board.author.wake": "none", step: "open" },
		});
		await store.close();

		const proc = spawn(process.execPath, [SRC_MCP_BIN, "--backend", "sqlite", "--path", dbPath, "--name", "m2"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PEER_BUS_URL: "", NEON_URL: "" },
		});
		let buf = "";
		let nextReqId = 1;
		const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (line) {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					const id = typeof parsed.id === "number" ? parsed.id : -1;
					const w = waiters.get(id);
					if (w) {
						waiters.delete(id);
						w(parsed);
					}
				}
				idx = buf.indexOf("\n");
			}
		});
		const rpc = (method: string, params: Record<string, unknown> = {}) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const id = nextReqId++;
				const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000);
				waiters.set(id, (res) => {
					clearTimeout(t);
					resolve(res);
				});
				proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		try {
			await rpc("initialize", { protocolVersion: "2025-03-26" });
			const toolsRes = await rpc("tools/list");
			expect((toolsRes.result as { tools: unknown[] }).tools).toHaveLength(8);

			// Non-author mutation of board.author.wake -> error
			const denied = await rpc("tools/call", {
				name: "peer_label",
				arguments: { message_id: msg.id, set: { "board.author.wake": "all", step: "mutated" } },
			});
			expect((denied.result as { isError?: boolean }).isError).toBe(true);
			expect((denied.result as { content: Array<{ text: string }> }).content[0]?.text).toMatch(/author-locked/i);

			// Reserved board.task -> error
			const reserved = await rpc("tools/call", {
				name: "peer_label",
				arguments: { message_id: msg.id, set: { "board.task": "open" } },
			});
			expect((reserved.result as { isError?: boolean }).isError).toBe(true);
			expect((reserved.result as { content: Array<{ text: string }> }).content[0]?.text).toMatch(/reserved_label/i);

			// Regular label still succeeds
			const ok = await rpc("tools/call", {
				name: "peer_label",
				arguments: { message_id: msg.id, set: { step: "done" }, if_match: { "board.author.wake": "none" } },
			});
			expect((ok.result as { isError?: boolean }).isError).not.toBe(true);
		} finally {
			proc.stdin.end();
			await new Promise<void>((r) => {
				proc.once("exit", () => r());
				setTimeout(() => {
					proc.kill();
					r();
				}, 1500);
			});
		}
	});
});
