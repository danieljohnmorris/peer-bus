#!/usr/bin/env bun
/**
 * peer-bus — talk to coding agent sessions across harnesses and machines.
 *
 *   peer-bus setup                      auto-configure installed coding agents
 *   peer-bus doctor                     check runtime, store, and harness configs
 *   peer-bus uninstall                  remove peer-bus from harness configs
 *   peer-bus mcp [--agent <harness>]    run the stdio MCP server
 *   peer-bus roster                     who is running, harness, model, what they're doing
 *   peer-bus send <to> <text>           send a message (to = name, id, host:<h>, all, last)
 *   peer-bus ask  <to> <text>           send a question and wait for the answer
 *   peer-bus inbox                      recent traffic involving a session
 *   peer-bus tail                       follow traffic live
 *   peer-bus label <text> --as <me>     set what this session is working on
 *   peer-bus migrate | prune | stats
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { startBoardCompatServer } from "../src/board-compat.ts";
import { runAgyHook, runAgySidecar, runAgyWatch } from "../src/agy.ts";
import { runClaudeFastPreToolUse, runClaudeHook, runClaudeWatch } from "../src/claude.ts";
import { runCodexHook, runCodexWatch } from "../src/codex.ts";
import {
	initNodeSecret,
	installNodeLaunchd,
	installNodeSystemd,
	runNodeDaemon,
	sendNodeControl,
} from "../src/node.ts";
import { normalizeRepoSlug } from "../src/node-policy.ts";
import {
	VALID_AGENT_HARNESSES,
	VALID_SYNC_MODES,
	type OffloadAgentHarness,
	type OffloadMode,
	type OffloadSyncMode,
} from "../src/node-spec.ts";
import { runOffload } from "../src/offload.ts";
import { deliverViaRexDoorbell } from "../src/rex.ts";
import { waitForUrgentWake } from "../src/wake.ts";
import { formatByteSize, prepareAttachments } from "../src/attachments.ts";
import { flagList, flagString, parseCliArgs, type ParsedCliArgs } from "../src/cli-args.ts";
import {
	formatChannels,
	formatMessage,
	formatRoster,
	formatScheduled,
	formatTaskDetail,
	formatTasks,
} from "../src/format.ts";
import {
	normalizeRepoKey,
	syncLocalReservationCache,
} from "../src/reservations.ts";
import {
	assertNoInlineSecrets,
	inferTrustZone,
	scanValueForInjection,
} from "../src/security.ts";
import {
	formatWatchdogReport,
	inspectSwarmHealth,
	isHandoffV1Data,
	validateHandoffV1,
} from "../src/swarm.ts";
import { runMcpServer } from "../src/mcp.ts";
import { startUiServer } from "../src/ui.ts";
import {
	formatDoctorReport,
	formatSetupReport,
	formatUninstallReport,
	maybeReexecUnderBun,
	parseHarnessList,
	runDoctor,
	runSetup,
	runUninstall,
	type InstallMode,
} from "../src/setup.ts";
import {
	BusError,
	clampLeaseSeconds,
	cliIdentity,
	createStore,
	localHost,
	messageMatchesFilter,
	normalizeChannelList,
	notifyTaskApprovalDecision,
	parseDurationSeconds,
	parseLabelConditions,
	parseLabelPairs,
	sessionMatchesRole,
	sleep,
	validateMessageData,
	type BusStore,
	type Identity,
	type SessionProfilePatch,
	type Kind,
	type MessageFilter,
	type ScheduledStatus,
	type TaskFilterStatus,
} from "../src/store/index.ts";

let store: BusStore | undefined;

/** Identity to act as: an existing session when `--as` is given, else a CLI one. */
async function resolveIdentity(bus: BusStore, args: ParsedCliArgs): Promise<Identity> {
	const reference = flagString(args, "as");
	if (!reference) return cliIdentity(flagString(args, "name"));
	const matches = await bus.findSessions(reference);
	if (matches.length === 0) throw new Error(`no session matches '${reference}' — try \`peer-bus roster\``);
	const exact = matches.filter(
		(row) => row.id === reference || row.name.toLowerCase() === reference.toLowerCase(),
	);
	if (exact.length !== 1 && matches.length > 1) {
		throw new Error(
			`'${reference}' is ambiguous: ${matches.map((row) => `${row.name} (${row.id.slice(0, 8)})`).join(", ")}`,
		);
	}
	const row = exact[0] ?? matches[0]!;
	return { id: row.id, name: row.name, host: row.host, cwd: row.cwd, model: row.model, pid: row.pid };
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** Positional text after the recipient, or stdin when the text is `-`. */
async function readStdinText(): Promise<string> {
	return (await readStdin()).replace(/\r?\n$/, "");
}

async function resolveDashArg(raw: string | undefined): Promise<string | undefined> {
	if (raw === undefined) return undefined;
	if (raw === "-") return await readStdinText();
	return raw;
}

async function messageText(args: ParsedCliArgs): Promise<string> {
	const inline = flagString(args, "text");
	const positional = args.positional.join(" ").trim();
	const text = inline ?? positional;
	if (text === "-") return await readStdinText();
	return text;
}

function parseNeedsFlag(raw?: string): number[] | undefined {
	if (!raw) return undefined;
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((s) => Number(s));
}

function parseJsonDataFlag(raw?: string): Record<string, unknown> | undefined {
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new BusError("validation_error", "--data must be valid JSON");
	}
	const validated = validateMessageData(parsed);
	if (validated && isHandoffV1Data(validated)) {
		return validateHandoffV1(validated) as unknown as Record<string, unknown>;
	}
	return validated;
}

