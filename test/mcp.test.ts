import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MCP_TS_BIN = fileURLToPath(new URL("../bin/mcp.ts", import.meta.url));
const BUS_TS_BIN = fileURLToPath(new URL("../bin/bus.ts", import.meta.url));
const DIST_MCP_BIN = fileURLToPath(new URL("../dist/mcp.js", import.meta.url));
const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-bus-mcp-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

class McpClient {
	private proc: ChildProcessWithoutNullStreams;
	private nextId = 1;
	private pending = new Map<number, (msg: Record<string, unknown>) => void>();
	private buffer = "";

	constructor(runtime: string, args: string[]) {
		this.proc = spawn(runtime, args, { stdio: ["pipe", "pipe", "pipe"] });
		this.proc.stdout.setEncoding("utf8");
		this.proc.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			let idx = this.buffer.indexOf("\n");
			while (idx !== -1) {
				const line = this.buffer.slice(0, idx).trim();
				this.buffer = this.buffer.slice(idx + 1);
				if (line) {
					const msg = JSON.parse(line) as Record<string, unknown>;
					const id = msg.id as number | undefined;
					if (id !== undefined && this.pending.has(id)) {
						const resolve = this.pending.get(id)!;
						this.pending.delete(id);
						resolve(msg);
					}
				}
				idx = this.buffer.indexOf("\n");
			}
		});
	}

	request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		const id = this.nextId++;
		return new Promise((resolve) => {
			this.pending.set(id, resolve);
			this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	}

	async close(): Promise<void> {
		this.proc.stdin.end();
		await new Promise<void>((resolve) => {
			this.proc.once("exit", () => resolve());
			setTimeout(() => {
				this.proc.kill();
				resolve();
			}, 2000);
		});
	}
}

async function runTwoAgentExchange(
	spawnAgent: (extraArgs: string[]) => McpClient,
	backend: "sqlite" | "md",
): Promise<void> {
	const dir = makeTempDir();
	const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");

	const claude = spawnAgent(["--backend", backend, "--path", path, "--agent", "claude-code", "--name", "claude-1"]);
	const codex = spawnAgent(["--backend", backend, "--path", path, "--agent", "codex", "--name", "codex-1"]);

	try {
		const init1 = await claude.request("initialize", { protocolVersion: "2025-03-26" });
		const initRes = init1.result as { serverInfo: { name: string }; protocolVersion: string; instructions: string };
		expect(initRes.serverInfo.name).toBe("peer-bus");
		expect(initRes.protocolVersion).toBe("2025-03-26");
		expect(initRes.instructions).toContain("peer-bus");

		const init2 = await codex.request("initialize", {});
		expect((init2.result as { serverInfo: { name: string } }).serverInfo.name).toBe("peer-bus");

		const list = await claude.request("tools/list");
		const toolNames = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name);
		expect(toolNames).toHaveLength(8);
		expect(toolNames).toContain("peer_sessions");
		expect(toolNames).toContain("peer_send");
		expect(toolNames).toContain("peer_receive");
		expect(toolNames).toContain("peer_tasks");
		expect(toolNames).toContain("peer_schedule");
		expect(toolNames).toContain("peer_react");

		await claude.request("tools/call", { name: "peer_label", arguments: { label: "refactoring auth" } });

		const roster = await codex.request("tools/call", { name: "peer_sessions", arguments: {} });
		const rosterText = (roster.result as { content: { text: string }[] }).content[0]!.text;
		expect(rosterText).toContain("claude-1");
		expect(rosterText).toContain("claude-code");
		expect(rosterText).toContain("refactoring auth");

		const sent = await codex.request("tools/call", {
			name: "peer_send",
			arguments: { to: "claude-1", kind: "note", text: "tests are green on my branch" },
		});
		expect((sent.result as { content: { text: string }[] }).content[0]!.text).toContain("-> claude-1");

		const inbox = await claude.request("tools/call", {
			name: "peer_receive",
			arguments: { unread_only: true },
		});
		expect((inbox.result as { content: { text: string }[] }).content[0]!.text).toContain(
			"tests are green on my branch",
		);
	} finally {
		await claude.close();
		await codex.close();
	}
}

