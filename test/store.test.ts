import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatRoster } from "../src/format";
import {
	MarkdownBusStore,
	SqliteBusStore,
	createStore,
	hasEnvFileUrl,
	localHost,
	resolvePostgresUrl,
	type BusStore,
} from "../src/store";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function runSharedStoreSuite(label: string, factory: () => BusStore): void {
	describe(`${label} store`, () => {
		test("heartbeat, roster, label preservation, and status", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "app@host#aaaa", host, agent: "omp", cwd: "/tmp/app", model: "claude", pid: process.pid };
				const b = { id: "sess-b", name: "api@host#bbbb", host, agent: "agy", cwd: "/tmp/api", model: "gpt", pid: process.pid };

				await store.heartbeat(a, { label: "fixing auth", status: "working" });
				await store.heartbeat(b, { activity: "running tests", status: "idle" });

				// Null label in a subsequent heartbeat must preserve the existing label
				await store.heartbeat(a, { status: "idle" });

				const roster = await store.listSessions();
				expect(roster.length).toBe(2);
				const rowA = roster.find((r) => r.id === "sess-a");
				expect(rowA?.agent).toBe("omp");
				expect(rowA?.label).toBe("fixing auth");
				expect(rowA?.status).toBe("idle");
				const rendered = formatRoster(roster);
				expect(rendered).toContain("harness");
				expect(rendered).toContain("omp");
				expect(rendered).toContain("agy");

				await store.setStatus("sess-b", "offline");
				const afterOffline = await store.listSessions();
				expect(afterOffline.map((r) => r.id)).toEqual(["sess-a"]);

				const swept = await store.sweepSessions();
				expect(swept).toBe(1);
			} finally {
				await store.close();
			}
		});

		test("send, broadcast, poll cursors, recent, reply, and stats", async () => {
			const store = factory();
			try {
				await store.migrate();
				const host = localHost();
				const a = { id: "sess-a", name: "alpha", host, pid: process.pid };
				const b = { id: "sess-b", name: "beta", host, pid: process.pid };
				await store.heartbeat(a);
				await store.heartbeat(b);

				await store.initCursor("daemon", "sess-a");
				await store.initCursor("daemon", "sess-b");

				const ask = await store.send(a, "beta", "ask", "Can you check line 42?\n\n## Details\nLooks off.");
				expect(ask.broadcast).toBe(false);
				expect(ask.recipients.map((r) => r.id)).toEqual(["sess-b"]);

				// Beta polls and sees the ask (including multiline markdown body)
				const betaInbox = await store.poll("daemon", "sess-b");
				expect(betaInbox.length).toBe(1);
				expect(betaInbox[0]!.id).toBe(ask.id);
				expect(betaInbox[0]!.text).toBe("Can you check line 42?\n\n## Details\nLooks off.");

				// Polling again returns empty
				expect(await store.poll("daemon", "sess-b")).toEqual([]);

				// Beta replies using `last`
				const reply = await store.send(b, "last", "reply", "Checked — fixed it.", { replyTo: ask.id });
				expect(reply.recipients.map((r) => r.id)).toEqual(["sess-a"]);

				// Alpha awaits reply (already written)
				const got = await store.awaitReply("cli-ask", "sess-a", ask.id, 1000, 100);
				expect(got?.id).toBe(reply.id);
				expect(got?.reply_to).toBe(ask.id);

				// Broadcast
				const bc = await store.send(a, "all", "note", "deploying now");
				expect(bc.broadcast).toBe(true);
				expect(bc.recipients.map((r) => r.id)).toEqual(["sess-b"]);

				const fetched = await store.getMessage(bc.id);
				expect(fetched?.text).toBe("deploying now");

				const recentB = await store.recent("sess-b", 10);
				expect(recentB.length).toBe(3);

				const st = await store.stats();
				expect(st.sessions).toBe(2);
				expect(st.live).toBe(2);
				expect(st.messages).toBe(3);
			} finally {
				await store.close();
			}
		});
	});
}

runSharedStoreSuite("sqlite", () => new SqliteBusStore(join(makeTempDir(), "bus.sqlite")));
runSharedStoreSuite("md (directory)", () => new MarkdownBusStore(join(makeTempDir(), "md-bus")));
runSharedStoreSuite("md (single .md path)", () => new MarkdownBusStore(join(makeTempDir(), "peer-bus.md")));