async function runTasksCommand(bus: BusStore, args: ParsedCliArgs): Promise<number> {
	const sub = args.positional.shift() ?? "list";
	const rawLabels = flagList(args, "label");
	const labels = rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined;
	const channel = flagString(args, "channel");
	const leaseFlag = flagString(args, "lease");
	const leaseSeconds = leaseFlag ? clampLeaseSeconds(leaseFlag) : undefined;

	switch (sub) {
		case "create": {
			const title = args.positional.join(" ").trim();
			const body = await resolveDashArg(flagString(args, "body"));
			const targetFor = flagString(args, "for");
			if (!args.flags["allow-sensitive"]) {
				assertNoInlineSecrets({ title, body, labels }, "tasks create");
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.createTask(me, {
				title,
				body,
				channel,
				labels,
				needs: parseNeedsFlag(flagString(args, "needs")),
				for: targetFor ?? null,
			});
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`created task #${task.id}: ${task.title}`);
			return 0;
		}
		case "edit":
		case "update": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) {
				throw new Error(
					"tasks edit needs a task id: `peer-bus tasks edit <id> [--title ...] [--body ...] [--needs 1,2|--clear-needs] [--for <target>|--pool]`",
				);
			}
			const title = flagString(args, "title");
			const body = await resolveDashArg(flagString(args, "body"));
			const needsRaw = flagString(args, "needs");
			const clearNeeds = Boolean(args.flags["clear-needs"]);
			const needs = clearNeeds ? [] : needsRaw !== undefined ? parseNeedsFlag(needsRaw) : undefined;
			const forFlag = flagString(args, "for");
			const poolFlag = Boolean(args.flags.pool);
			if (forFlag !== undefined && poolFlag) {
				throw new Error("tasks edit cannot specify both --for and --pool");
			}
			const targetFor = poolFlag ? null : forFlag !== undefined ? forFlag : undefined;
			if (title === undefined && body === undefined && needs === undefined && targetFor === undefined) {
				throw new Error("tasks edit requires --title, --body, --needs/--clear-needs, or --for/--pool");
			}
			if (!args.flags["allow-sensitive"]) {
				assertNoInlineSecrets({ title, body }, "tasks edit");
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.updateTask(id, me, { title, body, needs, for: targetFor });
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else if (task.status === "waiting_human") {
				console.log(`held task #${task.id} (waiting_human — brief edit auto-blocked, epoch ${task.epoch}): ${task.title}`);
			} else {
				console.log(`updated task #${task.id}: ${task.title}`);
			}
			return 0;
		}
		case "assign": {
			const id = Number(args.positional.shift() ?? 0);
			const poolFlag = Boolean(args.flags.pool);
			const targetArg = flagString(args, "for") ?? args.positional.shift();
			if (!id || (!poolFlag && !targetArg)) {
				throw new Error("tasks assign needs id and target or --pool: `peer-bus tasks assign <id> <target|--pool>`");
			}
			if (poolFlag && targetArg) {
				throw new Error("tasks assign cannot specify both a target and --pool");
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.assignTask(id, me, { for: poolFlag ? null : targetArg! });
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else if (poolFlag) console.log(`returned task #${task.id} to open pool: ${task.title}`);
			else console.log(`assigned task #${task.id} to ${targetArg}: ${task.title}`);
			return 0;
		}
		case "list":
		case "ls": {
			const status = (flagString(args, "status") ?? "all") as TaskFilterStatus;
			const limit = Number(flagString(args, "limit") ?? 100);
			const all = await bus.listTasks({ status: "all", limit: 500 });
			const rows = await bus.listTasks({ status, channel, labels, limit });
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else console.log(formatTasks(rows, all));
			return 0;
		}
		case "get": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) throw new Error("tasks get needs a task id: `peer-bus tasks get <id>`");
			const task = await bus.getTask(id);
			if (!task) throw new BusError("task_not_found", `task #${id} not found`);
			const all = await bus.listTasks({ status: "all", limit: 500 });
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(formatTaskDetail(task, all));
			return 0;
		}
		case "claim": {
			const idTok = args.positional.shift();
			const id = idTok ? Number(idTok) : undefined;
			const me = await resolveIdentity(bus, args);
			const waitFlag = flagString(args, "wait");
			const waitMs = waitFlag ? parseDurationSeconds(waitFlag) * 1000 : 0;
			const targetFor = flagString(args, "for");
			const force = Boolean(args.flags.force);
			const deadline = Date.now() + waitMs;
			for (;;) {
				try {
					const task = await bus.claimTask(me, {
						id,
						channel,
						labels,
						leaseSeconds,
						for: targetFor,
						force,
					});
					if (task) {
						if (args.flags.json) console.log(JSON.stringify(task, null, 2));
						else console.log(`claimed task #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`);
						return 0;
					}
				} catch (error) {
					if (
						waitMs > 0 &&
						error instanceof BusError &&
						(error.code === "task_not_ready" || error.code === "task_already_claimed")
					) {
						// wait and retry until deadline
					} else {
						throw error;
					}
				}
				if (Date.now() >= deadline) {
					if (args.flags.json) console.log("null");
					else console.log("peer-bus: no ready task available to claim");
					return 3;
				}
				await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
			}
		}
		case "reserve": {
			const paths = [...args.positional, ...flagList(args, "file")];
			if (paths.length === 0) {
				throw new Error("tasks reserve needs at least one path: `peer-bus tasks reserve src/auth/ [--lease 15m]`");
			}
			const me = await resolveIdentity(bus, args);
			const reserveBody = await resolveDashArg(flagString(args, "body"));
			const task = await bus.reserveTask(me, {
				paths,
				repo: normalizeRepoKey(flagString(args, "repo"), me.cwd ?? process.cwd()),
				title: flagString(args, "title") ?? flagString(args, "reason"),
				body: reserveBody,
				channel,
				labels,
				exclusive: !Boolean(args.flags.shared),
				leaseSeconds,
			});
			try {
				syncLocalReservationCache(await bus.listTasks({ status: "all", limit: 200 }));
			} catch {
				// best effort
			}
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else {
				console.log(
					`reserved task #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${paths.join(", ")}`,
				);
			}
			return 0;
		}
		case "renew": {
			const id = Number(args.positional.shift() ?? 0);
			const epoch = Number(flagString(args, "epoch") ?? NaN);
			if (!id || !Number.isInteger(epoch)) {
				throw new Error("tasks renew needs id and --epoch: `peer-bus tasks renew <id> --epoch <n>`");
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.renewTask(id, epoch, me, leaseSeconds);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`renewed task #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at})`);
			return 0;
		}
		case "complete":
		case "fail": {
			const id = Number(args.positional.shift() ?? 0);
			const epoch = Number(flagString(args, "epoch") ?? NaN);
			if (!id || !Number.isInteger(epoch)) {
				throw new Error(`tasks ${sub} needs id and --epoch: \`peer-bus tasks ${sub} <id> --epoch <n> [<text>]\``);
			}
			const me = await resolveIdentity(bus, args);
			const text = await messageText(args);
			const task =
				sub === "complete"
					? await bus.completeTask(id, epoch, me, text || null)
					: await bus.failTask(id, epoch, me, text || null);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`${sub === "complete" ? "completed" : "failed"} task #${task.id}: ${task.title}`);
			return 0;
		}
		case "release": {
			const id = Number(args.positional.shift() ?? 0);
			const epoch = Number(flagString(args, "epoch") ?? NaN);
			if (!id || !Number.isInteger(epoch)) {
				throw new Error("tasks release needs id and --epoch: `peer-bus tasks release <id> --epoch <n>`");
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.releaseTask(id, epoch, me);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`released task #${task.id}: ${task.title}`);
			return 0;
		}
		case "hold": {
			const id = Number(args.positional.shift() ?? 0);
			const epoch = Number(flagString(args, "epoch") ?? NaN);
			const reason = (await resolveDashArg(flagString(args, "reason"))) ?? (await messageText(args));
			if (!id || !Number.isInteger(epoch)) {
				throw new Error(
					'tasks hold needs id and --epoch: `peer-bus tasks hold <id> --epoch <n> --reason "<prompt|->"`',
				);
			}
			const me = await resolveIdentity(bus, args);
			const task = await bus.holdTask(id, epoch, me, reason);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`held task #${task.id} (waiting_human, epoch ${task.epoch}): ${task.title}`);
			return 0;
		}
		case "approve": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) throw new Error('tasks approve needs a task id: `peer-bus tasks approve <id> [--note "<text|->"]`');
			const me = await resolveIdentity(bus, args);
			const note = (await resolveDashArg(flagString(args, "note"))) ?? (await messageText(args)) ?? undefined;
			const task = await bus.approveTask(id, me, {
				note: note || undefined,
				leaseSeconds,
				force: Boolean(args.flags.force),
			});
			await notifyTaskApprovalDecision(bus, me, task, "approved", note || undefined);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`approved task #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`);
			return 0;
		}
		case "reject": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) throw new Error('tasks reject needs a task id: `peer-bus tasks reject <id> [--note "<text|->"] [--reopen]`');
			const me = await resolveIdentity(bus, args);
			const note = (await resolveDashArg(flagString(args, "note"))) ?? (await messageText(args)) ?? undefined;
			const task = await bus.rejectTask(id, me, {
				note: note || undefined,
				reopen: Boolean(args.flags.reopen),
				force: Boolean(args.flags.force),
			});
			await notifyTaskApprovalDecision(bus, me, task, "rejected", note || undefined);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`rejected task #${task.id} (${task.status}): ${task.title}`);
			return 0;
		}
		case "cancel": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) throw new Error("tasks cancel needs a task id: `peer-bus tasks cancel <id>`");
			const me = await resolveIdentity(bus, args);
			const task = await bus.cancelTask(id, me);
			if (args.flags.json) console.log(JSON.stringify(task, null, 2));
			else console.log(`cancelled task #${task.id}: ${task.title}`);
			return 0;
		}
		case "stalled": {
			const staleReadyMinutes = Number(flagString(args, "stale-ready") ?? 10);
			const [sessions, tasks] = await Promise.all([
				bus.listSessions(200),
				bus.listTasks({ status: "all", limit: 500 }),
			]);
			const report = inspectSwarmHealth(sessions, tasks, {
				staleReadyMinutes: Number.isFinite(staleReadyMinutes) ? staleReadyMinutes : 10,
			});
			if (args.flags.json) console.log(JSON.stringify(report, null, 2));
			else console.log(formatWatchdogReport(report));
			return 0;
		}
		case "run": {
			const cmd = args.afterDash;
			if (cmd.length === 0) {
				throw new Error("tasks run requires a command after `--`: `peer-bus tasks run [<id>] -- <cmd...>`");
			}
			const idTok = args.positional.shift();
			const id = idTok ? Number(idTok) : undefined;
			const me = await resolveIdentity(bus, args);
			const effectiveLease = leaseSeconds ?? clampLeaseSeconds(undefined);
			const task = await bus.claimTask(me, { id, channel, labels, leaseSeconds: effectiveLease });
			if (!task) {
				console.log("peer-bus: no ready task available to run");
				return 3;
			}
			const envRenew = Number(process.env.PEER_BUS_TASK_RENEW_MS ?? "");
			const renewMs =
				Number.isFinite(envRenew) && envRenew >= 50
					? envRenew
					: Math.max(5000, Math.floor(effectiveLease / 3) * 1000);

			let claimLost = false;
			let interrupted = false;
			let killTimer: ReturnType<typeof setTimeout> | null = null;
			let child: ReturnType<typeof spawn> | null = null;

			const killChild = () => {
				if (!child || child.killed || child.exitCode !== null) return;
				try {
					child.kill("SIGTERM");
				} catch {
					// ignore
				}
				killTimer = setTimeout(() => {
					if (child && child.exitCode === null) {
						try {
							child.kill("SIGKILL");
						} catch {
							// ignore
						}
					}
				}, 2000);
				killTimer.unref?.();
			};

			const onSignal = () => {
				interrupted = true;
				killChild();
			};
			process.once("SIGINT", onSignal);
			process.once("SIGTERM", onSignal);

			let outputTail = "";
			const appendOut = (chunk: Buffer | string) => {
				outputTail += chunk.toString();
				if (outputTail.length > 8000) outputTail = outputTail.slice(-4000);
			};

			if (interrupted) {
				process.removeListener("SIGINT", onSignal);
				process.removeListener("SIGTERM", onSignal);
				try {
					await bus.releaseTask(task.id, task.epoch, me);
				} catch {
					// best effort
				}
				return 130;
			}

			child = spawn(cmd[0]!, cmd.slice(1), {
				stdio: ["inherit", "pipe", "pipe"],
				env: {
					...process.env,
					PEER_BUS_TASK_ID: String(task.id),
					PEER_BUS_TASK_EPOCH: String(task.epoch),
					PEER_BUS_TASK_TITLE: task.title,
				},
			});
			child.stdout?.on("data", (chunk: Buffer) => {
				process.stdout.write(chunk);
				appendOut(chunk);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				process.stderr.write(chunk);
				appendOut(chunk);
			});

			const renewTimer = setInterval(() => {
				void bus.renewTask(task.id, task.epoch, me, effectiveLease).catch((error) => {
					if (error instanceof BusError && error.code === "claim_lost") {
						claimLost = true;
						process.stderr.write(`peer-bus: ${error.message} — terminating child process\n`);
						killChild();
					}
				});
			}, renewMs);
			renewTimer.unref?.();

			const activeChild = child;
			const exitCode = await new Promise<number>((resolveExit) => {
				activeChild.once("error", (err) => {
					appendOut(`\n${err.message}`);
					resolveExit(1);
				});
				activeChild.once("exit", (code) => {
					resolveExit(code ?? 1);
				});
			});

			clearInterval(renewTimer);
			if (killTimer) clearTimeout(killTimer);
			process.removeListener("SIGINT", onSignal);
			process.removeListener("SIGTERM", onSignal);

			if (claimLost) return 1;
			if (interrupted) {
				try {
					await bus.releaseTask(task.id, task.epoch, me);
				} catch {
					// best effort
				}
				return 130;
			}
			const tail = outputTail.trim().slice(-4000) || null;
			if (exitCode === 0) {
				await bus.completeTask(task.id, task.epoch, me, tail);
				return 0;
			}
			await bus.failTask(task.id, task.epoch, me, tail ?? `exited with code ${exitCode}`);
			return exitCode;
		}
		default:
			throw new Error(`unknown tasks subcommand '${sub}' (use create, list, get, claim, renew, complete, fail, release, cancel, run)`);
	}
}