for (const backend of ["sqlite", "md"] as const) {
	describe(`MCP server (${backend})`, () => {
		test("two agents discover each other and exchange messages over stdio (bin/mcp.ts)", async () => {
			await runTwoAgentExchange((extra) => new McpClient("bun", [MCP_TS_BIN, ...extra]), backend);
		});

		test("peer-bus mcp subcommand works under the current runtime", async () => {
			await runTwoAgentExchange((extra) => new McpClient(process.execPath, [BUS_TS_BIN, "mcp", ...extra]), backend);
		});

		test.skipIf(!existsSync(DIST_MCP_BIN) || !existsSync(DIST_BUS_BIN))(
			"built dist/mcp.js and dist/bus.js mcp work under current runtime",
			async () => {
				let idx = 0;
				await runTwoAgentExchange(
					(extra) =>
						idx++ === 0
							? new McpClient(process.execPath, [DIST_MCP_BIN, ...extra])
							: new McpClient(process.execPath, [DIST_BUS_BIN, "mcp", ...extra]),
					backend,
				);
			},
		);

		test("peer_receive by id and reply_to cannot access direct messages between other peers", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "agy", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);
			const charlie = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "claude-code", "--name", "charlie"]);

			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});
				await charlie.request("initialize", {});

				// Alice sends a directed message to Bob (#1)
				const dm = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", kind: "note", text: "private note for bob" },
				});
				const dmText = (dm.result as { content: { text: string }[] }).content[0]!.text;
				const dmId = Number(/#(\d+)/.exec(dmText)![1]);

				// Bob (recipient) can read #dmId
				const bobRead = await bob.request("tools/call", { name: "peer_receive", arguments: { id: dmId } });
				expect((bobRead.result as { isError?: boolean }).isError).toBeUndefined();
				expect((bobRead.result as { content: { text: string }[] }).content[0]!.text).toContain("private note for bob");

				// Charlie (bystander) cannot read #dmId or reply_to #dmId
				const charlieRead = await charlie.request("tools/call", { name: "peer_receive", arguments: { id: dmId } });
				expect((charlieRead.result as { isError?: boolean }).isError).toBe(true);
				expect((charlieRead.result as { content: { text: string }[] }).content[0]!.text).not.toContain("private note");

				const charlieReply = await charlie.request("tools/call", {
					name: "peer_send",
					arguments: { to: "alice", reply_to: dmId, text: "spoofed reply" },
				});
				expect((charlieReply.result as { isError?: boolean }).isError).toBe(true);

				// Broadcasts remain readable by everyone
				const bc = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "all", kind: "note", text: "public broadcast" },
				});
				const bcId = Number(/#(\d+)/.exec((bc.result as { content: { text: string }[] }).content[0]!.text)![1]);
				const charlieBc = await charlie.request("tools/call", { name: "peer_receive", arguments: { id: bcId } });
				expect((charlieBc.result as { isError?: boolean }).isError).toBeUndefined();
				expect((charlieBc.result as { content: { text: string }[] }).content[0]!.text).toContain("public broadcast");
			} finally {
				await alice.close();
				await bob.close();
				await charlie.close();
			}
		});

		test("peer_tasks round-trips create -> list -> get -> claim -> renew -> complete and returns claim_lost", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "agy", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);

			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});

				const created = await alice.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "create", title: "Verify MCP task", channel: "auth", labels: { kind: "bug" } },
				});
				expect((created.result as { isError?: boolean }).isError).toBeUndefined();
				expect((created.result as { content: { text: string }[] }).content[0]!.text).toContain("created #1");

				const listed = await bob.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "list", status: "ready", channel: "auth" },
				});
				expect((listed.result as { content: { text: string }[] }).content[0]!.text).toContain("Verify MCP task");

				const got = await bob.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "get", id: 1 },
				});
				expect((got.result as { content: { text: string }[] }).content[0]!.text).toContain("#1 [ready]");

				const claimed = await bob.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "claim", id: 1, lease_seconds: 120 },
				});
				expect((claimed.result as { content: { text: string }[] }).content[0]!.text).toContain("epoch 1");

				// Wrong owner / wrong epoch fails with [claim_lost]
				const stale = await alice.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "complete", id: 1, epoch: 1, result: "hijack" },
				});
				expect((stale.result as { isError?: boolean }).isError).toBe(true);
				expect((stale.result as { content: { text: string }[] }).content[0]!.text).toContain("[claim_lost]");

				const renewed = await bob.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "renew", id: 1, epoch: 1, lease_seconds: 180 },
				});
				expect((renewed.result as { isError?: boolean }).isError).toBeUndefined();

				const completed = await bob.request("tools/call", {
					name: "peer_tasks",
					arguments: { action: "complete", id: 1, epoch: 1, result: "all green" },
				});
				expect((completed.result as { content: { text: string }[] }).content[0]!.text).toContain("completed #1");
			} finally {
				await alice.close();
				await bob.close();
			}
		});

		test("channels, channel-preserving replies, DM thread isolation, cursor-safe receive, and unified peer_label", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "agy", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);
			const charlie = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "claude-code", "--name", "charlie"]);

			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});
				await charlie.request("initialize", {});

				// Confirm tool count in current slice (8 tools: final cap +peer_tasks +peer_schedule +peer_react)
				const list = await alice.request("tools/list");
				expect((list.result as { tools: unknown[] }).tools).toHaveLength(8);

				// Unified peer_label: set label then channels -> label is preserved
				await bob.request("tools/call", { name: "peer_label", arguments: { label: "auth work" } });
				await bob.request("tools/call", { name: "peer_label", arguments: { channels: ["auth"] } });
				const roster = await alice.request("tools/call", { name: "peer_sessions", arguments: {} });
				expect((roster.result as { content: { text: string }[] }).content[0]!.text).toContain("auth work");

				// Alice posts #1 to #auth/api; Bob replies with to: "#auth/api", reply_to -> stays in #auth/api (Charlie sees it!)
				const root = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "#auth/api", text: "root channel post", labels: { kind: "bug" } },
				});
				const rootId = Number(/#(\d+)/.exec((root.result as { content: { text: string }[] }).content[0]!.text)![1]);
				const chReply = await bob.request("tools/call", {
					name: "peer_send",
					arguments: { to: "#auth/api", reply_to: rootId, text: "bob channel reply" },
				});
				expect((chReply.result as { isError?: boolean }).isError).toBeUndefined();

				const charlieThread = await charlie.request("tools/call", {
					name: "peer_receive",
					arguments: { thread_id: rootId },
				});
				const threadText = (charlieThread.result as { content: { text: string }[] }).content[0]!.text;
				expect(threadText).toContain("root channel post");
				expect(threadText).toContain("bob channel reply");

				// Private DM thread is hidden from Charlie via thread_id
				const dm = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", text: "private dm root" },
				});
				const dmId = Number(/#(\d+)/.exec((dm.result as { content: { text: string }[] }).content[0]!.text)![1]);
				const charlieDmThread = await charlie.request("tools/call", {
					name: "peer_receive",
					arguments: { thread_id: dmId },
				});
				expect((charlieDmThread.result as { isError?: boolean }).isError).toBe(true);

				// Cursor safety: unread_only + channel filter is rejected
				const badUnread = await bob.request("tools/call", {
					name: "peer_receive",
					arguments: { unread_only: true, channel: "auth" },
				});
				expect((badUnread.result as { isError?: boolean }).isError).toBe(true);
				expect((badUnread.result as { content: { text: string }[] }).content[0]!.text).toContain("unread_only");
			} finally {
				await alice.close();
				await bob.close();
				await charlie.close();
			}
		});

		test("peer_schedule & peer_send deliver_in_seconds enforce ownership scoping and DM privacy", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "agy", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);
			const charlie = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "claude-code", "--name", "charlie"]);

			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});
				await charlie.request("initialize", {});

				// Schedule via peer_send shorthand
				const s1 = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", text: "private scheduled dm", deliver_in_seconds: 300 },
				});
				const s1Text = (s1.result as { content: { text: string }[] }).content[0]!.text;
				expect(s1Text).toContain("scheduled #1");

				// Alice sees it in list; Charlie does NOT
				const aliceList = await alice.request("tools/call", {
					name: "peer_schedule",
					arguments: { action: "list" },
				});
				expect((aliceList.result as { content: { text: string }[] }).content[0]!.text).toContain("private scheduled dm");

				const charlieList = await charlie.request("tools/call", {
					name: "peer_schedule",
					arguments: { action: "list" },
				});
				expect((charlieList.result as { content: { text: string }[] }).content[0]!.text).not.toContain("private scheduled dm");

				// Charlie cannot cancel Alice's schedule; Alice can
				const charlieCancel = await charlie.request("tools/call", {
					name: "peer_schedule",
					arguments: { action: "cancel", id: 1 },
				});
				expect((charlieCancel.result as { isError?: boolean }).isError).toBe(true);

				const aliceCancel = await alice.request("tools/call", {
					name: "peer_schedule",
					arguments: { action: "cancel", id: 1 },
				});
				expect((aliceCancel.result as { isError?: boolean }).isError).toBeUndefined();
				expect((aliceCancel.result as { content: { text: string }[] }).content[0]!.text).toContain("cancelled scheduled #1");
			} finally {
				await alice.close();
				await bob.close();
				await charlie.close();
			}
		});

		test("peer_react enforces DM isolation, renders reactions in peer_receive, and supports removal", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "claude-code", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);
			const charlie = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "cursor", "--name", "charlie"]);
			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});
				await charlie.request("initialize", {});
				await alice.request("tools/call", { name: "peer_sessions", arguments: {} });
				await bob.request("tools/call", { name: "peer_sessions", arguments: {} });
				await charlie.request("tools/call", { name: "peer_sessions", arguments: {} });

				// Alice sends private DM to Bob
				await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", text: "private dm for react" },
				});

				// Bob reacts with 'ack'
				const bobReact = await bob.request("tools/call", {
					name: "peer_react",
					arguments: { message_id: 1, reaction: "ack" },
				});
				expect((bobReact.result as { isError?: boolean }).isError).toBeUndefined();
				expect((bobReact.result as { content: { text: string }[] }).content[0]!.text).toContain("non-waking");

				// Bystander Charlie cannot react to or probe Alice<->Bob DM
				const charlieReact = await charlie.request("tools/call", {
					name: "peer_react",
					arguments: { message_id: 1, reaction: "eyes" },
				});
				expect((charlieReact.result as { isError?: boolean }).isError).toBe(true);

				// Alice's peer_receive hydrates reactions
				const aliceRead = await alice.request("tools/call", {
					name: "peer_receive",
					arguments: { id: 1 },
				});
				expect((aliceRead.result as { content: { text: string }[] }).content[0]!.text).toContain(
					"[reactions: ack(1)]",
				);

				// Bob removes reaction
				const bobUnreact = await bob.request("tools/call", {
					name: "peer_react",
					arguments: { message_id: 1, reaction: "ack", remove: true },
				});
				expect((bobUnreact.result as { isError?: boolean }).isError).toBeUndefined();
				const aliceAfter = await alice.request("tools/call", {
					name: "peer_receive",
					arguments: { id: 1 },
				});
				expect((aliceAfter.result as { content: { text: string }[] }).content[0]!.text).not.toContain("[reactions:");
			} finally {
				await alice.close();
				await bob.close();
				await charlie.close();
			}
		});

		test("peer_send attachments & peer_receive attachment_index enforce symlink/denylist blocks, DM isolation, 16 KB text preview, and stay at 8 MCP tools", async () => {
			const dir = makeTempDir();
			const path = backend === "sqlite" ? join(dir, "bus.sqlite") : join(dir, "bus.md");
			const patchPath = join(dir, "change.patch");
			const pngPath = join(dir, "snap.png");
			const envPath = join(dir, ".env");
			const linkPath = join(dir, "link.patch");
			writeFileSync(patchPath, "+fixed auth\n", "utf8");
			writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
			writeFileSync(envPath, "API_KEY=secret\n", "utf8");
			symlinkSync(patchPath, linkPath);

			const alice = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "claude-code", "--name", "alice"]);
			const bob = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "codex", "--name", "bob"]);
			const charlie = new McpClient(process.execPath, [BUS_TS_BIN, "mcp", "--backend", backend, "--path", path, "--agent", "cursor", "--name", "charlie"]);
			try {
				await alice.request("initialize", {});
				await bob.request("initialize", {});
				await charlie.request("initialize", {});
				await alice.request("tools/call", { name: "peer_sessions", arguments: {} });
				await bob.request("tools/call", { name: "peer_sessions", arguments: {} });
				await charlie.request("tools/call", { name: "peer_sessions", arguments: {} });

				// Tool count stays strictly at 8 (0 new tools in Slice 6)
				const list = await alice.request("tools/list");
				expect((list.result as { tools: unknown[] }).tools).toHaveLength(8);

				// MCP blocks `.env` AND symlinks outright
				const envRes = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", text: "env", attachments: [{ path: envPath }] },
				});
				expect((envRes.result as { isError?: boolean }).isError).toBe(true);
				expect((envRes.result as { content: { text: string }[] }).content[0]!.text).toContain("sensitive_attachment_blocked");

				const linkRes = await alice.request("tools/call", {
					name: "peer_send",
					arguments: { to: "bob", text: "link", attachments: [{ path: linkPath }] },
				});
				expect((linkRes.result as { isError?: boolean }).isError).toBe(true);
				expect((linkRes.result as { content: { text: string }[] }).content[0]!.text).toContain("sensitive_attachment_blocked");

				// Send DM with 3 attachments: regular patch file, large 20 KB inline text, and binary PNG
				const bigText = "L".repeat(20_000);
				const okSend = await alice.request("tools/call", {
					name: "peer_send",
					arguments: {
						to: "bob",
						text: "review attachments",
						attachments: [
							{ path: patchPath },
							{ text: bigText, name: "big.log" },
							{ path: pngPath },
						],
					},
				});
				expect((okSend.result as { isError?: boolean }).isError).toBeUndefined();

				// Bob reads message summary (compact metadata, no base64)
				const bobMsg = await bob.request("tools/call", {
					name: "peer_receive",
					arguments: { id: 1 },
				});
				const bobMsgText = (bobMsg.result as { content: { text: string }[] }).content[0]!.text;
				expect(bobMsgText).toContain("[attachments: #0 change.patch");
				expect(bobMsgText).toContain("#1 big.log");
				expect(bobMsgText).toContain("#2 snap.png");

				// Bob previews patch (#0), truncated 16 KB text (#1), and binary PNG hint (#2)
				const p0 = await bob.request("tools/call", { name: "peer_receive", arguments: { id: 1, attachment_index: 0 } });
				expect((p0.result as { content: { text: string }[] }).content[0]!.text).toContain("+fixed auth");

				const p1 = await bob.request("tools/call", { name: "peer_receive", arguments: { id: 1, attachment_index: 1 } });
				expect((p1.result as { content: { text: string }[] }).content[0]!.text).toContain("truncated at 16384 bytes");

				const p2 = await bob.request("tools/call", { name: "peer_receive", arguments: { id: 1, attachment_index: 2 } });
				expect((p2.result as { content: { text: string }[] }).content[0]!.text).toContain("peer-bus attach 1 2 --out snap.png");

				// Bystander Charlie cannot read Alice<->Bob DM attachment
				const cDeny = await charlie.request("tools/call", { name: "peer_receive", arguments: { id: 1, attachment_index: 0 } });
				expect((cDeny.result as { isError?: boolean }).isError).toBe(true);
			} finally {
				await alice.close();
				await bob.close();
				await charlie.close();
			}
		});
	});
}
