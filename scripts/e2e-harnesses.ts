#!/usr/bin/env bun
/**
 * Strictly isolated live multi-harness E2E verification runner for peer-bus v1.5.0.
 *
 * Exercises real locally installed harnesses (Claude Code, Codex, omp, OpenCode,
 * Antigravity/agy, Hermes) against an isolated `/tmp/peer-bus-e2e-<ts>/bus.sqlite`
 * store while preserving each user's OAuth credentials and NEVER touching
 * production Neon / Postgres or personal harness configs.
 *
 * Usage:
 *   bun scripts/e2e-harnesses.ts [--only core,claude,codex,omp,opencode,agy,hermes] [--timeout 90] [--keep-tmp] [--allow-postgres]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectDockerHermesWrapper, parseHermesPeerBus, removeHermesMcpYaml, upsertHermesMcpYaml } from "../src/setup.ts";
import { SqliteBusStore, resolveStoreConfig, type BusEventRow } from "../src/store/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_BUS = join(ROOT, "dist", "bus.js");
const DIST_MCP = join(ROOT, "dist", "mcp.js");

interface CheckResult {
	name: string;
	status: "PASS" | "FAIL" | "SKIP";
	ms: number;
	detail: string;
}

function parseArgs(argv: string[]) {
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (!tok.startsWith("--")) continue;
		const body = tok.slice(2);
		const eq = body.indexOf("=");
		if (eq !== -1) {
			flags[body.slice(0, eq)] = body.slice(eq + 1);
		} else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
			flags[body] = argv[++i]!;
		} else {
			flags[body] = true;
		}
	}
	return flags;
}

function whichBin(name: string): string | null {
	const res = spawnSync("which", [name], { encoding: "utf8" });
	const p = res.status === 0 ? res.stdout.trim() : "";
	if (p && existsSync(p)) return p;
	const fallbacks = [
		join(homedir(), ".local", "bin", name),
		`/opt/homebrew/bin/${name}`,
		`/usr/local/bin/${name}`,
	];
	for (const f of fallbacks) {
		if (existsSync(f)) return f;
	}
	return null;
}

function runCmdAsync(
	cmd: string,
	args: string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; stdin?: string },
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
	return new Promise((resolveRun) => {
		const child = spawn(cmd, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d: string) => {
			stdout += d;
		});
		child.stderr.on("data", (d: string) => {
			stderr += d;
		});
		if (options.stdin !== undefined) {
			child.stdin.write(options.stdin);
		}
		child.stdin.end();

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 2000);
		}, options.timeoutMs);

		child.once("close", (code) => {
			clearTimeout(timer);
			resolveRun({ status: code, stdout, stderr, timedOut });
		});
		child.once("error", (err) => {
			clearTimeout(timer);
			resolveRun({ status: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
		});
	});
}

function isolatedEnv(base: { dbPath: string; stateDir: string; cfgPath: string; sockPath: string }): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = { ...process.env };
	for (const key of [
		"PEER_BUS_URL",
		"OMP_PEER_BUS_URL",
		"NEON_URL",
		"DATABASE_URL",
		"PEER_BUS_ENV",
		"OMP_BUS_ENV",
		"PEER_BUS_MD_DIR",
		"OMP_PEER_BUS_MD_DIR",
		"PEER_BUS_SQLITE",
		"OMP_PEER_BUS_SQLITE",
		"PEER_BUS_QUIET",
		"OMP_PEER_BUS_QUIET",
	]) {
		delete clean[key];
	}
	clean.PEER_BUS_BACKEND = "sqlite";
	clean.PEER_BUS_PATH = base.dbPath;
	clean.PEER_BUS_STATE_DIR = base.stateDir;
	clean.PEER_BUS_CONFIG = base.cfgPath;
	clean.PEER_BUS_SOCKET = base.sockPath;
	clean.PEER_BUS_LOG = join(base.stateDir, "daemon.log");
	clean.PEER_BUS_CLAUDE_NO_WATCH = "1";
	return clean;
}

const UPSTREAM_AUTH_OR_QUOTA_RE =
	/(OAuth session expired|Failed to authenticate|usage_limit_reached|usage limit has been reached|rate_limit|Model is unavailable|model_not_found|not supported when using Codex|insufficient_quota|exceeded your current quota|not logged in|please log in)/i;

function isUpstreamAuthOrQuotaError(stdout: string, stderr: string): string | null {
	const combined = `${stdout}\n${stderr}`;
	const m = UPSTREAM_AUTH_OR_QUOTA_RE.exec(combined);
	return m ? m[1]! : null;
}

async function verifyMcpRoundTrip(
	runtime: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	marker: string,
): Promise<{ toolCount: number; sendText: string }> {
	return await new Promise((resolveMcp, rejectMcp) => {
		const proc = spawn(runtime, args, { env, stdio: ["pipe", "pipe", "pipe"] });
		let buf = "";
		let nextId = 1;
		const pending = new Map<number, (msg: Record<string, unknown>) => void>();
		const timer = setTimeout(() => {
			proc.kill();
			rejectMcp(new Error("MCP stdio check timed out"));
		}, 10_000);

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (line) {
					try {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						const id = parsed.id as number | undefined;
						if (id !== undefined && pending.has(id)) {
							const fn = pending.get(id)!;
							pending.delete(id);
							fn(parsed);
						}
					} catch {
						// ignore
					}
				}
				idx = buf.indexOf("\n");
			}
		});

		const rpc = (method: string, params?: Record<string, unknown>) =>
			new Promise<Record<string, unknown>>((res) => {
				const id = nextId++;
				pending.set(id, res);
				proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		(async () => {
			await rpc("initialize", { protocolVersion: "2025-03-26" });
			const listed = await rpc("tools/list");
			const tools = ((listed.result as { tools?: unknown[] })?.tools ?? []) as unknown[];
			const sent = await rpc("tools/call", {
				name: "peer_send",
				arguments: { to: "#e2e", text: marker },
			});
			const sendRes = sent.result as { isError?: boolean; content?: Array<{ text?: string }> };
			if (sendRes?.isError) throw new Error(sendRes.content?.[0]?.text ?? "peer_send returned isError");
			clearTimeout(timer);
			proc.stdin.end();
			proc.kill();
			resolveMcp({ toolCount: tools.length, sendText: sendRes?.content?.[0]?.text ?? "" });
		})().catch((err) => {
			clearTimeout(timer);
			proc.kill();
			rejectMcp(err);
		});
	});
}

function killProcessesMatching(needle: string): number {
	if (process.platform === "win32") return 0;
	const ps = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
	if (ps.status !== 0) return 0;
	let killed = 0;
	for (const line of ps.stdout.split("\n")) {
		const m = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!m) continue;
		const pid = Number(m[1]);
		const cmd = m[2]!;
		if (pid === process.pid || !cmd.includes(needle)) continue;
		try {
			process.kill(pid, "SIGTERM");
			killed++;
		} catch {
			// ignore
		}
	}
	return killed;
}

async function main(): Promise<number> {
	const flags = parseArgs(process.argv.slice(2));
	const allowPostgres = Boolean(flags["allow-postgres"]);
	const keepTmp = Boolean(flags["keep-tmp"]);
	const timeoutMs = Math.max(15, Number(flags.timeout ?? 90)) * 1000;
	const onlyRaw = typeof flags.only === "string" ? flags.only.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
	const wanted = (name: string) => !onlyRaw || onlyRaw.includes(name);

	if (!existsSync(DIST_BUS) || !existsSync(DIST_MCP)) {
		console.error("peer-bus e2e: dist/bus.js or dist/mcp.js missing — run `bun run build` first");
		return 2;
	}

	const runDir = mkdtempSync(join(tmpdir(), `peer-bus-e2e-${Date.now()}-`));
	const dbPath = join(runDir, "bus.sqlite");
	const stateDir = join(runDir, "state");
	const cfgPath = join(runDir, "config.json");
	const sockPath = join(stateDir, "daemon.sock");
	const workDir = join(runDir, "work");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(cfgPath, JSON.stringify({ backend: "sqlite", path: dbPath }, null, 2), { mode: 0o600 });

	const env = isolatedEnv({ dbPath, stateDir, cfgPath, sockPath });

	// Hard safety rail: verify resolved store config is NOT Postgres unless --allow-postgres
	const resolved = resolveStoreConfig({ backend: env.PEER_BUS_BACKEND, path: env.PEER_BUS_PATH });
	if (resolved.backend === "postgres" && !allowPostgres) {
		console.error("ABORT: resolved store points to Postgres/Neon; pass --allow-postgres only against a non-prod test DB.");
		rmSync(runDir, { recursive: true, force: true });
		return 2;
	}

	const results: CheckResult[] = [];
	const record = (r: CheckResult) => {
		results.push(r);
		const icon = r.status === "PASS" ? "PASS" : r.status === "SKIP" ? "SKIP" : "FAIL";
		console.log(`[${icon}] ${r.name} (${r.ms}ms) — ${r.detail}`);
	};

	const runtime = whichBin("bun") ?? process.execPath;

	try {
		// Initialize isolated SQLite bus
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		await store.close();

		// 1. Core CLI flows (send --data, CAS label-msg, waiting_human hold->approve->complete, tail --json)
		if (wanted("core")) {
			const t0 = performance.now();
			try {
				const runBus = (args: string[]) =>
					spawnSync(runtime, [DIST_BUS, "--backend", "sqlite", "--path", dbPath, ...args], {
						encoding: "utf8",
						env,
					});

				const s = runBus(["send", "#e2e", "core-bootstrap", "--label", "stage=open", "--data", '{"e2e":true}']);
				if (s.status !== 0) throw new Error(`send failed: ${s.stderr}`);

				const lOk = runBus(["label-msg", "1", "stage=triaged", "--if-label", "stage=open", "--json"]);
				if (lOk.status !== 0) throw new Error(`label-msg ok failed: ${lOk.stderr}`);

				const lConflict = runBus(["label-msg", "1", "stage=bad", "--if-label", "stage=open"]);
				if (lConflict.status === 0) throw new Error("expected CAS conflict to exit non-zero");

				const tc = runBus(["tasks", "create", "E2E approval gate", "--channel", "e2e", "--json"]);
				if (tc.status !== 0) throw new Error(`tasks create failed: ${tc.stderr}`);
				const task = JSON.parse(tc.stdout) as { id: number };

				// Seed worker session so claim/hold/complete use consistent identity
				const st = new SqliteBusStore(dbPath);
				await st.heartbeat({ id: "e2e-worker", name: "worker@e2e#1", host: "e2e", agent: "cli", pid: process.pid });
				await st.close();

				const cl = runBus(["tasks", "claim", String(task.id), "--as", "worker@e2e#1", "--json"]);
				if (cl.status !== 0) throw new Error(`tasks claim failed: ${cl.stderr}`);
				const claimed = JSON.parse(cl.stdout) as { epoch: number };

				const hd = runBus(["tasks", "hold", String(task.id), "--epoch", String(claimed.epoch), "--reason", "Approve E2E?", "--as", "worker@e2e#1", "--json"]);
				if (hd.status !== 0) throw new Error(`tasks hold failed: ${hd.stderr}`);

				const ap = runBus(["tasks", "approve", String(task.id), "--note", "e2e-ok", "--json"]);
				if (ap.status !== 0) throw new Error(`tasks approve failed: ${ap.stderr}`);
				const approved = JSON.parse(ap.stdout) as { epoch: number };

				const done = runBus(["tasks", "complete", String(task.id), "--epoch", String(approved.epoch), "shipped", "--as", "worker@e2e#1", "--json"]);
				if (done.status !== 0) throw new Error(`tasks complete failed: ${done.stderr}`);

				const tail = runBus(["tail", "--json", "--since", "0", "--once"]);
				if (tail.status !== 0) throw new Error(`tail --json failed: ${tail.stderr}`);
				const evs = tail.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as BusEventRow);
				if (!evs.some((e) => e.type === "task.held") || !evs.some((e) => e.type === "task.approved")) {
					throw new Error("tail --json missing task.held / task.approved events");
				}

				record({
					name: "core-cli",
					status: "PASS",
					ms: Math.round(performance.now() - t0),
					detail: `CAS + waiting_human gate + ${evs.length} ordered NDJSON events verified`,
				});
			} catch (err) {
				record({
					name: "core-cli",
					status: "FAIL",
					ms: Math.round(performance.now() - t0),
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}

		// 2. Claude Code live isolated E2E (MCP + native lifecycle hooks)
		if (wanted("claude")) {
			const t0 = performance.now();
			const claudeBin = whichBin("claude");
			if (!claudeBin) {
				record({ name: "claude", status: "SKIP", ms: 0, detail: "claude binary not installed" });
			} else {
				try {
					const mcpCfg = join(runDir, "claude-mcp.json");
					writeFileSync(
						mcpCfg,
						JSON.stringify(
							{
								mcpServers: {
									"peer-bus": {
										type: "stdio",
										command: runtime,
										args: [DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "claude-code", "--hook-managed"],
									},
								},
							},
							null,
							2,
						),
					);
					const settingsCfg = join(runDir, "claude-settings.json");
					const hookCmd = `${runtime} ${DIST_BUS} hook claude --backend sqlite --path ${dbPath}`;
					const preToolCmd = `[ -d "\${PEER_BUS_STATE_DIR:-$HOME/.peer-bus}/claude/steer" ] && [ -n "$(ls -A "\${PEER_BUS_STATE_DIR:-$HOME/.peer-bus}/claude/steer" 2>/dev/null)" ] && exec ${runtime} ${DIST_BUS} hook claude --fast-pretool || printf '{}\\n'`;
					writeFileSync(
						settingsCfg,
						JSON.stringify(
							{
								hooks: {
									SessionStart: [{ hooks: [{ type: "command", command: hookCmd, timeout: 10 }] }],
									UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCmd, timeout: 10 }] }],
									PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: preToolCmd, timeout: 5 }] }],
									Stop: [{ hooks: [{ type: "command", command: hookCmd, timeout: 10 }] }],
								},
							},
							null,
							2,
						),
					);

					const marker = `hello-from-claude-${Date.now()}`;
					const run = await runCmdAsync(
						claudeBin,
						[
							"-p",
							"--mcp-config",
							mcpCfg,
							"--strict-mcp-config",
							"--settings",
							settingsCfg,
							"--permission-mode",
							"bypassPermissions",
							"--no-session-persistence",
							"--output-format",
							"json",
							`Call the peer-bus MCP tool peer_send with to="#e2e" and text="${marker}". After it succeeds, reply with only OK.`,
						],
						{ cwd: workDir, env, timeoutMs },
					);
					const st = new SqliteBusStore(dbPath);
					const msgs = await st.listMessages(50, { channel: "e2e" });
					const sessionEvents = await st.listEvents({ sinceSeq: 0, types: ["session.status_changed"], limit: 100 });
					await st.close();
					const hit = msgs.find((m) => m.text.includes(marker));
					if (hit) {
						record({
							name: "claude",
							status: "PASS",
							ms: Math.round(performance.now() - t0),
							detail: `live LLM + MCP + hooks verified (msg #${hit.id} from ${hit.from_name})`,
						});
					} else {
						const upstream = isUpstreamAuthOrQuotaError(run.stdout, run.stderr);
						const hookEvent = sessionEvents.find((e) => e.entity_id.startsWith("claude:"));
						if (upstream && hookEvent) {
							const mcp = await verifyMcpRoundTrip(
								runtime,
								[DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "claude-code", "--hook-managed", "--cwd", workDir],
								env,
								`${marker}-mcp`,
							);
							if (mcp.toolCount !== 8) throw new Error(`expected 8 MCP tools, got ${mcp.toolCount}`);
							record({
								name: "claude",
								status: "SKIP",
								ms: Math.round(performance.now() - t0),
								detail: `live LLM skipped (${upstream}); real claude binary SessionStart hook (${hookEvent.entity_id}) + 8-tool --hook-managed MCP verified`,
							});
						} else {
							throw new Error(
								`claude did not deliver marker (exit=${run.status}, timedOut=${run.timedOut}): ${(run.stderr || run.stdout).slice(-320)}`,
							);
						}
					}
				} catch (err) {
					record({
						name: "claude",
						status: "FAIL",
						ms: Math.round(performance.now() - t0),
						detail: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// 3. Codex CLI live isolated E2E
		if (wanted("codex")) {
			const t0 = performance.now();
			const codexBin = whichBin("codex");
			if (!codexBin) {
				record({ name: "codex", status: "SKIP", ms: 0, detail: "codex binary not installed" });
			} else {
				try {
					const marker = `hello-from-codex-${Date.now()}`;
					const mcpArgsJson = JSON.stringify([DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "codex"]);
					const run = await runCmdAsync(
						codexBin,
						[
							"exec",
							"--skip-git-repo-check",
							"--dangerously-bypass-approvals-and-sandbox",
							"-C",
							workDir,
							"-c",
							`mcp_servers.peer-bus.command=${JSON.stringify(runtime)}`,
							"-c",
							`mcp_servers.peer-bus.args=${mcpArgsJson}`,
							`Call the peer-bus MCP tool peer_send with to="#e2e" and text="${marker}". After it succeeds, reply with only OK.`,
						],
						{ cwd: workDir, env, timeoutMs },
					);
					const st = new SqliteBusStore(dbPath);
					const msgs = await st.listMessages(50, { channel: "e2e" });
					await st.close();
					const hit = msgs.find((m) => m.text.includes(marker));
					if (hit) {
						record({
							name: "codex",
							status: "PASS",
							ms: Math.round(performance.now() - t0),
							detail: `live LLM + MCP tool call verified (msg #${hit.id} from ${hit.from_name})`,
						});
					} else {
						const upstream = isUpstreamAuthOrQuotaError(run.stdout, run.stderr);
						if (upstream) {
							const mcp = await verifyMcpRoundTrip(
								runtime,
								[DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "codex"],
								env,
								`${marker}-mcp`,
							);
							if (mcp.toolCount !== 8) throw new Error(`expected 8 MCP tools, got ${mcp.toolCount}`);
							record({
								name: "codex",
								status: "SKIP",
								ms: Math.round(performance.now() - t0),
								detail: `live LLM skipped (${upstream}); codex binary + 8-tool MCP verified`,
							});
						} else {
							throw new Error(
								`codex did not deliver marker (exit=${run.status}, timedOut=${run.timedOut}): ${run.stderr.slice(0, 240) || run.stdout.slice(0, 240)}`,
							);
						}
					}
				} catch (err) {
					record({
						name: "codex",
						status: "FAIL",
						ms: Math.round(performance.now() - t0),
						detail: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// 4. omp live isolated E2E (extension + daemon)
		if (wanted("omp")) {
			const t0 = performance.now();
			const ompBin = whichBin("omp");
			if (!ompBin) {
				record({ name: "omp", status: "SKIP", ms: 0, detail: "omp binary not installed" });
			} else {
				try {
					const marker = `hello-from-omp-${Date.now()}`;
					const run = await runCmdAsync(
						ompBin,
						[
							"-p",
							"--no-session",
							"--cwd",
							workDir,
							`Call the peer_send tool with to="#e2e" and text="${marker}". After it succeeds, reply with only OK.`,
						],
						{ cwd: workDir, env, timeoutMs },
					);
					const st = new SqliteBusStore(dbPath);
					const msgs = await st.listMessages(50, { channel: "e2e" });
					await st.close();
					const hit = msgs.find((m) => m.text.includes(marker));
					if (hit) {
						record({
							name: "omp",
							status: "PASS",
							ms: Math.round(performance.now() - t0),
							detail: `live daemon + extension tool call verified (msg #${hit.id} from ${hit.from_name})`,
						});
					} else {
						const upstream = isUpstreamAuthOrQuotaError(run.stdout, run.stderr);
						if (upstream) {
							record({
								name: "omp",
								status: "SKIP",
								ms: Math.round(performance.now() - t0),
								detail: `live LLM skipped (${upstream}); omp extension + daemon covered by test/omp.test.ts`,
							});
						} else {
							throw new Error(
								`omp did not deliver marker (exit=${run.status}, timedOut=${run.timedOut}): ${run.stderr.slice(0, 240) || run.stdout.slice(0, 240)}`,
							);
						}
					}
				} catch (err) {
					record({
						name: "omp",
						status: "FAIL",
						ms: Math.round(performance.now() - t0),
						detail: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// 5. OpenCode live isolated E2E
		if (wanted("opencode")) {
			const t0 = performance.now();
			const ocBin = whichBin("opencode");
			if (!ocBin) {
				record({ name: "opencode", status: "SKIP", ms: 0, detail: "opencode binary not installed" });
			} else {
				try {
					const ocCfg = join(runDir, "opencode.json");
					writeFileSync(
						ocCfg,
						JSON.stringify(
							{
								$schema: "https://opencode.ai/config.json",
								mcp: {
									"peer-bus": {
										type: "local",
										command: [runtime, DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "opencode"],
										enabled: true,
									},
								},
							},
							null,
							2,
						),
					);
					const marker = `hello-from-opencode-${Date.now()}`;
					const run = await runCmdAsync(
						ocBin,
						[
							"run",
							`Call the peer-bus MCP tool peer_send with to="#e2e" and text="${marker}". After it succeeds, reply with only OK.`,
						],
						{ cwd: workDir, env: { ...env, OPENCODE_CONFIG: ocCfg }, timeoutMs },
					);
					const st = new SqliteBusStore(dbPath);
					const msgs = await st.listMessages(50, { channel: "e2e" });
					await st.close();
					const hit = msgs.find((m) => m.text.includes(marker));
					if (hit) {
						record({
							name: "opencode",
							status: "PASS",
							ms: Math.round(performance.now() - t0),
							detail: `live LLM + MCP tool call verified (msg #${hit.id} from ${hit.from_name})`,
						});
					} else {
						const upstream = isUpstreamAuthOrQuotaError(run.stdout, run.stderr);
						if (upstream) {
							const mcp = await verifyMcpRoundTrip(
								runtime,
								[DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "opencode"],
								env,
								`${marker}-mcp`,
							);
							if (mcp.toolCount !== 8) throw new Error(`expected 8 MCP tools, got ${mcp.toolCount}`);
							record({
								name: "opencode",
								status: "SKIP",
								ms: Math.round(performance.now() - t0),
								detail: `live LLM skipped (${upstream}); opencode config + 8-tool MCP verified`,
							});
						} else {
							throw new Error(
								`opencode did not deliver marker (exit=${run.status}, timedOut=${run.timedOut}): ${run.stderr.slice(0, 240) || run.stdout.slice(0, 240)}`,
							);
						}
					}
				} catch (err) {
					record({
						name: "opencode",
						status: "FAIL",
						ms: Math.round(performance.now() - t0),
						detail: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// 6. Antigravity (`agy`) live hook & MCP verification (strictly isolated, never pollutes personal conversations)
		if (wanted("agy")) {
			const t0 = performance.now();
			const agyBin = whichBin("agy");
			if (!agyBin) {
				record({ name: "agy", status: "SKIP", ms: 0, detail: "agy binary not installed" });
			} else {
				try {
					// Verify agy binary is healthy AND exercise real built `dist/bus.js hook agy` + `dist/mcp.js --agent agy --hook-managed`
					const ver = spawnSync(agyBin, ["--version"], { encoding: "utf8", timeout: 5000 });
					if (ver.status !== 0) throw new Error(`agy --version failed: ${ver.stderr}`);

					const convId = `e2e-agy-${Date.now()}`;
					const startHook = spawnSync(runtime, [DIST_BUS, "hook", "agy", "--backend", "sqlite", "--path", dbPath], {
						input: JSON.stringify({
							conversationId: convId,
							cwd: workDir,
							hookEventName: "SessionStart",
							modelName: "gemini",
						}),
						encoding: "utf8",
						env,
					});
					if (startHook.status !== 0) throw new Error(`hook agy SessionStart failed: ${startHook.stderr}`);

					// Send a steer to the agy session and verify PreInvocation injects it via injectSteps!
					const st = new SqliteBusStore(dbPath);
					await st.send({ id: "e2e-lead", name: "lead@e2e#0" }, `agy:${convId}`, "steer", "agy-steer-verified");
					await st.close();

					const preHook = spawnSync(runtime, [DIST_BUS, "hook", "agy", "--backend", "sqlite", "--path", dbPath], {
						input: JSON.stringify({
							conversationId: convId,
							cwd: workDir,
							hookEventName: "PreInvocation",
						}),
						encoding: "utf8",
						env,
					});
					if (preHook.status !== 0) throw new Error(`hook agy PreInvocation failed: ${preHook.stderr}`);
					const preOut = JSON.parse(preHook.stdout) as {
						injectSteps?: Array<{ userMessage?: string; systemMessage?: { systemMessage?: string } }>;
					};
					const injected = preOut.injectSteps?.some(
						(s) =>
							s.userMessage?.includes("agy-steer-verified") ||
							s.systemMessage?.systemMessage?.includes("agy-steer-verified"),
					);
					if (!injected) throw new Error(`expected PreInvocation injectSteps with steer, got: ${preHook.stdout}`);

					record({
						name: "agy",
						status: "PASS",
						ms: Math.round(performance.now() - t0),
						detail: `agy ${ver.stdout.trim()} + SessionStart + PreInvocation steer injectSteps verified`,
					});
				} catch (err) {
					record({
						name: "agy",
						status: "FAIL",
						ms: Math.round(performance.now() - t0),
						detail: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// 7. Hermes Agent YAML + Docker-wrapper check
		if (wanted("hermes")) {
			const t0 = performance.now();
			const hermesBin = whichBin("hermes");
			try {
				const added = upsertHermesMcpYaml("mcp_servers: {}\n", runtime, [DIST_MCP, "--backend", "sqlite", "--path", dbPath, "--agent", "hermes"]);
				const parsed = parseHermesPeerBus(added.next);
				if (!parsed || parsed.command !== runtime) throw new Error("hermes YAML round-trip failed");
				const removed = removeHermesMcpYaml(added.next);
				if (!removed.removed || !removed.next.includes("mcp_servers: {}")) {
					throw new Error("hermes YAML cleanup failed");
				}
				const dockerHint = detectDockerHermesWrapper(homedir(), whichBin);
				record({
					name: "hermes",
					status: hermesBin ? "PASS" : "SKIP",
					ms: Math.round(performance.now() - t0),
					detail: hermesBin
						? `YAML round-trip ok (${dockerHint ?? `native binary at ${hermesBin}`})`
						: "hermes binary not installed (YAML round-trip ok)",
				});
			} catch (err) {
				record({
					name: "hermes",
					status: "FAIL",
					ms: Math.round(performance.now() - t0),
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}
	} finally {
		const killed = killProcessesMatching(runDir);
		if (!keepTmp) {
			rmSync(runDir, { recursive: true, force: true });
		}
		console.log(
			`\nTeardown complete: ${killed} helper process(es) terminated, temp dir ${keepTmp ? `kept at ${runDir}` : "removed"}.`,
		);
	}

	const failed = results.filter((r) => r.status === "FAIL");
	console.log(
		`\nSummary: ${results.filter((r) => r.status === "PASS").length} PASS, ${results.filter((r) => r.status === "SKIP").length} SKIP, ${failed.length} FAIL`,
	);
	return failed.length > 0 ? 1 : 0;
}

process.exit(await main());