const USAGE = [
	"peer-bus — message other coding agent sessions (SQLite, Markdown, or Postgres)",
	"",
	"  setup [--only <list>] [--all] [--dry-run] [--npx|--bunx|--local]",
	"                           configure detected harnesses (claude-code, codex, cursor, opencode, agy, vscode, claude-desktop, hermes, t3-code, omp)",
	"  uninstall [--only <list>] [--dry-run] [--purge]",
	"                           remove peer-bus entries from harness configs (--purge also deletes postgres.env)",
	"  doctor [--json]          check runtime, store, and configured harnesses",
	"  mcp [--agent <harness>]  run the stdio MCP server",
	"  hook agy|claude|codex    handle Antigravity, Claude Code, or Codex CLI lifecycle hooks",
	"  wait-wake --session <id> [--timeout 600] [--rex-block <b>] [--codex-thread <t>]",
	"                           block quietly until urgent mail arrives (exit 2 + stderr for asyncRewake, 0 on timeout)",
	"  wake-rex --block <id> --msg <id>  safe Rex v1.0.1 doorbell (primary screen + idle + allowlisted agent)",
	"  agy-watch | agy-sidecar  push incoming peer messages into Antigravity via agentapi",
	"  claude-watch             spool incoming peer messages for a Claude Code session",
	"",
	"  roster [--limit n] [--role <role>] [--repo <substr>] [--json]",
	"  profile [--role <r>] [--seat <s>] [--cap a,b] --as <session>",
	"  pins [--channel <ch>] [--limit n] [--json]  read pinned blackboard notes (survive prune)",
	"  watchdog [--stale-ready <mins>] [--json]    swarm stall & decisions-needed report",
	"  send <to|#ch|all|last> <text|-> [--kind note|ask|steer] [--channel <ch>] [--label k=v] [--data '{...}'] [--attach <file>] [--allow-sensitive] [--in <dur>|--at <iso>] [--reply-to n] [--as <session>]",
	"  attach <message-id> <index> --out <dest>",
	"  schedule <to|#ch|all|last> <text|-> (--in <dur>|--at <iso>) [--kind note|ask|steer] [--channel <ch>] [--label k=v] [--data '{...}']",
	"  scheduled [list [--status pending|all]] | scheduled cancel <id>",
	"  ask  <to> <text|-> [--wait seconds] [--data '{...}']",
	"  steer <to|#ch|all|last> <text|-> [--channel <ch>] [--label k=v] [--data '{...}'] [--attach <file>] [--in <dur>|--at <iso>] [--as <session>]",
	"  reply <id> <text|->",
	"  react <message-id> <reaction> [--remove] [--as <session>] [--json]",
	"  label-msg <id> [k=v ...] [--unset k ...] [--if-label k=v ...] [--force] [--as <session>] [--json]",
	"  inbox [--limit n] [--channel <ch>] [--thread <id>] [--label k=v] [--search <q>] [--as <session>]",
	"  tail [--json [--since <seq>] [--types <csv>] [--once]] [--channel <ch>] [--label k=v] [--search <q>] [--as <session>] [--interval seconds]",
	"  channels [--json]",
	"  thread <id> [--json]",
	"  subscribe <ch1,ch2|all> --as <session>",
	"  label <text> --as <session>",
	"  whoami --as <session>",
	"  tasks create <title> [--body <text|->] [--channel <ch>] [--label k=v] [--needs 1,2] [--for <target>]",
	"  tasks edit|update <id> [--title ...] [--body <text|->] [--needs 1,2|--clear-needs] [--for <target>|--pool]",
	"  tasks assign <id> <target|--pool>",
	"  tasks list [--status ready|open|claimed|waiting_human|blocked|completed|failed|cancelled|all] [--channel <ch>] [--label k=v]",
	"  tasks get <id> | tasks cancel <id>",
	"  tasks claim [<id>] [--channel <ch>] [--label k=v] [--for <target>] [--lease 15m] [--wait 10m]",
	"  tasks renew|complete|fail|release <id> --epoch <n> [<text|->]",
	"  tasks hold <id> --epoch <n> --reason <text|-> | tasks approve|reject <id> [--note <text|->] [--reopen] [--force]",
	"  tasks reserve <path...> [--repo <r>] [--shared] [--lease 15m]  claim advisory file reservation",
	"  tasks stalled [--stale-ready <mins>] [--json]                  run swarm stall watchdog",
	"  tasks run [<id>] [--channel <ch>] [--label k=v] [--lease 15m] -- <command...>",
	"  node [start|drain|resume|init-secret|install-systemd|install-launchd] [options]",
	"                           run a pull-only multi-machine compute/agent worker node (`peer-bus node --help`)",
	"  offload [options] -- <command...> | offload --agent <harness> [options] <prompt>",
	"                           offload a build/test or headless agent task to an idle node (`peer-bus offload --help`)",
	"  ui [--port 4173] [--host 127.0.0.1] [--supervisor] [--transcripts|--no-transcripts] [--trust-tailscale] [--allow-user <login>] [--token <secret>] [--no-auth-local] [--allow-remote] [--open]",
	"  serve --board-compat [--port 4100] [--host 127.0.0.1] [--token <secret>] [--connect-secret <secret>] [--allow-remote]",
	"                           run vercel/board wire-compatible loopback HTTP + SSE + HMAC /connect adapter",
	"  migrate | stats",
	"  prune [--days n]         old messages, unreferenced terminal tasks, and gone sessions",
	"",
	"backend flags: --backend sqlite|md|postgres  --path <file-or-dir>  --url <pg-url>",
].join("\n");

const NODE_USAGE = [
	"peer-bus node — pull-only multi-machine compute & agent worker daemon",
	"",
	"  peer-bus node [start] [options]          run the worker daemon in the foreground",
	"  peer-bus node init-secret [--dry-run]    generate PEER_BUS_NODE_SECRET in ~/.config/peer-bus/postgres.env",
	"  peer-bus node drain <host|id>            gracefully drain a node (finishes active slots, stops new claims)",
	"  peer-bus node resume <host|id>           resume claiming on a drained node",
	"  peer-bus node install-systemd [--dry-run] [node options...]",
	"                                           install ~/.config/systemd/user/peer-bus-node.service (Omarchy/Linux)",
	"  peer-bus node install-launchd [--dry-run] [node options...]",
	"                                           install ~/Library/LaunchAgents/io.peer-bus.node.plist (macOS)",
	"",
	"node options:",
	"  --slots <n>                max concurrent slots (default 2)",
	"  --caps <a,b>               extra capabilities to advertise (auto-detected unless --no-auto-caps)",
	"  --max-load <ratio>         max load_1m/cpus ratio to claim (default 0.85)",
	"  --min-mem <mb>             min free RAM in MB to claim (default 1024)",
	"  --channel <ch>             task channel to watch (default offload)",
	"  --allow-cmd <a,b>          allowlisted compute binaries (deny-by-default; shells always blocked)",
	"  --allow-agents <a,b>       allowlisted agent harnesses (claude,codex,agy,omp)",
	"  --allow-repo <glob>        allowlisted repo slug glob (repeatable, e.g. owner/*)",
	"  --repo-seed <slug=path>    local repo directory to seed bare mirror without network clone",
	"  --systemd-scope            wrap Linux jobs in systemd-run --user --scope (--cpu-quota, --mem-max)",
	"  --allow-git-push           allow agent mode to push feature branches to origin",
	"  --allow-default-branch     allow agent push_branch to target main/master",
	"  --allow-local-unsigned     allow unsigned local-host tasks (single-host dev/test only)",
	"  --allow-tailscale-rsync    enable opt-in tailscale-rsync workspace sync (--allow-tailscale-host)",
	"  --dangerously-allow-any-cmd  disable command allowlist (isolated throwaway VMs only)",
].join("\n");

