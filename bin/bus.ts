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
import { runAgyHook, runAgySidecar, runAgyWatch } from "../src/agy.ts";
import { formatMessage, formatRoster } from "../src/format.ts";
import { runMcpServer } from "../src/mcp.ts";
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
import { cliIdentity, createStore, sleep, type BusStore, type Identity, type Kind } from "../src/store/index.ts";

let store: BusStore | undefined;

interface Args {
	command: string;
	positional: string[];
	flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set(["json", "dry-run", "all", "npx", "bunx", "local", "purge", "help"]);

function parseArgs(argv: string[]): Args {
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (token.startsWith("--")) {
			const [name, inline] = token.slice(2).split("=", 2) as [string, string | undefined];
			if (inline !== undefined) flags[name] = inline;
			else if (!BOOLEAN_FLAGS.has(name) && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) {
				flags[name] = argv[++i]!;
			} else flags[name] = true;
			continue;
		}
		positional.push(token);
	}
	return { command: positional.shift() ?? "help", positional, flags };
}

const flagString = (args: Args, name: string): string | undefined => {
	const value = args.flags[name];
	return typeof value === "string" ? value : undefined;
};

/** Identity to act as: an existing session when `--as` is given, else a CLI one. */
async function resolveIdentity(bus: BusStore, args: Args): Promise<Identity> {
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
async function messageText(args: Args): Promise<string> {
	const inline = flagString(args, "text");
	const positional = args.positional.join(" ").trim();
	const text = inline ?? positional;
	if (text === "-") return (await readStdin()).trim();
	return text;
}

const USAGE = [
	"peer-bus — message other coding agent sessions (SQLite, Markdown, or Postgres)",
	"",
	"  setup [--only <list>] [--all] [--dry-run] [--npx|--bunx|--local]",
	"                           configure detected harnesses (claude-code, codex, cursor, opencode, agy, vscode, claude-desktop, omp)",
	"  uninstall [--only <list>] [--dry-run] [--purge]",
	"                           remove peer-bus entries from harness configs (--purge also deletes postgres.env)",
	"  doctor [--json]          check runtime, store, and configured harnesses",
	"  mcp [--agent <harness>]  run the stdio MCP server",
	"  hook agy                 handle Antigravity lifecycle hooks (SessionStart/PreInvocation/Stop)",
	"  agy-watch | agy-sidecar  push incoming peer messages into Antigravity via agentapi",
	"",
	"  roster [--limit n] [--json]",
	"  send <to|all|last> <text|-> [--kind note|ask|steer] [--reply-to n] [--as <session>]",
	"  ask  <to> <text|-> [--wait seconds]",
	"  reply <id> <text|->",
	"  inbox [--limit n] [--as <session>]",
	"  tail [--as <session>] [--interval seconds]",
	"  label <text> --as <session>",
	"  whoami --as <session>",
	"  migrate | stats",
	"  prune [--days n]         old messages + rows for sessions that are gone",
	"",
	"backend flags: --backend sqlite|md|postgres  --path <file-or-dir>  --url <pg-url>",
].join("\n");

async function main(argv: string[]): Promise<number> {
	if (argv[0] === "mcp") {
		const mcpArgs = parseArgs(argv.slice(1));
		const reexec = await maybeReexecUnderBun({
			backend: flagString(mcpArgs, "backend"),
			path: flagString(mcpArgs, "path"),
			url: flagString(mcpArgs, "url"),
			envFile: flagString(mcpArgs, "env-file"),
		});
		if (reexec !== null) return reexec;
		return await runMcpServer(argv.slice(1));
	}
	const args = parseArgs(argv);
	if (args.command === "help" || args.command === "--help" || args.command === "-h" || args.flags.help) {
		console.log(USAGE);
		return 0;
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
		throw new Error(`unknown hook target '${target}' (supported: agy)`);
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
		return await runAgySidecar(storeConfig);
	}

	const bus = createStore(storeConfig);
	store = bus;
	switch (args.command) {
		case "roster":
		case "sessions":
		case "ls": {
			const rows = await bus.listSessions(Number(flagString(args, "limit") ?? 40));
			if (args.flags.json) console.log(JSON.stringify(rows, null, 2));
			else console.log(formatRoster(rows, flagString(args, "as")));
			return 0;
		}
		case "send":
		case "ask": {
			// Explicit, never defaulted: `send` with no recipient used to broadcast,
			// so a mistyped command reached every live session on every machine.
			const to = args.positional.shift();
			if (!to) {
				throw new Error(
					`${args.command} needs a recipient: peer-bus ${args.command} <name|id|host:<host>|all|last> <text|->`,
				);
			}
			const me = await resolveIdentity(bus, args);
			const kind = (flagString(args, "kind") ?? (args.command === "ask" ? "ask" : "note")) as Kind;
			const replyTo = flagString(args, "reply-to");
			const result = await bus.send(me, to, kind, await messageText(args), {
				replyTo: replyTo ? Number(replyTo) : null,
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
			// Address the question's sender, not whoever wrote last: with several
			// sessions on the bus those are different sessions.
			const to = question.from_id === me.id ? question.to_id ?? "last" : question.from_id;
			const result = await bus.send(me, to, "reply", await messageText(args), { replyTo });
			console.log(`sent reply #${result.id} to ${result.recipients[0]?.name ?? "?"}`);
			return 0;
		}
		case "inbox": {
			const me = await resolveIdentity(bus, args);
			const rows = await bus.recent(me.id, Number(flagString(args, "limit") ?? 20));
			console.log(rows.reverse().map((row) => formatMessage(row, me.id)).join("\n\n") || "(no traffic)");
			return 0;
		}
		case "tail": {
			const as = flagString(args, "as");
			const me = as ? await resolveIdentity(bus, args) : null;
			const reader = flagString(args, "reader") ?? (me ? "cli-tail" : "tail-all");
			const interval = Math.max(1, Number(flagString(args, "interval") ?? 5)) * 1000;
			await bus.initCursor(reader, me?.id ?? "*");
			console.log(`tailing ${me ? `messages to ${me.name}` : "all traffic"} (ctrl-c to stop)`);
			for (;;) {
				const rows = await bus.poll(reader, me?.id ?? "*", 50, { all: !me });
				for (const row of rows) console.log(formatMessage(row, me?.id));
				await sleep(interval);
			}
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
		case "migrate": {
			await bus.migrate();
			console.log("bus schema applied");
			return 0;
		}
		case "prune": {
			const days = Number(flagString(args, "days") ?? 14);
			const messages = await bus.prune(days);
			const sessions = await bus.sweepSessions();
			console.log(
				`deleted ${messages} message(s) older than ${days} days, ${sessions} registry row(s) for sessions that are gone`,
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
