#!/usr/bin/env bun
import { runMcpServer } from "../src/mcp.ts";
import { maybeReexecUnderBun } from "../src/setup.ts";

const argv = process.argv.slice(2);
const flags: Record<string, string> = {};
for (let i = 0; i < argv.length; i++) {
	const token = argv[i]!;
	if (!token.startsWith("--")) continue;
	const [name, inline] = token.slice(2).split("=", 2) as [string, string | undefined];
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