const OFFLOAD_USAGE = [
	"peer-bus offload — offload heavy compute or headless agent tasks to idle peer-bus nodes",
	"",
	"  peer-bus offload [options] -- <command...>",
	"  peer-bus offload --agent <claude|codex|agy|omp> [options] <prompt|->",
	"",
	"options:",
	"  --cap <a,b>                required node capabilities (repeatable/CSV, e.g. rust,linux)",
	"  --os <linux|darwin>        required node OS",
	"  --arch <x64|arm64>         required node CPU architecture",
	"  --host <hostname>          pin job to a specific node host",
	"  --min-mem <mb>             minimum free RAM on worker node",
	"  --timeout <dur>            execution timeout (default 15m)",
	"  --queue-timeout <dur>      max wait before --fallback-local (default 8s)",
	"  --fallback-local           run locally if no idle node claims in time (default for compute)",
	"  --no-fallback              wait strictly for a remote node",
	"  --async                    enqueue task and exit immediately with task ID",
	"  --sync <mode>              git-bundle (default) | git-ref | none | tailscale-rsync",
	"  --tailscale-source <src>   '[user@]host:/abs/path' when --sync tailscale-rsync",
	"  --repo <owner/repo>        override detected repo slug",
	"  --base-ref <ref>           override remote base ref for git bundle",
	"  --clone-url <url>          override remote clone URL",
	"  --branch <name>            target feature branch for --agent mode",
	"  --model <model>            model override for --agent mode",
	"  --return-diff              attach resulting git diff back to the bus",
	"  --channel <ch>             task channel (default offload)",
	"  --reply-to <session>       session ID/name to wake on completion",
	"  --ed25519                  sign offload spec with local Ed25519 node identity key",
	"  --allow-local-unsigned     submit unsigned task for single-host local dev",
	"  --json                     print structured JSON result",
].join("\n");

function splitCsvFlags(args: ParsedCliArgs, ...names: string[]): string[] {
	const out: string[] = [];
	for (const name of names) {
		for (const raw of flagList(args, name)) {
			for (const part of raw.split(",")) {
				const clean = part.trim();
				if (clean) out.push(clean);
			}
		}
	}
	return out;
}

function parseRepoSeeds(args: ParsedCliArgs): Record<string, string> {
	const seeds: Record<string, string> = {};
	for (const raw of flagList(args, "repo-seed")) {
		const eq = raw.indexOf("=");
		if (eq <= 0) continue;
		const slug = normalizeRepoSlug(raw.slice(0, eq));
		const dir = raw.slice(eq + 1).trim();
		if (slug && dir) seeds[slug] = dir;
	}
	return seeds;
}

function collectNodeForwardArgs(rawArgv: string[]): string[] {
	const skipSub = new Set(["install-systemd", "install-launchd"]);
	const out: string[] = [];
	for (let i = 0; i < rawArgv.length; i++) {
		const tok = rawArgv[i]!;
		if (i === 0 && tok === "node") continue;
		if (skipSub.has(tok) || tok === "--dry-run") continue;
		out.push(tok);
	}
	return out;
}

