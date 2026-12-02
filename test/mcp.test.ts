import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
		expect(toolNames).toContain("peer_sessions");
		expect(toolNames).toContain("peer_send");
		expect(toolNames).toContain("peer_receive");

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
	});
}
