/**
 * Shared CLI argument parser for `peer-bus`.
 *
 * Supports:
 *   - repeatable flags (`--label k=v --label k2=v2`, `--attach f1 --attach f2`)
 *   - separate post-`--` tokens (`afterDash`) for `tasks run ... -- <cmd...>`
 *   - first-`=` inline value splitting (`--label=kind=bug` -> `"kind=bug"`)
 *   - explicit boolean flag set so boolean flags never swallow positionals
 */
export interface ParsedCliArgs {
	command: string;
	positional: string[];
	flags: Record<string, string | boolean>;
	multiFlags: Record<string, string[]>;
	afterDash: string[];
}

export const CLI_BOOLEAN_FLAGS = new Set([
	"json",
	"dry-run",
	"all",
	"npx",
	"bunx",
	"local",
	"purge",
	"help",
	"allow-remote",
	"supervisor",
	"transcripts",
	"no-transcripts",
	"no-auth-local",
	"trust-tailscale",
	"open",
	"remove",
	"allow-sensitive",
	"reopen",
	"force",
	"once",
	"board-compat",
	"shared",
	"auto-caps",
	"no-auto-caps",
	"systemd-scope",
	"dangerously-allow-any-cmd",
	"allow-local-unsigned",
	"allow-git-push",
	"allow-default-branch",
	"allow-tailscale-rsync",
	"fallback-local",
	"no-fallback",
	"async",
	"return-diff",
	"ed25519",
	"pool",
	"clear-needs",
	"pinned",
]);

export const CLI_MULTI_FLAGS = new Set([
	"label",
	"attach",
	"unset",
	"if-label",
	"allow-user",
	"allow-repo",
	"allow-cmd",
	"allow-agents",
	"allow-tailscale-host",
	"cap",
	"caps",
	"repo-seed",
	"file",
]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};
	const multiFlags: Record<string, string[]> = {};
	const afterDash: string[] = [];

	const pushMulti = (name: string, value: string): void => {
		let list = multiFlags[name];
		if (!list) {
			list = [];
			multiFlags[name] = list;
		}
		list.push(value);
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--") {
			afterDash.push(...argv.slice(i + 1));
			break;
		}
		if (token.startsWith("--") && token.length > 2) {
			const body = token.slice(2);
			const eqIdx = body.indexOf("=");
			const name = eqIdx === -1 ? body : body.slice(0, eqIdx);
			const inline = eqIdx === -1 ? undefined : body.slice(eqIdx + 1);
			if (inline !== undefined) {
				flags[name] = inline;
				if (CLI_MULTI_FLAGS.has(name)) pushMulti(name, inline);
			} else if (
				!CLI_BOOLEAN_FLAGS.has(name) &&
				argv[i + 1] !== undefined &&
				!argv[i + 1]!.startsWith("--")
			) {
				const value = argv[++i]!;
				flags[name] = value;
				if (CLI_MULTI_FLAGS.has(name)) pushMulti(name, value);
			} else {
				flags[name] = true;
			}
			continue;
		}
		positional.push(token);
	}
	return { command: positional.shift() ?? "help", positional, flags, multiFlags, afterDash };
}

export function flagString(args: ParsedCliArgs, name: string): string | undefined {
	const value = args.flags[name];
	return typeof value === "string" ? value : undefined;
}

export function flagList(args: ParsedCliArgs, name: string): string[] {
	const list = args.multiFlags[name];
	if (list && list.length > 0) return list;
	const single = flagString(args, name);
	return single !== undefined ? [single] : [];
}