async function main(argv: string[]): Promise<number> {
	// Route Claude PreToolUse fast-path BEFORE maybeReexecUnderBun and BEFORE opening any store!
	if (argv[0] === "hook" && argv[1]?.toLowerCase() === "claude" && argv.includes("--fast-pretool")) {
		return await runClaudeFastPreToolUse();
	}
	if (argv[0] === "mcp") {
		const mcpArgs = parseCliArgs(argv.slice(1));
		const reexec = await maybeReexecUnderBun({
			backend: flagString(mcpArgs, "backend"),
			path: flagString(mcpArgs, "path"),
			url: flagString(mcpArgs, "url"),
			envFile: flagString(mcpArgs, "env-file"),
		});
		if (reexec !== null) return reexec;
		return await runMcpServer(argv.slice(1));
	}
	const args = parseCliArgs(argv);
	if (args.command === "node" && args.flags.help) {
		console.log(NODE_USAGE);
		return 0;
	}
	if (args.command === "offload" && args.flags.help) {
		console.log(OFFLOAD_USAGE);
		return 0;
	}
	if (args.command === "help" || args.command === "--help" || args.command === "-h" || args.flags.help) {
		console.log(USAGE);
		return 0;
	}
	if (args.command === "node") {
		const sub = (args.positional[0] ?? "").toLowerCase();
		if (sub === "init-secret") {
			const res = initNodeSecret({
				envFile: flagString(args, "env-file"),
				dryRun: Boolean(args.flags["dry-run"]),
			});
			if (args.flags.json) console.log(JSON.stringify(res, null, 2));
			else {
				console.log(
					res.created
						? `${args.flags["dry-run"] ? "[dry-run] would write" : "wrote"} PEER_BUS_NODE_SECRET (${res.secretPreview}) to ${res.envFile}`
						: `PEER_BUS_NODE_SECRET already present (${res.secretPreview}) in ${res.envFile}`,
				);
			}
			return 0;
		}
		if (sub === "install-systemd") {
			const res = installNodeSystemd({
				nodeArgs: collectNodeForwardArgs(argv),
				dryRun: Boolean(args.flags["dry-run"]),
			});
			if (args.flags.json) console.log(JSON.stringify(res, null, 2));
			else if (args.flags["dry-run"]) console.log(res.content);
			else {
				console.log(`installed ${res.path}\nEnable with: systemctl --user daemon-reload && systemctl --user enable --now peer-bus-node`);
			}
			return 0;
		}
		if (sub === "install-launchd") {
			const res = installNodeLaunchd({
				nodeArgs: collectNodeForwardArgs(argv),
				dryRun: Boolean(args.flags["dry-run"]),
			});
			if (args.flags.json) console.log(JSON.stringify(res, null, 2));
			else if (args.flags["dry-run"]) console.log(res.content);
			else {
				console.log(`installed ${res.path}\nLoad with: launchctl load -w ${res.path}`);
			}
			return 0;
		}
	}
	if (args.command === "setup" || args.command === "init") {
		const mode: InstallMode = args.flags.npx
			? "npx"
			: args.flags.bunx
				? "bunx"
				: args.flags.local
					? "local"
					: "auto";
		const report = runSetup({
			only: parseHarnessList(flagString(args, "only")),
			all: Boolean(args.flags.all),
			dryRun: Boolean(args.flags["dry-run"]),
			mode,
			backend: flagString(args, "backend"),
			path: flagString(args, "path"),
			url: flagString(args, "url"),
		});
		if (args.flags.json) console.log(JSON.stringify(report, null, 2));
		else console.log(formatSetupReport(report));
		return report.results.some((r) => r.status === "error") ? 1 : 0;
	}
	if (args.command === "uninstall") {
		const dryRun = Boolean(args.flags["dry-run"]);
		const results = runUninstall({
			only: parseHarnessList(flagString(args, "only")),
			dryRun,
			purge: Boolean(args.flags.purge),
		});
		if (args.flags.json) console.log(JSON.stringify(results, null, 2));
		else console.log(formatUninstallReport(results, dryRun));
		return results.some((r) => r.status === "error") ? 1 : 0;
	}
	const storeConfig = {
		backend: flagString(args, "backend"),
		path: flagString(args, "path"),
		url: flagString(args, "url"),
		envFile: flagString(args, "env-file"),
	};
	const reexec = await maybeReexecUnderBun(storeConfig);
	if (reexec !== null) return reexec;

	if (args.command === "doctor") {
		const report = await runDoctor(storeConfig);
		if (args.flags.json) console.log(JSON.stringify(report, null, 2));
		else console.log(formatDoctorReport(report));
		return report.ok ? 0 : 1;
	}
	if (args.command === "hook") {
		const target = (args.positional[0] ?? "").toLowerCase();
		if (target === "agy" || target === "antigravity") {
			return await runAgyHook(storeConfig);
		}
		if (target === "claude" || target === "claude-code") {
			return await runClaudeHook(storeConfig);
		}
		if (target === "codex") {
			return await runCodexHook(storeConfig);
		}
		throw new Error(`unknown hook target '${target}' (supported: agy, claude, codex)`);
	}
	if (args.command === "agy-watch") {
		const conversationId = flagString(args, "conversation") ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? "";
		return await runAgyWatch({
			conversationId,
			cwd: flagString(args, "cwd") ?? process.cwd(),
			model: flagString(args, "model") ?? null,
			storeConfig,
		});
	}
	if (args.command === "agy-sidecar") {
		const idleExit = Boolean(args.flags["idle-exit"]);
		const idleExitMs = idleExit
			? Number(process.env.PEER_BUS_AGY_SIDECAR_IDLE_MS ?? 30 * 60 * 1000)
			: 0;
		return await runAgySidecar(storeConfig, undefined, { idleExitMs });
	}
	if (args.command === "claude-watch") {
		const sessionId = flagString(args, "session") ?? process.env.CLAUDE_SESSION_ID ?? "";
		const parentPidRaw = flagString(args, "parent-pid");
		const parentPid = parentPidRaw ? Number(parentPidRaw) : null;
		return await runClaudeWatch({
			sessionId,
			cwd: flagString(args, "cwd") ?? process.cwd(),
			parentPid: parentPid && Number.isInteger(parentPid) && parentPid > 0 ? parentPid : null,
			storeConfig,
		});
	}
	if (args.command === "codex-watch") {
		const sessionId = flagString(args, "session") ?? process.env.CODEX_SESSION_ID ?? "";
		const parentPidRaw = flagString(args, "parent-pid");
		const parentPid = parentPidRaw ? Number(parentPidRaw) : null;
		return await runCodexWatch({
			sessionId,
			cwd: flagString(args, "cwd") ?? process.cwd(),
			parentPid: parentPid && Number.isInteger(parentPid) && parentPid > 0 ? parentPid : null,
			storeConfig,
		});
	}

	const bus = createStore(storeConfig);
	store = bus;
	switch (args.command) {
		case "roster":
		case "sessions":
		case "ls": {
			const limit = Number(flagString(args, "limit") ?? 40);
			const roleFilter = flagString(args, "role")?.trim() ?? null;
			const repoFilter = flagString(args, "repo")?.trim().toLowerCase() ?? null;
			let rows = await bus.listSessions(roleFilter || repoFilter ? Math.max(limit, 100) : limit);
			if (roleFilter) rows = rows.filter((r) => sessionMatchesRole(r, roleFilter));
			if (repoFilter) {
				rows = rows.filter(
					(r) =>
						(r.repo && r.repo.toLowerCase().includes(repoFilter)) ||
						(r.cwd && r.cwd.toLowerCase().includes(repoFilter)),
				);
			}
			rows = rows.slice(0, limit);
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else console.log(formatRoster(rows, flagString(args, "as")));
			return 0;
		}
		case "send":
		case "ask":
		case "steer": {
			// Explicit, never defaulted: `send` with no recipient used to broadcast,
			// so a mistyped command reached every live session on every machine.
			const to = args.positional.shift();
			if (!to) {
				throw new Error(
					`${args.command} needs a recipient: peer-bus ${args.command} <name|id|host:<host>|all|last> <text|->`,
				);
			}
			const explicitKind = flagString(args, "kind");
			if (args.command === "steer" && explicitKind && explicitKind !== "steer") {
				throw new Error(`peer-bus steer cannot be combined with --kind ${explicitKind}`);
			}
			const me = await resolveIdentity(bus, args);
			const kind = (
				args.command === "steer" ? "steer" : explicitKind ?? (args.command === "ask" ? "ask" : "note")
			) as Kind;
			const replyTo = flagString(args, "reply-to");
			const channel = flagString(args, "channel");
			const rawLabels = flagList(args, "label");
			const labels = rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined;
			const data = parseJsonDataFlag(flagString(args, "data"));
			const rawAttaches = flagList(args, "attach");
			const attachments =
				rawAttaches.length > 0
					? prepareAttachments(
							rawAttaches.map((p) => ({ path: p })),
							{ allowSymlinks: true, allowSensitive: Boolean(args.flags["allow-sensitive"]) },
						)
					: undefined;
			const inFlag = flagString(args, "in");
			const atFlag = flagString(args, "at");
			const bodyText = await messageText(args);
			if (!args.flags["allow-sensitive"]) {
				assertNoInlineSecrets({ text: bodyText, data, labels }, `peer-bus ${args.command}`);
			}
			const injScan = scanValueForInjection({ text: bodyText, data });
			const provMeta: Record<string, unknown> = {
				provenance: {
					trust: inferTrustZone(me, localHost()),
					origin_kind: me.agent ?? "cli",
					origin_host: localHost(),
				},
				...(injScan.flagged ? { security: { injection_flagged: true, findings: injScan.findings } } : {}),
			};
			if ((args.command === "send" || args.command === "steer") && (inFlag !== undefined || atFlag !== undefined)) {
				const sched = await bus.scheduleMessage(me, {
					to,
					kind,
					text: bodyText,
					replyTo: replyTo ? Number(replyTo) : null,
					channel,
					labels,
					data,
					deliverInSeconds: inFlag ? parseDurationSeconds(inFlag) : undefined,
					deliverAt: atFlag,
					meta: {
						...provMeta,
						...(attachments && attachments.length > 0 ? { attachments } : {}),
					},
				});
				if (args.flags.json) console.log(JSON.stringify(sched, null, 2));
				else console.log(`scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`);
				return 0;
			}
			const result = await bus.send(me, to, kind, bodyText, {
				replyTo: replyTo ? Number(replyTo) : null,
				channel,
				labels,
				data,
				attachments,
				meta: provMeta,
			});
			const who = result.broadcast
				? `broadcast to ${result.recipients.length} live session(s)`
				: `${result.recipients[0]?.name ?? to} (${result.recipients[0]?.id.slice(0, 8) ?? "?"})`;
			console.log(`sent #${result.id} ${kind} -> ${who}`);
			if (args.command === "ask") {
				const waitMs = Math.min(600, Number(flagString(args, "wait") ?? 90)) * 1000;
				const reply = await bus.awaitReply(flagString(args, "reader") ?? "cli-ask", me.id, result.id, waitMs);
				if (!reply) {
					console.log(`no reply within ${waitMs / 1000}s (question #${result.id} is still open)`);
					return 3;
				}
				console.log(formatMessage(reply, me.id));
			}
			return 0;
		}
		case "reply": {
			const replyTo = Number(args.positional.shift() ?? flagString(args, "reply-to") ?? 0);
			if (!replyTo) throw new Error("reply needs the message id: `peer-bus reply <id> <text>`");
			const question = await bus.getMessage(replyTo);
			if (!question) throw new Error(`no message #${replyTo}`);
			const me = await resolveIdentity(bus, args);
			// Preserve channel/all broadcast routing when replying to a broadcast; route to sender for DMs.
			const to =
				question.to_id === null
					? question.channel
						? `#${question.channel}`
						: "all"
					: question.from_id === me.id
						? (question.to_id ?? "last")
						: question.from_id;
			const rawLabels = flagList(args, "label");
			const labels = rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined;
			const result = await bus.send(me, to, "reply", await messageText(args), {
				replyTo,
				channel: flagString(args, "channel") ?? question.channel ?? undefined,
				labels,
			});
			const targetDesc = result.broadcast ? to : (result.recipients[0]?.name ?? "?");
			console.log(`sent reply #${result.id} to ${targetDesc}`);
			return 0;
		}
		case "inbox": {
			const me = await resolveIdentity(bus, args);
			const threadFlag = flagString(args, "thread");
			if (threadFlag) {
				const rows = await bus.getThread(Number(threadFlag));
				const rxMap = await bus.listReactions(rows.map((r) => r.id));
				if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
				else {
					console.log(
						rows.map((row) => formatMessage(row, me.id, { reactions: rxMap[row.id] })).join("\n\n") || "(no traffic)",
					);
				}
				return 0;
			}
			const rawLabels = flagList(args, "label");
			const filter: MessageFilter = {
				channel: flagString(args, "channel"),
				labels: rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined,
				search: flagString(args, "search"),
				pinnedOnly: Boolean(args.flags.pinned),
			};
			const rows = (await bus.recent(me.id, Number(flagString(args, "limit") ?? 20), filter)).reverse();
			const rxMap = await bus.listReactions(rows.map((r) => r.id));
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else {
				console.log(
					rows.map((row) => formatMessage(row, me.id, { reactions: rxMap[row.id] })).join("\n\n") || "(no traffic)",
				);
			}
			return 0;
		}
		case "pins": {
			const me = await resolveIdentity(bus, args);
			const filter: MessageFilter = {
				channel: flagString(args, "channel"),
				search: flagString(args, "search"),
				pinnedOnly: true,
			};
			const rows = (await bus.recent(me.id, Number(flagString(args, "limit") ?? 50), filter)).reverse();
			const rxMap = await bus.listReactions(rows.map((r) => r.id));
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else {
				console.log(
					rows.map((row) => formatMessage(row, me.id, { reactions: rxMap[row.id] })).join("\n\n") ||
						"(no pinned blackboard notes)",
				);
			}
			return 0;
		}
		case "watchdog": {
			const staleReadyMinutes = Number(flagString(args, "stale-ready") ?? 10);
			const [sessions, tasks] = await Promise.all([
				bus.listSessions(200),
				bus.listTasks({ status: "all", limit: 500 }),
			]);
			const report = inspectSwarmHealth(sessions, tasks, {
				staleReadyMinutes: Number.isFinite(staleReadyMinutes) ? staleReadyMinutes : 10,
			});
			if (args.flags.json) console.log(JSON.stringify(report, null, 2));
			else console.log(formatWatchdogReport(report));
			return 0;
		}
		case "wait-wake": {
			const sessionId = flagString(args, "session") ?? (await resolveIdentity(bus, args)).id;
			const timeoutSeconds = Number(flagString(args, "timeout") ?? 600);
			const intervalSeconds = Number(flagString(args, "interval") ?? 1);
			const res = await waitForUrgentWake(bus, {
				sessionId,
				reader: flagString(args, "reader") ?? "wait-wake",
				timeoutSeconds: Number.isFinite(timeoutSeconds) ? timeoutSeconds : 600,
				intervalMs: Math.max(50, Math.round((Number.isFinite(intervalSeconds) ? intervalSeconds : 1) * 1000)),
				rexBlock: flagString(args, "rex-block") ?? null,
				codexThread: flagString(args, "codex-thread") ?? null,
			});
			if (res.woke && res.stderrText) {
				process.stderr.write(res.stderrText);
			}
			return res.exitCode;
		}
		case "wake-rex": {
			const blockId = flagString(args, "block") ?? process.env.REX_BLOCK ?? "";
			const msgId = Number(flagString(args, "msg") ?? args.positional.shift() ?? 0);
			if (!blockId || !msgId) {
				throw new Error("wake-rex requires --block <rex-block-id> --msg <message-id>");
			}
			const row = await bus.getMessage(msgId);
			if (!row) throw new BusError("not_found", `message #${msgId} not found`);
			const res = deliverViaRexDoorbell(blockId, row);
			if (args.flags.json) console.log(JSON.stringify(res, null, 2));
			else console.log(res.delivered ? `rex doorbell delivered: ${res.pointer}` : `rex doorbell skipped: ${res.reason}`);
			return res.delivered ? 0 : 1;
		}
		case "react": {
			const msgId = Number(args.positional.shift() ?? 0);
			const reaction = args.positional.shift() ?? "";
			if (!msgId || !reaction) {
				throw new Error("react needs message id and reaction: `peer-bus react <message-id> <reaction> [--remove]`");
			}
			const me = await resolveIdentity(bus, args);
			if (args.flags.remove) {
				const removed = await bus.removeReaction(msgId, me.id, reaction);
				if (args.flags.json) console.log(JSON.stringify({ message_id: msgId, reaction: reaction.trim(), removed }, null, 2));
				else {
					console.log(
						removed
							? `removed reaction '${reaction.trim()}' from #${msgId}`
							: `no matching reaction '${reaction.trim()}' on #${msgId}`,
					);
				}
				return 0;
			}
			const saved = await bus.addReaction(msgId, me, reaction);
			if (args.flags.json) console.log(JSON.stringify(saved, null, 2));
			else console.log(`reacted '${saved.reaction}' on #${saved.message_id} (non-waking)`);
			return 0;
		}
		case "attach": {
			const msgId = Number(args.positional.shift() ?? 0);
			const idxRaw = args.positional.shift();
			const idx = idxRaw !== undefined ? Number(idxRaw) : -1;
			const outPath = flagString(args, "out");
			if (!msgId || !Number.isInteger(idx) || idx < 0 || !outPath) {
				throw new Error("attach usage: `peer-bus attach <message-id> <index> --out <dest>`");
			}
			const loaded = await bus.getAttachmentData(msgId, idx);
			if (!loaded) throw new Error(`no attachment #${idx} on message #${msgId}`);
			const actualHash = createHash("sha256").update(loaded.data).digest("hex");
			if (actualHash !== loaded.meta.sha256) {
				throw new BusError("validation_error", `attachment #${idx} sha256 mismatch`);
			}
			mkdirSync(dirname(outPath), { recursive: true });
			writeFileSync(outPath, loaded.data);
			if (args.flags.json) {
				console.log(
					JSON.stringify(
						{
							message_id: msgId,
							index: idx,
							name: loaded.meta.name,
							mime: loaded.meta.mime,
							size: loaded.data.length,
							sha256: actualHash,
							out: outPath,
						},
						null,
						2,
					),
				);
			} else {
				console.log(
					`extracted #${idx} (${loaded.meta.name}, ${formatByteSize(loaded.data.length)}, sha256=${actualHash.slice(0, 12)}) -> ${outPath}`,
				);
			}
			return 0;
		}
		case "channels": {
			const rows = await bus.listChannels();
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else console.log(formatChannels(rows));
			return 0;
		}
		case "thread": {
			const id = Number(args.positional.shift() ?? 0);
			if (!id) throw new Error("thread needs a message id: `peer-bus thread <id>`");
			const rows = await bus.getThread(id);
			const rxMap = await bus.listReactions(rows.map((r) => r.id));
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else {
				console.log(
					rows.map((row) => formatMessage(row, undefined, { reactions: rxMap[row.id] })).join("\n\n") ||
						`peer-bus: no thread #${id}`,
				);
			}
			return 0;
		}
		case "subscribe": {
			const spec = args.positional.shift()?.trim();
			if (!spec) throw new Error("subscribe needs channels or 'all': `peer-bus subscribe auth,dev --as <session>`");
			const me = await resolveIdentity(bus, args);
			const channels = /^(all|\*|none|clear)$/i.test(spec)
				? null
				: normalizeChannelList(spec.split(",").map((s) => s.trim()).filter(Boolean));
			await bus.setSessionChannels(me.id, channels);
			console.log(`${me.name}: channels = ${channels ? channels.map((c) => `#${c}`).join(", ") : "(all)"}`);
			return 0;
		}
		case "tail": {
			const as = flagString(args, "as");
			const me = as ? await resolveIdentity(bus, args) : null;
			if (args.flags.json) {
				const sinceRaw = flagString(args, "since");
				let cursor: number;
				if (sinceRaw !== undefined) {
					const parsed = Number(sinceRaw);
					if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
						throw new BusError("validation_error", `invalid --since '${sinceRaw}' (must be a non-negative integer)`);
					}
					cursor = parsed;
				} else {
					cursor = await bus.latestEventSeq();
				}
				const typesRaw = flagString(args, "types");
				const types = typesRaw
					? typesRaw
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined;
				const channel = flagString(args, "channel");
				const intervalRaw = Number(flagString(args, "interval") ?? 1);
				const intervalMs = Math.max(100, Math.round((Number.isFinite(intervalRaw) ? intervalRaw : 1) * 1000));
				const once = Boolean(args.flags.once);
				for (;;) {
					await bus.materializeDue();
					for (;;) {
						const batch = await bus.listEvents({
							sinceSeq: cursor,
							types,
							channel,
							visibleToId: me?.id ?? null,
							limit: 200,
						});
						for (const ev of batch) {
							cursor = Math.max(cursor, ev.seq);
							process.stdout.write(`${JSON.stringify(ev)}\n`);
						}
						if (batch.length < 200) break;
					}
					if (once) return 0;
					await sleep(intervalMs);
				}
			}
			const reader = flagString(args, "reader") ?? (me ? "cli-tail" : "tail-all");
			const interval = Math.max(1, Number(flagString(args, "interval") ?? 5)) * 1000;
			const rawLabels = flagList(args, "label");
			const filter: MessageFilter = {
				channel: flagString(args, "channel"),
				labels: rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined,
				search: flagString(args, "search"),
			};
			await bus.initCursor(reader, me?.id ?? "*");
			console.log(`tailing ${me ? `messages to ${me.name}` : "all traffic"} (ctrl-c to stop)`);
			for (;;) {
				const rows = await bus.poll(reader, me?.id ?? "*", 50, { all: !me });
				for (const row of rows) {
					if (messageMatchesFilter(row, filter)) console.log(formatMessage(row, me?.id));
				}
				if (args.flags.once) return 0;
				await sleep(interval);
			}
		}
		case "label-msg":
		case "msg-label": {
			const msgId = Number(args.positional.shift() ?? 0);
			if (!Number.isInteger(msgId) || msgId <= 0) {
				throw new Error(
					"label-msg needs a message id: `peer-bus label-msg <id> [k=v ...] [--unset k ...] [--if-label k=v ...]`",
				);
			}
			const rawSet = [...flagList(args, "label"), ...args.positional];
			const set = rawSet.length > 0 ? parseLabelPairs(rawSet) : undefined;
			const unset = flagList(args, "unset");
			const rawIf = flagList(args, "if-label");
			const ifMatch = rawIf.length > 0 ? parseLabelConditions(rawIf) : undefined;
			const me = await resolveIdentity(bus, args);
			const force = Boolean(args.flags.force);
			const actorTrust = inferTrustZone(me, localHost());
			const updated = await bus.updateMessageLabels(msgId, me, {
				set,
				unset: unset.length > 0 ? unset : undefined,
				ifMatch,
				force,
				actorTrust,
			});
			if (args.flags.json) {
				console.log(JSON.stringify(updated, null, 2));
			} else {
				const entries = Object.entries(updated.labels ?? {}).map(([k, v]) => `${k}=${v}`);
				console.log(`updated labels on #${updated.id}: ${entries.length > 0 ? entries.join(", ") : "(none)"}`);
			}
			return 0;
		}
		case "profile": {
			const me = await resolveIdentity(bus, args);
			const patch: SessionProfilePatch = {};
			const roleFlag = flagString(args, "role");
			const seatFlag = flagString(args, "seat");
			const caps = flagList(args, "cap").flatMap((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
			if (roleFlag !== undefined) patch.role = roleFlag === "none" || roleFlag === "" ? null : roleFlag;
			if (seatFlag !== undefined) patch.seat = seatFlag === "none" || seatFlag === "" ? null : seatFlag;
			if (caps.length > 0) patch.capabilities = caps.includes("none") ? null : caps;
			const updated = await bus.setSessionProfile(me.id, patch);
			if (args.flags.json) console.log(JSON.stringify(updated, null, 2));
			else {
				const summary = [
					updated?.role ? `role=${updated.role}` : null,
					updated?.seat ? `seat=${updated.seat}` : null,
					updated?.capabilities?.length ? `caps=${updated.capabilities.join(",")}` : null,
				]
					.filter(Boolean)
					.join(" ");
				console.log(`${me.name}: ${summary || "(profile cleared)"}`);
			}
			return 0;
		}
		case "label": {
			const me = await resolveIdentity(bus, args);
			const label = (args.positional.join(" ").trim() || flagString(args, "text") || "").trim();
			await bus.heartbeat(me, { label });
			console.log(`${me.name}: label = ${label || "(cleared)"}`);
			return 0;
		}
		case "whoami": {
			const me = await resolveIdentity(bus, args);
			console.log(JSON.stringify(me, null, 2));
			return 0;
		}
		case "schedule": {
			const to = args.positional.shift();
			if (!to) {
				throw new Error("schedule needs a recipient: peer-bus schedule <to|#ch|all|last> <text|-> --in 5m");
			}
			const me = await resolveIdentity(bus, args);
			const kind = (flagString(args, "kind") ?? "note") as Kind;
			const replyTo = flagString(args, "reply-to");
			const channel = flagString(args, "channel");
			const rawLabels = flagList(args, "label");
			const labels = rawLabels.length > 0 ? parseLabelPairs(rawLabels) : undefined;
			const data = parseJsonDataFlag(flagString(args, "data"));
			const inFlag = flagString(args, "in");
			const atFlag = flagString(args, "at");
			const sched = await bus.scheduleMessage(me, {
				to,
				kind,
				text: await messageText(args),
				replyTo: replyTo ? Number(replyTo) : null,
				channel,
				labels,
				data,
				deliverInSeconds: inFlag ? parseDurationSeconds(inFlag) : undefined,
				deliverAt: atFlag,
			});
			if (args.flags.json) console.log(JSON.stringify(sched, null, 2));
			else console.log(`scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`);
			return 0;
		}
		case "scheduled": {
			const sub = args.positional[0] && !args.positional[0].startsWith("-") ? args.positional.shift()! : "list";
			if (sub === "cancel") {
				const id = Number(args.positional.shift() ?? 0);
				if (!id) throw new Error("scheduled cancel needs an id: `peer-bus scheduled cancel <id>`");
				const me = await resolveIdentity(bus, args);
				const row = await bus.cancelScheduled(id, me, { force: !flagString(args, "as") });
				if (args.flags.json) console.log(JSON.stringify(row, null, 2));
				else console.log(`cancelled scheduled #${row.id}`);
				return 0;
			}
			if (sub !== "list" && sub !== "ls") {
				throw new Error(`unknown scheduled subcommand '${sub}' (use list or cancel)`);
			}
			const status = (flagString(args, "status") ?? "pending") as ScheduledStatus | "all";
			const limit = Number(flagString(args, "limit") ?? 100);
			const rows = await bus.listScheduled({ status, limit });
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else console.log(formatScheduled(rows));
			return 0;
		}
		case "tasks":
		case "task": {
			return await runTasksCommand(bus, args);
		}
		case "node": {
			const sub = (args.positional[0] ?? "start").toLowerCase();
			if (sub === "drain" || sub === "resume") {
				const target = args.positional[1]?.trim();
				if (!target) throw new Error(`peer-bus node ${sub} requires a target node host or id`);
				const me = await resolveIdentity(bus, args);
				const sent = await sendNodeControl(bus, me, target, sub);
				if (args.flags.json) console.log(JSON.stringify(sent, null, 2));
				else console.log(`sent node ${sub} (#${sent.messageId}) -> ${sent.targetName}`);
				return 0;
			}
			if (sub !== "start" && !sub.startsWith("-")) {
				throw new Error(`unknown node subcommand '${sub}' (use start, drain, resume, init-secret, install-systemd, install-launchd)`);
			}
			const slotsRaw = Number(flagString(args, "slots") ?? "2");
			const slotsMax = Number.isInteger(slotsRaw) && slotsRaw >= 1 && slotsRaw <= 64 ? slotsRaw : 2;
			const maxLoadRaw = Number(flagString(args, "max-load") ?? "0.85");
			const maxLoadRatio = Number.isFinite(maxLoadRaw) && maxLoadRaw > 0 ? maxLoadRaw : 0.85;
			const minMemRaw = Number(flagString(args, "min-mem") ?? "1024");
			const minFreeMemMb = Number.isFinite(minMemRaw) && minMemRaw >= 0 ? minMemRaw : 1024;
			const pollRaw = Number(flagString(args, "poll-ms") ?? "2500");
			const pollMs = Number.isFinite(pollRaw) && pollRaw >= 100 ? pollRaw : 2500;
			const leaseFlag = flagString(args, "lease");
			const leaseSeconds = leaseFlag ? clampLeaseSeconds(leaseFlag) : 900;
			const allowCmd = splitCsvFlags(args, "allow-cmd");
			const rawAgents = splitCsvFlags(args, "allow-agents");
			const allowAgents = rawAgents.filter((a): a is OffloadAgentHarness =>
				VALID_AGENT_HARNESSES.includes(a as OffloadAgentHarness),
			);
			const allowRepos = splitCsvFlags(args, "allow-repo");
			const caps = splitCsvFlags(args, "caps", "cap");
			const allowTailscaleHosts = splitCsvFlags(args, "allow-tailscale-host");
			const dangerouslyAllowAnyCmd = Boolean(args.flags["dangerously-allow-any-cmd"]);
			const allowModes: OffloadMode[] = [];
			if (allowCmd.length > 0 || dangerouslyAllowAnyCmd) allowModes.push("compute");
			if (allowAgents.length > 0) allowModes.push("agent");
			if (dangerouslyAllowAnyCmd) {
				console.error("peer-bus node: WARNING — --dangerously-allow-any-cmd disables command allowlist (use only in isolated VMs)");
			}
			const channel = flagString(args, "channel") ?? "offload";
			console.log(
				`peer-bus node starting (host=${flagString(args, "host") ?? localHost()}, slots=${slotsMax}, channel=#${channel}, modes=${allowModes.join("+") || "none"}; ctrl-c to drain)`,
			);
			return await runNodeDaemon(bus, {
				host: flagString(args, "host"),
				name: flagString(args, "name"),
				channel,
				slotsMax,
				maxLoadRatio,
				minFreeMemMb,
				pollMs,
				leaseSeconds,
				capabilities: caps,
				autoCaps: !args.flags["no-auto-caps"],
				policy: {
					allowModes,
					allowCmd,
					allowAgents,
					allowRepos,
					dangerouslyAllowAnyCmd,
					allowDefaultBranch: Boolean(args.flags["allow-default-branch"]),
					allowTailscaleRsync: Boolean(args.flags["allow-tailscale-rsync"]),
					allowTailscaleHosts,
				},
				allowLocalUnsigned: Boolean(args.flags["allow-local-unsigned"]),
				allowGitPush: Boolean(args.flags["allow-git-push"]),
				systemdScope: Boolean(args.flags["systemd-scope"]),
				systemdCpuQuota: flagString(args, "cpu-quota"),
				systemdMemoryMax: flagString(args, "mem-max"),
				localRepoSeeds: parseRepoSeeds(args),
				log: (line) => console.error(`[peer-bus node] ${line}`),
			});
		}
		case "offload": {
			const me = await resolveIdentity(bus, args);
			const agentFlag = flagString(args, "agent")?.toLowerCase();
			let mode: OffloadMode = "compute";
			let harness: OffloadAgentHarness | undefined;
			let argvCmd: string[] | undefined;
			let promptText: string | undefined;

			if (agentFlag) {
				if (!VALID_AGENT_HARNESSES.includes(agentFlag as OffloadAgentHarness)) {
					throw new BusError(
						"validation_error",
						`unknown --agent '${agentFlag}' (use ${VALID_AGENT_HARNESSES.join(", ")})`,
					);
				}
				mode = "agent";
				harness = agentFlag as OffloadAgentHarness;
				const rawPrompt =
					args.afterDash.length > 0 ? args.afterDash.join(" ").trim() : args.positional.join(" ").trim();
				promptText = rawPrompt === "-" ? (await readStdin()).trim() : rawPrompt;
				if (!promptText) {
					throw new BusError("validation_error", "offload --agent requires a prompt (positional, after `--`, or `-` for stdin)");
				}
			} else {
				argvCmd = args.afterDash.length > 0 ? args.afterDash : args.positional;
				if (argvCmd.length === 0) {
					throw new BusError("validation_error", "offload requires a command after `--` (or `--agent <harness> <prompt>`)");
				}
			}

			const syncFlag = flagString(args, "sync")?.toLowerCase() as OffloadSyncMode | undefined;
			if (syncFlag && !VALID_SYNC_MODES.includes(syncFlag)) {
				throw new BusError("validation_error", `invalid --sync '${syncFlag}' (use ${VALID_SYNC_MODES.join(", ")})`);
			}
			const timeoutFlag = flagString(args, "timeout");
			const timeoutSeconds = timeoutFlag ? parseDurationSeconds(timeoutFlag) : undefined;
			const queueTimeoutFlag = flagString(args, "queue-timeout");
			const queueTimeoutMs = queueTimeoutFlag ? parseDurationSeconds(queueTimeoutFlag) * 1000 : 8_000;
			const minMemFlag = flagString(args, "min-mem");
			const minFreeMemMb = minMemFlag !== undefined ? Number(minMemFlag) : undefined;
			const fallbackLocal = args.flags["no-fallback"]
				? false
				: args.flags["fallback-local"]
					? true
					: mode === "compute";

			let replyToSession = flagString(args, "reply-to");
			if (!replyToSession && flagString(args, "as")) {
				replyToSession = me.id;
			}

			const outcome = await runOffload(bus, {
				me,
				cwd: process.cwd(),
				mode,
				argv: argvCmd,
				harness,
				prompt: promptText,
				model: flagString(args, "model"),
				pushBranch: flagString(args, "branch"),
				allowDefaultBranch: Boolean(args.flags["allow-default-branch"]),
				returnDiff: Boolean(args.flags["return-diff"]),
				channel: flagString(args, "channel") ?? "offload",
				syncMode: syncFlag,
				repoOverride: flagString(args, "repo"),
				baseRefOverride: flagString(args, "base-ref"),
				cloneUrlOverride: flagString(args, "clone-url"),
				tailscaleSource: flagString(args, "tailscale-source"),
				requireCaps: splitCsvFlags(args, "cap", "caps"),
				requireOs: flagString(args, "os"),
				requireArch: flagString(args, "arch"),
				requireHost: flagString(args, "host"),
				minFreeMemMb: minFreeMemMb !== undefined && Number.isFinite(minFreeMemMb) ? minFreeMemMb : undefined,
				timeoutSeconds,
				queueTimeoutMs,
				fallbackLocal,
				async: Boolean(args.flags.async),
				replyToSession,
				allowSensitive: Boolean(args.flags["allow-sensitive"]),
				useEd25519: Boolean(args.flags.ed25519),
				allowLocalUnsigned: Boolean(args.flags["allow-local-unsigned"]),
				onStdout: args.flags.json ? undefined : (s) => process.stdout.write(s),
				onStderr: args.flags.json ? undefined : (s) => process.stderr.write(s),
			});

			if (args.flags.json) {
				console.log(JSON.stringify(outcome, null, 2));
			} else if (outcome.async) {
				console.log(`offloaded task #${outcome.taskId} (async)`);
			} else if (outcome.fallbackLocal) {
				console.error(`[peer-bus offload] no idle node claimed #${outcome.taskId} — ran locally (exit=${outcome.exitCode})`);
			}
			return outcome.exitCode;
		}
		case "ui":
		case "inspect": {
			const portFlag = flagString(args, "port");
			const port = portFlag !== undefined ? Number(portFlag) : 4173;
			if (!Number.isInteger(port) || port < 0 || port > 65535) {
				throw new BusError("validation_error", `invalid port '${portFlag}'`);
			}
			const host = flagString(args, "host") ?? "127.0.0.1";
			const allowRemote = Boolean(args.flags["allow-remote"]);
			const supervisor = Boolean(args.flags.supervisor);
			const transcripts = args.flags["no-transcripts"]
				? false
				: args.flags.transcripts
					? true
					: undefined;
			const allowUnauthenticatedLocal = Boolean(args.flags["no-auth-local"]);
			const trustTailscale = Boolean(args.flags["trust-tailscale"]);
			const rawUsers = [
				...flagList(args, "allow-user"),
				...(process.env.PEER_BUS_UI_ALLOW_USER ? [process.env.PEER_BUS_UI_ALLOW_USER] : []),
			];
			const allowUsers = rawUsers
				.flatMap((entry) => entry.split(","))
				.map((s) => s.trim())
				.filter(Boolean);
			const token = (flagString(args, "token") ?? process.env.PEER_BUS_UI_TOKEN)?.trim() || undefined;
			const handle = await startUiServer(bus, {
				host,
				port,
				allowRemote,
				supervisor,
				transcripts,
				allowUnauthenticatedLocal,
				trustTailscale,
				allowUsers,
				token,
			});
			const stopped = new Promise<void>((resolveStop) => {
				const shutdown = () => {
					void handle.close().finally(resolveStop);
				};
				process.once("SIGINT", shutdown);
				process.once("SIGTERM", shutdown);
			});
			const modeLabel = supervisor ? "supervisor" : "read-only";
			const transcriptsEnabled = transcripts ?? supervisor;
			const authModes = [
				...(trustTailscale ? ["tailscale"] : []),
				...(token ? ["token"] : handle.generatedToken ? ["auto-token"] : []),
				...(allowUnauthenticatedLocal && (supervisor || transcriptsEnabled) && !token && !trustTailscale
					? ["none-local"]
					: []),
			];
			const authLabel = authModes.length > 0 ? `; auth: ${authModes.join("+")}` : "";
			console.log(
				`peer-bus ui listening at ${handle.url} (mode: ${modeLabel}; transcripts: ${transcriptsEnabled ? "on" : "off"}; backend: ${bus.kind}${authLabel}; ctrl-c to stop)`,
			);
			if (handle.generatedToken) {
				console.log(`peer-bus ui auth token (one-time): ${handle.generatedToken}`);
			} else if (allowUnauthenticatedLocal && (supervisor || transcriptsEnabled) && !token && !trustTailscale) {
				process.stderr.write(
					"peer-bus: warning: --no-auth-local disables loopback authentication; local processes on this machine can call supervisor/transcript endpoints\n",
				);
			}
			if (args.flags.open) {
				const openCmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
				const openArgs = process.platform === "win32" ? ["/c", "start", "", handle.url] : [handle.url];
				try {
					const child = spawn(openCmd, openArgs, { detached: true, stdio: "ignore" });
					child.unref();
				} catch {
					// best effort
				}
			}
			await stopped;
			return 0;
		}
		case "serve": {
			if (!args.flags["board-compat"]) {
				throw new Error("serve currently requires --board-compat: `peer-bus serve --board-compat [--port 4100]`");
			}
			const portFlag = flagString(args, "port");
			const port = portFlag !== undefined ? Number(portFlag) : 4100;
			if (!Number.isInteger(port) || port < 0 || port > 65535) {
				throw new BusError("validation_error", `invalid port '${portFlag}'`);
			}
			const host = flagString(args, "host") ?? "127.0.0.1";
			const allowRemote = Boolean(args.flags["allow-remote"]);
			const token = flagString(args, "token") ?? process.env.PEER_BUS_BOARD_TOKEN?.trim() ?? undefined;
			const connectSecret =
				flagString(args, "connect-secret") ?? process.env.PEER_BUS_CONNECT_SECRET?.trim() ?? undefined;
			const handle = await startBoardCompatServer(bus, {
				host,
				port,
				allowRemote,
				token,
				connectSecret,
			});
			const stopped = new Promise<void>((resolveStop) => {
				const shutdown = () => {
					void handle.close().finally(resolveStop);
				};
				process.once("SIGINT", shutdown);
				process.once("SIGTERM", shutdown);
			});
			console.log(
				`peer-bus board-compat listening at ${handle.url} (backend: ${bus.kind}${token ? "; bearer-auth" : ""}${connectSecret ? "; hmac-connect" : ""}; ctrl-c to stop)`,
			);
			await stopped;
			return 0;
		}
		case "migrate": {
			await bus.migrate();
			console.log("bus schema applied");
			return 0;
		}
		case "prune": {
			const days = Number(flagString(args, "days") ?? 14);
			const report = await bus.pruneAll(days);
			const sessions = await bus.sweepSessions();
			const extras: string[] = [];
			if (report.tasks > 0) extras.push(`${report.tasks} task(s)`);
			if (report.scheduled > 0) extras.push(`${report.scheduled} scheduled item(s)`);
			if (report.reactions > 0) extras.push(`${report.reactions} reaction(s)`);
			if (report.blobs > 0) extras.push(`${report.blobs} attachment blob(s)`);
			if (report.events && report.events > 0) extras.push(`${report.events} event(s)`);
			const extraStr = extras.length > 0 ? `, ${extras.join(", ")}` : "";
			console.log(
				`deleted ${report.messages} message(s)${extraStr} older than ${days} days, ${sessions} registry row(s) for sessions that are gone`,
			);
			return 0;
		}
		case "stats": {
			console.log(JSON.stringify(await bus.stats(), null, 2));
			return 0;
		}
		default:
			console.log(USAGE);
			return 2;
	}
}

try {
	const code = await main(process.argv.slice(2));
	await store?.close();
	process.exit(code);
} catch (error) {
	console.error(`peer-bus: ${error instanceof Error ? error.message : String(error)}`);
	await store?.close();
	process.exit(1);
}