describe("markdown file readability & factory", () => {
	test("writes human-readable markdown files", async () => {
		const file = join(makeTempDir(), "bus.md");
		const store = new MarkdownBusStore(file);
		await store.migrate();
		await store.heartbeat({ id: "s1", name: "web@mac#1234", host: localHost(), pid: process.pid }, { label: "ui" });
		await store.send({ id: "s1", name: "web@mac#1234" }, "all", "note", "hello markdown world");

		const messagesMd = readFileSync(store.messagesFile, "utf8");
		expect(messagesMd).toContain("# peer-bus messages");
		expect(messagesMd).toContain("## #1 |");
		expect(messagesMd).toContain("hello markdown world");

		// Ensure literal `<!-- /bus -->` inside a body round-trips cleanly without truncating
		const tricky = "before\n<!-- /bus -->\nafter";
		const sent = await store.send({ id: "s1", name: "web@mac#1234" }, "all", "note", tricky);
		const fetched = await store.getMessage(sent.id);
		expect(fetched?.text).toBe(tricky);

		const sessionsMd = readFileSync(store.sessionsFile, "utf8");
		expect(sessionsMd).toContain("# peer-bus sessions");
		expect(sessionsMd).toContain("## web@mac#1234");
	});

	test("createStore selects backend from explicit config and path", async () => {
		const dir = makeTempDir();
		const s1 = createStore({ path: join(dir, "custom.sqlite") });
		expect(s1.kind).toBe("sqlite");
		await s1.close();

		const s2 = createStore({ path: join(dir, "custom.md") });
		expect(s2.kind).toBe("md");
		await s2.close();

		const s3 = createStore({ backend: "md", path: join(dir, "dir-bus") });
		expect(s3.kind).toBe("md");
		await s3.close();
	});

	test("createStore auto-detects postgres from env file and respects opt-out", async () => {
		const envKeys = [
			"PEER_BUS_ENV",
			"PEER_BUS_BACKEND",
			"PEER_BUS_PATH",
			"PEER_BUS_URL",
			"PEER_BUS_MD_DIR",
			"PEER_BUS_SQLITE",
			"OMP_BUS_ENV",
			"OMP_PEER_BUS_BACKEND",
			"OMP_PEER_BUS_PATH",
			"OMP_PEER_BUS_URL",
			"OMP_PEER_BUS_MD_DIR",
			"OMP_PEER_BUS_SQLITE",
			"NEON_URL",
		] as const;
		const saved = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));

		try {
			for (const k of envKeys) delete process.env[k];
			const dir = makeTempDir();
			const envFile = join(dir, "postgres.env");

			// Missing env file -> falls back to sqlite
			process.env.PEER_BUS_ENV = envFile;
			expect(hasEnvFileUrl()).toBe(false);
			const whenMissing = createStore();
			expect(whenMissing.kind).toBe("sqlite");
			await whenMissing.close();

			// Env file without an active URL -> falls back to sqlite
			writeFileSync(envFile, "# PEER_BUS_URL=postgresql://ignored\nOTHER=1\n");
			expect(hasEnvFileUrl()).toBe(false);
			const whenCommented = createStore();
			expect(whenCommented.kind).toBe("sqlite");
			await whenCommented.close();

			// Env file with PEER_BUS_URL -> auto-selects postgres without opening a connection
			writeFileSync(envFile, 'PEER_BUS_URL="postgresql://user:pass@localhost:5432/peer_bus"\n');
			expect(hasEnvFileUrl()).toBe(true);
			expect(resolvePostgresUrl()).toBe("postgresql://user:pass@localhost:5432/peer_bus");
			const whenPresent = createStore();
			expect(whenPresent.kind).toBe("postgres");
			await whenPresent.close();

			// Explicit backend / path opt-outs still take precedence over the env file
			const optOutPath = createStore({ path: join(dir, "local.sqlite") });
			expect(optOutPath.kind).toBe("sqlite");
			await optOutPath.close();

			const optOutMd = createStore({ path: join(dir, "local.md") });
			expect(optOutMd.kind).toBe("md");
			await optOutMd.close();

			process.env.PEER_BUS_BACKEND = "sqlite";
			const optOutEnv = createStore();
			expect(optOutEnv.kind).toBe("sqlite");
			await optOutEnv.close();
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});
