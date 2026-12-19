#!/usr/bin/env bun
import { runMcpServer } from "../src/mcp.ts";
import { maybeReexecUnderBun } from "../src/setup.ts";

const argv = process.argv.slice(2);
const flags: Record<string, string> = {};
for (let i = 0; i < argv.length; i++) {
	const token = argv[i]!;
	if (!token.startsWith("--")) continue;
	const raw = token.slice(2);
	const eq = raw.indexOf("=");
	const name = eq === -1 ? raw : raw.slice(0, eq);
	const inline = eq === -1 ? undefined : raw.slice(eq + 1);
	if (inline !== undefined) flags[name] = inline;
	else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) flags[name] = argv[++i]!;
}

const reexec = await maybeReexecUnderBun({
	backend: flags.backend,
	path: flags.path,
	url: flags.url,
	envFile: flags["env-file"],
});
if (reexec !== null) process.exit(reexec);

const code = await runMcpServer(argv);
process.exit(code);
