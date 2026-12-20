import { afterEach, describe, expect, test } from "vitest";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	detectDockerHermesWrapper,
	formatDoctorReport,
	formatSetupReport,
	formatUninstallReport,
	parseHarnessList,
	parseHermesPeerBus,
	parseT3CodePeerBus,
	removeCodexToml,
	removeHermesMcpYaml,
	runDoctor,
	runSetup,
	runUninstall,
	upsertCodexToml,
	upsertHermesMcpYaml,
	type SetupEnv,
} from "../src/setup.ts";
import { resolveStoreConfig } from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-setup-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakePackage(root: string, withDist = true): string {
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "peer-bus", version: "0.1.0" }));
	writeFileSync(join(root, "src", "index.ts"), "export default function() {}\n");
	writeFileSync(join(root, "bin", "mcp.ts"), "#!/usr/bin/env bun\n");
	writeFileSync(join(root, "bin", "bus.ts"), "#!/usr/bin/env bun\n");
	if (withDist) {
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist", "mcp.js"), "#!/usr/bin/env node\n");
		writeFileSync(join(root, "dist", "bus.js"), "#!/usr/bin/env node\n");
	}
	return root;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("parseHarnessList", () => {
	test("parses aliases and deduplicates", () => {
		expect(parseHarnessList("claude, antigravity, codex, claude-code, cursor, vs-code, code, desktop, claudedesktop")).toEqual([
			"claude-code",
			"agy",
			"codex",
			"cursor",
			"vscode",
			"claude-desktop",
		]);
		expect(parseHarnessList(undefined)).toBeUndefined();
	});

	test("throws on unknown harness", () => {
		expect(() => parseHarnessList("unknown-agent")).toThrow(/unknown harness/);
	});
});

describe("Codex TOML editor", () => {
	test("appends cleanly, updates in place, and preserves unrelated sections and comments", () => {
		const original = [
			"# user codex config",
			'model = "o3"',
			"",
			"[mcp_servers.other]",
			'command = "other-mcp"',
			'args = ["--flag"]',
			"",
		].join("\n");

		const added = upsertCodexToml(original, "/usr/bin/node", ["/pkg/dist/mcp.js", "--agent", "codex"]);
		expect(added.action).toBe("configured");
		expect(added.next).toContain("# user codex config");
		expect(added.next).toContain("[mcp_servers.other]");
		expect(added.next).toContain("[mcp_servers.peer-bus]");
		expect(added.next).toContain('command = "/usr/bin/node"');

		// Idempotent second call
		const same = upsertCodexToml(added.next, "/usr/bin/node", ["/pkg/dist/mcp.js", "--agent", "codex"]);
		expect(same.action).toBe("unchanged");
		expect(same.next).toBe(added.next);

		// Update in place when args change, preserving subsequent sections
		const withFollowing = `${added.next}\n[mcp_servers.after]\ncommand = "after"\n`;
		const updated = upsertCodexToml(withFollowing, "/usr/bin/bun", [
			"/pkg/dist/mcp.js",
			"--agent",
			"codex",
			"--backend",
			"md",
		]);
		expect(updated.action).toBe("updated");
		expect(updated.next).toContain('command = "/usr/bin/bun"');
		expect(updated.next).toContain('"--backend", "md"');
		expect(updated.next).toContain("[mcp_servers.other]");
		expect(updated.next).toContain("[mcp_servers.after]");

		// Remove strips peer-bus + subtables while keeping everything else
		const withSubtable = updated.next.replace(
			"[mcp_servers.after]",
			'[mcp_servers.peer-bus.env]\nFOO = "bar"\n\n[mcp_servers.after]',
		);
		const removed = removeCodexToml(withSubtable);
		expect(removed.removed).toBe(true);
		expect(removed.next).not.toContain("peer-bus");
		expect(removed.next).not.toContain('FOO = "bar"');
		expect(removed.next).toContain("[mcp_servers.other]");
		expect(removed.next).toContain("[mcp_servers.after]");
		expect(removed.next).toContain("# user codex config");
	});
});

describe("runSetup, runUninstall, and runDoctor", () => {
	test("auto-detects installed harnesses, preserves unrelated config, and is idempotent", () => {
		const homeDir = makeTempDir("peer-bus-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));

		// Simulate claude-code, codex, and agy installed; omp and opencode not installed
		mkdirSync(join(homeDir, ".claude"), { recursive: true });
		mkdirSync(join(homeDir, ".codex"), { recursive: true });
		mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });

		writeFileSync(
			join(homeDir, ".claude.json"),
			JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "foo", args: [] } } }, null, 2),
		);
		writeFileSync(
			join(homeDir, ".gemini", "config", "mcp_config.json"),
			JSON.stringify({ mcpServers: { keepme: { command: "bar", args: [] } } }, null, 2),
		);
		writeFileSync(join(homeDir, ".codex", "config.toml"), 'model = "gpt-5"\n');

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: false,
			which: () => null,
		};

		const first = runSetup({}, env);
		expect(first.mode).toBe("local");
		const byHarness = new Map(first.results.map((r) => [r.harness, r]));
		expect(byHarness.get("claude-code")?.status).toBe("configured");
		expect(byHarness.get("agy")?.status).toBe("configured");
		expect(byHarness.get("codex")?.status).toBe("configured");
		expect(byHarness.get("omp")?.status).toBe("skipped");
		expect(byHarness.get("opencode")?.status).toBe("skipped");

		// Verify existing keys preserved
		const claudeJson = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			theme: string;
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(claudeJson.theme).toBe("dark");
		expect(claudeJson.mcpServers.existing).toEqual({ command: "foo", args: [] });
		expect(claudeJson.mcpServers["peer-bus"]?.command).toBe(process.execPath);
		expect(claudeJson.mcpServers["peer-bus"]?.args).toEqual([
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"claude-code",
			"--hook-managed",
		]);
		const claudeSettings = JSON.parse(readFileSync(join(homeDir, ".claude", "settings.json"), "utf8")) as {
			hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
		};
		expect(claudeSettings.hooks?.SessionStart?.length).toBeGreaterThan(0);
		expect(claudeSettings.hooks?.UserPromptSubmit?.length).toBeGreaterThan(0);
		expect(claudeSettings.hooks?.PreToolUse?.[0]?.matcher).toBe(".*");
		expect(claudeSettings.hooks?.Stop?.length).toBeGreaterThan(0);

		const agyJson = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(agyJson.mcpServers.keepme).toBeDefined();
		expect(agyJson.mcpServers["peer-bus"]?.args).toEqual([
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"agy",
			"--hook-managed",
		]);
		const agyHooks = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "hooks.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(agyHooks["peer-bus"]).toBeDefined();
		expect(existsSync(join(homeDir, ".gemini", "config", "rules", "peer-bus.md"))).toBe(true);
		expect(existsSync(join(homeDir, ".gemini", "config", "sidecars", "peer-bus", "sidecar.json"))).toBe(true);

		// Second run is a clean no-op
		const second = runSetup({}, env);
		const secondByHarness = new Map(second.results.map((r) => [r.harness, r]));
		expect(secondByHarness.get("claude-code")?.status).toBe("unchanged");
		expect(secondByHarness.get("agy")?.status).toBe("unchanged");
		expect(secondByHarness.get("codex")?.status).toBe("unchanged");

		// Backend flags propagate on update
		const mdPath = join(homeDir, "notes", "bus.md");
		const third = runSetup({ backend: "md", path: mdPath }, env);
		expect(new Map(third.results.map((r) => [r.harness, r])).get("claude-code")?.status).toBe("updated");
		const updatedClaude = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { args: string[] }>;
		};
		expect(updatedClaude.mcpServers["peer-bus"]?.args).toContain("--backend");
		expect(updatedClaude.mcpServers["peer-bus"]?.args).toContain("md");
		expect(updatedClaude.mcpServers["peer-bus"]?.args).toContain(mdPath);

		// Uninstall removes only peer-bus
		const removed = runUninstall({}, env);
		const removedByHarness = new Map(removed.map((r) => [r.harness, r]));
		expect(removedByHarness.get("claude-code")?.status).toBe("removed");
		expect(removedByHarness.get("agy")?.status).toBe("removed");
		expect(removedByHarness.get("codex")?.status).toBe("removed");

		const claudeAfter = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			theme: string;
			mcpServers: Record<string, unknown>;
		};
		expect(claudeAfter.theme).toBe("dark");
		expect(claudeAfter.mcpServers.existing).toBeDefined();
		expect(claudeAfter.mcpServers["peer-bus"]).toBeUndefined();
	});

	test("supports --all, --dry-run, and omp symlink safety", () => {
		const homeDir = makeTempDir("peer-bus-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: false,
			which: () => null,
		};

		// Dry run touches nothing
		const dry = runSetup({ all: true, dryRun: true }, env);
		expect(dry.dryRun).toBe(true);
		expect(dry.results.every((r) => r.status === "configured")).toBe(true);
		expect(existsSync(join(homeDir, ".claude.json"))).toBe(false);
		expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(false);
		expect(formatSetupReport(dry)).toContain("dry run");

		// Real --all creates all 5 configs including omp symlink and opencode
		const applied = runSetup({ all: true }, env);
		expect(applied.results.every((r) => r.status === "configured")).toBe(true);

		const ompLink = join(homeDir, ".omp", "agent", "extensions", "peer-bus");
		expect(lstatSync(ompLink).isSymbolicLink()).toBe(true);
		expect(readlinkSync(ompLink)).toBe(join(packageRoot, "src"));

		const openCodeJson = JSON.parse(
			readFileSync(join(homeDir, ".config", "opencode", "opencode.json"), "utf8"),
		) as { mcp: Record<string, { type: string; command: string[]; enabled: boolean }> };
		expect(openCodeJson.mcp["peer-bus"]?.type).toBe("local");
		expect(openCodeJson.mcp["peer-bus"]?.enabled).toBe(true);
		expect(openCodeJson.mcp["peer-bus"]?.command).toEqual([
			process.execPath,
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"opencode",
		]);

		// Refuses to overwrite a real directory at omp extension path
		rmSync(ompLink);
		mkdirSync(ompLink, { recursive: true });
		const protectedSetup = runSetup({ only: ["omp"] }, env);
		expect(protectedSetup.results.find((r) => r.harness === "omp")?.status).toBe("warning");
		const protectedUninstall = runUninstall({ only: ["omp"] }, env);
		expect(protectedUninstall[0]?.status).toBe("warning");
		expect(existsSync(ompLink)).toBe(true);
	});

	test("detects ephemeral npx cache and switches MCP configs to npx without touching omp", () => {
		const homeDir = makeTempDir("peer-bus-home-");
		const npxRoot = join(makeTempDir("peer-bus-cache-"), "_npx", "abc123", "node_modules", "peer-bus");
		makeFakePackage(npxRoot);

		const env: SetupEnv = {
			homeDir,
			packageRoot: npxRoot,
			execPath: process.execPath,
			isBun: false,
			which: (bin) => (bin === "npx" ? "/mock/bin/npx" : null),
		};

		const report = runSetup({ all: true }, env);
		expect(report.mode).toBe("npx");
		expect(report.ephemeral).toBe(true);
		expect(report.warnings.length).toBeGreaterThan(0);

		const omp = report.results.find((r) => r.harness === "omp");
		expect(omp?.status).toBe("skipped");

		const claudeJson = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(claudeJson.mcpServers["peer-bus"]?.command).toBe("/mock/bin/npx");
		expect(claudeJson.mcpServers["peer-bus"]?.args).toEqual([
			"-y",
			"peer-bus@0.1.0",
			"mcp",
			"--agent",
			"claude-code",
			"--hook-managed",
		]);
	});

	test("does not clobber malformed JSON files", () => {
		const homeDir = makeTempDir("peer-bus-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		writeFileSync(join(homeDir, ".claude.json"), "{ invalid json");

		const report = runSetup(
			{ only: ["claude-code"] },
			{ homeDir, packageRoot, execPath: process.execPath, isBun: false, which: () => null },
		);
		expect(report.results.find((r) => r.harness === "claude-code")?.status).toBe("error");
		expect(readFileSync(join(homeDir, ".claude.json"), "utf8")).toBe("{ invalid json");
	});

	test("doctor reports healthy configs and catches missing entrypoints", async () => {
		const homeDir = makeTempDir("peer-bus-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		const dbPath = join(homeDir, "bus.sqlite");
		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: "Bun" in globalThis,
			which: () => null,
		};

		runSetup({ all: true }, env);

		const healthy = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		expect(healthy.ok).toBe(true);
		expect(healthy.store.ok).toBe(true);
		expect(healthy.harnesses.every((h) => h.configured && h.healthy)).toBe(true);
		expect(formatDoctorReport(healthy)).toContain("[ok]");

		// Delete dist/mcp.js to simulate a stale/broken install
		rmSync(join(packageRoot, "dist", "mcp.js"));
		const broken = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		expect(broken.ok).toBe(false);
		expect(broken.harnesses.find((h) => h.harness === "claude-code")?.healthy).toBe(false);
		expect(broken.harnesses.find((h) => h.harness === "claude-code")?.detail).toContain("entrypoint missing");
	});

	test("auto-selects Bun when postgres.env is present, and respects explicit --backend sqlite opt-out", () => {
		const homeDir = makeTempDir("peer-bus-neon-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		mkdirSync(join(homeDir, ".config", "peer-bus"), { recursive: true });
		writeFileSync(
			join(homeDir, ".config", "peer-bus", "postgres.env"),
			'PEER_BUS_URL="postgresql://user:pass@localhost:5432/peer_bus"\n',
		);

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: "/mock/bin/node",
			isBun: false,
			which: (bin) => (bin === "bun" ? "/mock/bin/bun" : null),
		};

		// With postgres.env present and no explicit backend, Node setup selects Bun automatically
		runSetup({ only: ["agy"] }, env);
		const neonCfg = JSON.parse(
			readFileSync(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf8"),
		) as { mcpServers: Record<string, { command: string; args: string[] }> };
		expect(neonCfg.mcpServers["peer-bus"]?.command).toBe("/mock/bin/bun");
		expect(neonCfg.mcpServers["peer-bus"]?.args).toEqual([
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"agy",
			"--hook-managed",
		]);

		// Explicit --backend sqlite overrides postgres.env and uses Node + passes --backend sqlite
		runSetup({ only: ["agy"], backend: "sqlite" }, env);
		const sqliteCfg = JSON.parse(
			readFileSync(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf8"),
		) as { mcpServers: Record<string, { command: string; args: string[] }> };
		expect(sqliteCfg.mcpServers["peer-bus"]?.command).toBe("/mock/bin/node");
		expect(sqliteCfg.mcpServers["peer-bus"]?.args).toEqual([
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"agy",
			"--hook-managed",
			"--backend",
			"sqlite",
		]);
	});

	test("preserves 0600 permissions, writes new configs as 0600, and updates symlinked dotfiles in place", () => {
		const homeDir = makeTempDir("peer-bus-perm-home-");
		const dotfilesDir = makeTempDir("peer-bus-dotfiles-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));

		// Existing private 0600 ~/.claude.json
		const claudeFile = join(homeDir, ".claude.json");
		writeFileSync(claudeFile, JSON.stringify({ theme: "dark" }), { mode: 0o600 });
		chmodSync(claudeFile, 0o600);

		// Symlinked dotfiles config for agy
		const dotfilesMcp = join(dotfilesDir, "mcp_config.json");
		writeFileSync(dotfilesMcp, JSON.stringify({ mcpServers: { other: { command: "x", args: [] } } }), { mode: 0o600 });
		chmodSync(dotfilesMcp, 0o600);
		mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });
		const agyLink = join(homeDir, ".gemini", "config", "mcp_config.json");
		symlinkSync(dotfilesMcp, agyLink);

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: "/mock/bin/node",
			isBun: false,
			which: () => null,
		};

		runSetup({ only: ["claude-code", "agy", "codex"] }, env);

		// Existing 0600 file stayed 0600
		expect(statSync(claudeFile).mode & 0o777).toBe(0o600);
		// Newly created codex config is 0600 (not world-readable)
		const codexFile = join(homeDir, ".codex", "config.toml");
		expect(statSync(codexFile).mode & 0o777).toBe(0o600);
		// Symlinked dotfiles config is still a symlink, target was updated and stayed 0600
		expect(lstatSync(agyLink).isSymbolicLink()).toBe(true);
		expect(readlinkSync(agyLink)).toBe(dotfilesMcp);
		expect(statSync(dotfilesMcp).mode & 0o777).toBe(0o600);
		const dotfilesParsed = JSON.parse(readFileSync(dotfilesMcp, "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(dotfilesParsed.mcpServers["peer-bus"]).toBeDefined();
		expect(dotfilesParsed.mcpServers.other).toBeDefined();

		// Uninstall also preserves permissions and symlink
		runUninstall({ only: ["claude-code", "agy"] }, env);
		expect(statSync(claudeFile).mode & 0o777).toBe(0o600);
		expect(lstatSync(agyLink).isSymbolicLink()).toBe(true);
		expect(statSync(dotfilesMcp).mode & 0o777).toBe(0o600);
	});

	test("resolves relative --path, persists custom store for omp, and keeps --url creds out of harness configs", () => {
		const homeDir = makeTempDir("peer-bus-store-home-");
		const workDir = makeTempDir("peer-bus-cwd-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));

		const env: SetupEnv = {
			homeDir,
			cwd: workDir,
			packageRoot,
			execPath: "/mock/bin/node",
			isBun: false,
			which: (bin) => (bin === "bun" ? "/mock/bin/bun" : null),
		};

		// Relative path is resolved to absolute and persisted to config.json for omp
		runSetup({ all: true, backend: "md", path: "./notes/bus.md" }, env);
		const expectedAbs = join(workDir, "notes", "bus.md");
		const claudeCfg = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { args: string[] }>;
		};
		expect(claudeCfg.mcpServers["peer-bus"]?.args).toContain(expectedAbs);
		expect(claudeCfg.mcpServers["peer-bus"]?.args).not.toContain("./notes/bus.md");

		// omp daemon (which calls resolveStoreConfig with no args) gets the exact same Markdown store
		const ompResolved = resolveStoreConfig({}, homeDir);
		expect(ompResolved.backend).toBe("md");
		expect(ompResolved.path).toBe(expectedAbs);
		expect(statSync(join(homeDir, ".config", "peer-bus", "config.json")).mode & 0o777).toBe(0o600);

		// --url stores credentials only in 0600 postgres.env, never in harness JSON/TOML files
		const pgUrl = "postgresql://user:secretpass@localhost:5432/peer_bus";
		runSetup({ all: true, backend: "postgres", url: pgUrl }, env);
		const envFile = join(homeDir, ".config", "peer-bus", "postgres.env");
		expect(statSync(envFile).mode & 0o777).toBe(0o600);
		expect(readFileSync(envFile, "utf8")).toContain(pgUrl);
		expect(readFileSync(join(homeDir, ".claude.json"), "utf8")).not.toContain("secretpass");
		expect(readFileSync(join(homeDir, ".codex", "config.toml"), "utf8")).not.toContain("secretpass");
		expect(resolveStoreConfig({}, homeDir).backend).toBe("postgres");

		// Full uninstall clears config.json while preserving postgres.env
		runUninstall({}, env);
		expect(existsSync(join(homeDir, ".config", "peer-bus", "config.json"))).toBe(false);
		expect(existsSync(envFile)).toBe(true);
	});

	test("preserves existing unmanaged fields (env, timeout, Codex keys) when re-running setup", () => {
		const homeDir = makeTempDir("peer-bus-preserve-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));

		writeFileSync(
			join(homeDir, ".claude.json"),
			JSON.stringify(
				{
					mcpServers: {
						"peer-bus": {
							command: "/old/bun",
							args: ["/old/mcp.ts"],
							env: { PEER_BUS_BACKEND: "md", PEER_BUS_PATH: "/custom/bus.md" },
							timeout: 120,
						},
					},
				},
				null,
				2,
			),
		);
		mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });
		writeFileSync(
			join(homeDir, ".gemini", "config", "mcp_config.json"),
			JSON.stringify(
				{
					mcpServers: {
						"peer-bus": {
							command: "/old/bun",
							args: ["/old/mcp.ts"],
							env: { PEER_BUS_URL: "postgresql://user:pass@localhost:5432/db" },
						},
					},
				},
				null,
				2,
			),
		);
		mkdirSync(join(homeDir, ".codex"), { recursive: true });
		writeFileSync(
			join(homeDir, ".codex", "config.toml"),
			[
				"[mcp_servers.peer-bus]",
				'command = "/old/bun"',
				'args = ["/old/mcp.ts"]',
				"startup_timeout_sec = 30",
				"",
				"[mcp_servers.peer-bus.env]",
				'PEER_BUS_BACKEND = "md"',
				"",
			].join("\n"),
		);

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: "/mock/bin/node",
			isBun: false,
			which: (bin) => (bin === "bun" ? "/mock/bin/bun" : null),
		};

		runSetup({ only: ["claude-code", "agy", "codex"] }, env);

		const claudeAfter = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; env?: Record<string, string>; timeout?: number }>;
		};
		expect(claudeAfter.mcpServers["peer-bus"]?.command).toBe("/mock/bin/node");
		expect(claudeAfter.mcpServers["peer-bus"]?.env).toEqual({
			PEER_BUS_BACKEND: "md",
			PEER_BUS_PATH: "/custom/bus.md",
		});
		expect(claudeAfter.mcpServers["peer-bus"]?.timeout).toBe(120);

		// Existing agy entry with PEER_BUS_URL in env keeps env AND selects Bun
		const agyAfter = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; env?: Record<string, string> }>;
		};
		expect(agyAfter.mcpServers["peer-bus"]?.command).toBe("/mock/bin/bun");
		expect(agyAfter.mcpServers["peer-bus"]?.env).toEqual({
			PEER_BUS_URL: "postgresql://user:pass@localhost:5432/db",
		});

		// Codex preserves startup_timeout_sec and [mcp_servers.peer-bus.env]
		const codexAfter = readFileSync(join(homeDir, ".codex", "config.toml"), "utf8");
		expect(codexAfter).toContain("startup_timeout_sec = 30");
		expect(codexAfter).toContain("[mcp_servers.peer-bus.env]");
		expect(codexAfter).toContain('PEER_BUS_BACKEND = "md"');
	});

	test("replaces multiline Codex args arrays cleanly without leaving trailing items", () => {
		const multiline = [
			'model = "o3"',
			"",
			"[mcp_servers.peer-bus]",
			'command = "/old/bun"',
			"args = [",
			'  "/old/mcp.ts",',
			'  "--agent",',
			'  "codex", # trailing comment',
			"]",
			"startup_timeout_sec = 45",
			"",
			"[mcp_servers.other]",
			'command = "other"',
			"",
		].join("\n");

		const updated = upsertCodexToml(multiline, "/mock/bin/node", ["/pkg/dist/mcp.js", "--agent", "codex"]);
		expect(updated.action).toBe("updated");
		expect(updated.next).toContain('command = "/mock/bin/node"');
		expect(updated.next).toContain('args = ["/pkg/dist/mcp.js", "--agent", "codex"]');
		expect(updated.next).not.toContain("/old/mcp.ts");
		expect(updated.next).not.toContain("trailing comment");
		expect(updated.next).toContain("startup_timeout_sec = 45");
		expect(updated.next).toContain("[mcp_servers.other]");
	});

	test("isolates --only --url into a per-harness env file, clears stale store env, and honors explicit unmatched --path", () => {
		const homeDir = makeTempDir("peer-bus-iso-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		mkdirSync(join(homeDir, ".config", "peer-bus"), { recursive: true });
		const sharedEnv = join(homeDir, ".config", "peer-bus", "postgres.env");
		writeFileSync(sharedEnv, 'PEER_BUS_URL="postgresql://old:pass@localhost:5432/shared"\n', { mode: 0o600 });

		// Existing claude entry has stale PEER_BUS_URL plus a custom non-store env var
		writeFileSync(
			join(homeDir, ".claude.json"),
			JSON.stringify({
				mcpServers: {
					"peer-bus": {
						command: "/old/bun",
						args: ["/old/mcp.ts"],
						env: {
							PEER_BUS_URL: "postgresql://stale:pass@localhost:5432/old",
							CUSTOM_FLAG: "keep-me",
						},
					},
				},
			}),
		);

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: "/mock/bin/node",
			isBun: false,
			which: (bin) => (bin === "bun" ? "/mock/bin/bun" : null),
		};

		// --only claude-code --url NEW must NOT overwrite shared postgres.env
		runSetup({ only: ["claude-code"], url: "postgresql://new:pass@localhost:5432/claude_only" }, env);
		expect(readFileSync(sharedEnv, "utf8")).toContain("localhost:5432/shared");
		const claudeEnvFile = join(homeDir, ".config", "peer-bus", "postgres.claude-code.env");
		expect(statSync(claudeEnvFile).mode & 0o777).toBe(0o600);
		expect(readFileSync(claudeEnvFile, "utf8")).toContain("localhost:5432/claude_only");

		const claudeAfter = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
		};
		expect(claudeAfter.mcpServers["peer-bus"]?.args).toContain("--env-file");
		expect(claudeAfter.mcpServers["peer-bus"]?.args).toContain(claudeEnvFile);
		// Stale PEER_BUS_URL removed so --env-file takes effect, custom env kept
		expect(claudeAfter.mcpServers["peer-bus"]?.env).toEqual({ CUSTOM_FLAG: "keep-me" });

		// Re-running `setup --only claude-code` without store flags preserves the per-harness env file + Bun
		runSetup({ only: ["claude-code"] }, env);
		const claudeRerun = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(claudeRerun.mcpServers["peer-bus"]?.command).toBe("/mock/bin/bun");
		expect(claudeRerun.mcpServers["peer-bus"]?.args).toContain("--env-file");
		expect(claudeRerun.mcpServers["peer-bus"]?.args).toContain(claudeEnvFile);

		// Plain full `setup` resets to shared/default and removes obsolete per-harness env file
		runSetup({ all: true }, env);
		expect(existsSync(claudeEnvFile)).toBe(false);
		runSetup({ only: ["claude-code"] }, env);
		const claudeAfterReset = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
			mcpServers: Record<string, { args: string[] }>;
		};
		expect(claudeAfterReset.mcpServers["peer-bus"]?.args).not.toContain(claudeEnvFile);

		// Missing explicit --env-file selects postgres (so resolvePostgresUrl fails instead of falling back to SQLite)
		expect(resolveStoreConfig({ envFile: "/nonexistent/env" }, homeDir)).toEqual({
			backend: "postgres",
			envFile: "/nonexistent/env",
		});

		// Explicit unmatched --path overrides persisted config.json
		runSetup({ all: true, backend: "md", path: join(homeDir, "saved.md") }, env);
		expect(resolveStoreConfig({}, homeDir).backend).toBe("md");
		expect(resolveStoreConfig({ path: ":memory:" }, homeDir)).toEqual({ backend: "sqlite", path: ":memory:" });
		expect(resolveStoreConfig({ path: "/tmp/custom-bus-no-ext" }, homeDir)).toEqual({
			backend: "sqlite",
			path: "/tmp/custom-bus-no-ext",
		});

		// Failed uninstall (malformed JSON) does NOT delete the harness's private env file
		runSetup({ only: ["claude-code"], url: "postgresql://new:pass@localhost:5432/claude_only" }, env);
		writeFileSync(join(homeDir, ".claude.json"), "{ malformed");
		const failedUninstall = runUninstall({ only: ["claude-code"] }, env);
		expect(failedUninstall[0]?.status).toBe("error");
		expect(existsSync(claudeEnvFile)).toBe(true);

		// Uninstall report calls out remaining shared postgres.env, and --purge deletes it
		writeFileSync(join(homeDir, ".claude.json"), JSON.stringify({ mcpServers: { "peer-bus": { command: "x", args: [] } } }));
		const normalUninstall = runUninstall({}, env);
		expect(existsSync(claudeEnvFile)).toBe(false);
		expect(existsSync(sharedEnv)).toBe(true);
		expect(formatUninstallReport(normalUninstall, false, env)).toContain(sharedEnv);

		runUninstall({ purge: true }, env);
		expect(existsSync(sharedEnv)).toBe(false);
	});

	test("strips multiline TOML string store env values cleanly from [mcp_servers.peer-bus.env]", () => {
		const multilineEnv = [
			"[mcp_servers.peer-bus]",
			'command = "/old/bun"',
			'args = ["/old/mcp.ts"]',
			"",
			"[mcp_servers.peer-bus.env]",
			'PEER_BUS_URL = """',
			"postgresql://old:pass@localhost:5432/old",
			'"""',
			'KEEP_VAR = "still-here"',
			"",
		].join("\n");

		const updated = upsertCodexToml(multilineEnv, "/mock/bin/node", ["/pkg/dist/mcp.js", "--agent", "codex"], true);
		expect(updated.action).toBe("updated");
		expect(updated.next).not.toContain("PEER_BUS_URL");
		expect(updated.next).not.toContain("localhost:5432/old");
		expect(updated.next).not.toContain('"""');
		expect(updated.next).toContain('KEEP_VAR = "still-here"');
	});

	test("configures, diagnoses, and uninstalls cursor, vscode, and claude-desktop across platforms", async () => {
		const homeDir = makeTempDir("peer-bus-ide-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-pkg-"));
		const dbPath = join(homeDir, "bus.sqlite");

		// Simulate macOS installs of Cursor, VS Code, and Claude Desktop
		mkdirSync(join(homeDir, ".cursor"), { recursive: true });
		mkdirSync(join(homeDir, "Library", "Application Support", "Code", "User"), { recursive: true });
		mkdirSync(join(homeDir, "Library", "Application Support", "Claude"), { recursive: true });

		writeFileSync(
			join(homeDir, ".cursor", "mcp.json"),
			JSON.stringify({ mcpServers: { existing: { command: "foo", args: [] } } }, null, 2),
		);
		writeFileSync(
			join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json"),
			JSON.stringify({ servers: { existing: { type: "stdio", command: "bar", args: [] } } }, null, 2),
		);
		writeFileSync(
			join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
			JSON.stringify({ globalShortcut: "Ctrl+Space", mcpServers: {} }, null, 2),
		);

		const macEnv: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: "Bun" in globalThis,
			platform: "darwin",
			which: () => null,
		};

		const setupReport = runSetup({}, macEnv);
		const byHarness = new Map(setupReport.results.map((r) => [r.harness, r]));
		expect(byHarness.get("cursor")?.status).toBe("configured");
		expect(byHarness.get("vscode")?.status).toBe("configured");
		expect(byHarness.get("claude-desktop")?.status).toBe("configured");
		expect(byHarness.get("claude-code")?.status).toBe("skipped");

		const cursorCfg = JSON.parse(readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(cursorCfg.mcpServers.existing).toBeDefined();
		expect(cursorCfg.mcpServers["peer-bus"]?.args).toEqual([join(packageRoot, "dist", "mcp.js"), "--agent", "cursor"]);

		const vscodeCfg = JSON.parse(
			readFileSync(join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json"), "utf8"),
		) as { servers: Record<string, { type: string; command: string; args: string[] }> };
		expect(vscodeCfg.servers.existing).toBeDefined();
		expect(vscodeCfg.servers["peer-bus"]?.type).toBe("stdio");
		expect(vscodeCfg.servers["peer-bus"]?.args).toEqual([join(packageRoot, "dist", "mcp.js"), "--agent", "vscode"]);

		const desktopCfg = JSON.parse(
			readFileSync(
				join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
				"utf8",
			),
		) as { globalShortcut: string; mcpServers: Record<string, { command: string; args: string[] }> };
		expect(desktopCfg.globalShortcut).toBe("Ctrl+Space");
		expect(desktopCfg.mcpServers["peer-bus"]?.args).toEqual([
			join(packageRoot, "dist", "mcp.js"),
			"--agent",
			"claude-desktop",
		]);

		// Doctor validates all 3
		const doctor = await runDoctor({ backend: "sqlite", path: dbPath }, macEnv);
		expect(doctor.ok).toBe(true);
		for (const id of ["cursor", "vscode", "claude-desktop"] as const) {
			const h = doctor.harnesses.find((x) => x.harness === id);
			expect(h?.configured).toBe(true);
			expect(h?.healthy).toBe(true);
		}

		// Uninstall cleanly removes only peer-bus
		const uninstalled = runUninstall({ only: ["cursor", "vscode", "claude-desktop"] }, macEnv);
		expect(uninstalled.every((r) => r.status === "removed")).toBe(true);
		const vscodeAfter = JSON.parse(
			readFileSync(join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json"), "utf8"),
		) as { servers: Record<string, unknown> };
		expect(vscodeAfter.servers.existing).toBeDefined();
		expect(vscodeAfter.servers["peer-bus"]).toBeUndefined();

		// Linux and Windows path resolution
		const linuxHome = makeTempDir("peer-bus-linux-home-");
		const linuxSetup = runSetup(
			{ only: ["vscode", "claude-desktop"] },
			{ homeDir: linuxHome, packageRoot, execPath: process.execPath, isBun: false, platform: "linux", which: () => null },
		);
		expect(linuxSetup.results.find((r) => r.harness === "vscode")?.configPath).toBe(
			join(linuxHome, ".config", "Code", "User", "mcp.json"),
		);
		expect(linuxSetup.results.find((r) => r.harness === "claude-desktop")?.configPath).toBe(
			join(linuxHome, ".config", "Claude", "claude_desktop_config.json"),
		);

		const winHome = makeTempDir("peer-bus-win-home-");
		const winAppData = join(winHome, "AppData", "Roaming");
		const winSetup = runSetup(
			{ only: ["vscode", "claude-desktop"] },
			{
				homeDir: winHome,
				appDataDir: winAppData,
				packageRoot,
				execPath: process.execPath,
				isBun: false,
				platform: "win32",
				which: () => null,
			},
		);
		expect(winSetup.results.find((r) => r.harness === "vscode")?.configPath).toBe(
			join(winAppData, "Code", "User", "mcp.json"),
		);
		expect(winSetup.results.find((r) => r.harness === "claude-desktop")?.configPath).toBe(
			join(winAppData, "Claude", "claude_desktop_config.json"),
		);
	});
});

describe("Hermes Agent YAML editor, setup, uninstall, and doctor", () => {
	test("handles empty file, mcp_servers: {}, mcp_servers: null/~, commented # mcp_servers:, quoted keys, siblings, clearStoreEnv, and safe last-entry removal", () => {
		expect(parseHarnessList("hermes, hermes-agent")).toEqual(["hermes"]);

		// 1. Fresh empty file
		const fresh = upsertHermesMcpYaml("", "/usr/bin/node", ["/pkg/dist/mcp.js", "--agent", "hermes"]);
		expect(fresh.action).toBe("configured");
		expect(parseHermesPeerBus(fresh.next)).toEqual({
			command: "/usr/bin/node",
			args: ["/pkg/dist/mcp.js", "--agent", "hermes"],
		});
		// Idempotent repeat
		expect(upsertHermesMcpYaml(fresh.next, "/usr/bin/node", ["/pkg/dist/mcp.js", "--agent", "hermes"]).action).toBe("unchanged");
		// Last-entry removal MUST write `mcp_servers: {}` (never bare `mcp_servers:` -> Python None!)
		const removedFresh = removeHermesMcpYaml(fresh.next);
		expect(removedFresh.removed).toBe(true);
		expect(removedFresh.next).toContain("mcp_servers: {}");
		expect(parseHermesPeerBus(removedFresh.next)).toBeNull();

		// 2. Existing `mcp_servers: {}` and `mcp_servers: null` / `~` + commented `# mcp_servers:`
		for (const emptyForm of ["mcp_servers: {}", "mcp_servers: null", "mcp_servers: ~", "mcp_servers:"]) {
			const yaml = [
				"# mcp_servers: commented example",
				"model:",
				"  default: claude-sonnet-4",
				emptyForm,
				"terminal:",
				"  backend: local",
				"",
			].join("\n");
			const added = upsertHermesMcpYaml(yaml, "/opt/bin/bun", ["/path with space/dist/mcp.js", "--agent", "hermes"]);
			expect(added.action).toBe("configured");
			expect(added.next).toContain("# mcp_servers: commented example");
			expect(added.next).toContain("terminal:");
			expect(parseHermesPeerBus(added.next)).toEqual({
				command: "/opt/bin/bun",
				args: ["/path with space/dist/mcp.js", "--agent", "hermes"],
			});
			const rem = removeHermesMcpYaml(added.next);
			expect(rem.removed).toBe(true);
			expect(rem.next).toContain("mcp_servers: {}");
			expect(rem.next).toContain("terminal:");
		}

		// 3. Quoted `"peer-bus":`, sibling stdio + SSE servers, unmanaged subkeys (`timeout`, `env`), and `clearStoreEnv`
		const richYaml = [
			"model:",
			"  default: gpt-5",
			"mcp_servers:",
			"  github:",
			'    command: "npx"',
			'    args: ["-y", "@modelcontextprotocol/server-github"]',
			'  "peer-bus":',
			'    command: "/old/node"',
			"    args:",
			'      - "/old/mcp.js"',
			"    timeout: 45",
			"    env:",
			'      PEER_BUS_URL: "postgres://stale"',
			'      CUSTOM_TOKEN: "keep-me"',
			"  remote_sse:",
			'    url: "https://mcp.example.com/sse"',
			"",
		].join("\n");

		const updated = upsertHermesMcpYaml(richYaml, "/new/bun", ["/new/dist/mcp.js", "--agent", "hermes"], true);
		expect(updated.action).toBe("updated");
		expect(updated.next).toContain("github:");
		expect(updated.next).toContain("remote_sse:");
		expect(updated.next).toContain("timeout: 45");
		expect(updated.next).toContain('CUSTOM_TOKEN: "keep-me"');
		expect(updated.next).not.toContain("PEER_BUS_URL");
		expect(parseHermesPeerBus(updated.next)).toEqual({
			command: "/new/bun",
			args: ["/new/dist/mcp.js", "--agent", "hermes"],
		});

		// Removing peer-bus preserves siblings and does NOT replace with `{}`
		const removedRich = removeHermesMcpYaml(updated.next);
		expect(removedRich.removed).toBe(true);
		expect(removedRich.next).toContain("github:");
		expect(removedRich.next).toContain("remote_sse:");
		expect(removedRich.next).not.toContain("peer-bus");
		expect(removedRich.next).not.toContain("mcp_servers: {}");
	});

	test("runSetup, runDoctor (native + binary-safe docker exec wrapper), and runUninstall work for hermes", async () => {
		const homeDir = makeTempDir("peer-bus-hermes-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-hermes-pkg-"));
		const binDir = join(homeDir, ".local", "bin");
		mkdirSync(join(homeDir, ".hermes"), { recursive: true });
		mkdirSync(binDir, { recursive: true });

		// Write a realistic docker exec wrapper (like local ~/.local/bin/hermes)
		const wrapperPath = join(binDir, "hermes");
		writeFileSync(wrapperPath, '#!/bin/sh\nexec docker exec -it hermes-serve /opt/hermes/.venv/bin/hermes "$@"\n', {
			mode: 0o755,
		});

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: false,
			platform: "darwin",
			which: (bin) => (bin === "hermes" ? wrapperPath : null),
		};

		const setup = runSetup({ only: ["hermes"] }, env);
		const hr = setup.results.find((r) => r.harness === "hermes");
		expect(hr?.status).toBe("configured");
		expect(hr?.configPath).toBe(join(homeDir, ".hermes", "config.yaml"));

		// Idempotent re-run
		const setup2 = runSetup({ only: ["hermes"] }, env);
		expect(setup2.results.find((r) => r.harness === "hermes")?.status).toBe("unchanged");

		// Doctor detects healthy config + docker wrapper hint
		const doc = await runDoctor({ backend: "sqlite", path: join(homeDir, "bus.sqlite") }, env);
		const docHermes = doc.harnesses.find((h) => h.harness === "hermes");
		expect(docHermes?.detected).toBe(true);
		expect(docHermes?.configured).toBe(true);
		expect(docHermes?.healthy).toBe(true);
		expect(docHermes?.detail).toContain("docker wrapper detected (hermes-serve)");

		// Binary-safe check: ELF/Mach-O binary containing NUL bytes + "docker exec" string returns null
		const fakeBin = join(binDir, "hermes-bin");
		writeFileSync(fakeBin, Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]), Buffer.from("docker exec hermes-serve")]));
		expect(detectDockerHermesWrapper(homeDir, () => fakeBin, "darwin")).toBeNull();

		// Uninstall cleanly resets mcp_servers to {}
		const un = runUninstall({ only: ["hermes"] }, env);
		expect(un.find((r) => r.harness === "hermes")?.status).toBe("removed");
		expect(readFileSync(join(homeDir, ".hermes", "config.yaml"), "utf8")).toContain("mcp_servers: {}");
	});
});

describe("T3 Code setup, doctor, and uninstall", () => {
	test("parses aliases, writes canonical settings.json, preserves siblings/secrets, handles idempotency, doctor, and uninstall", async () => {
		expect(parseHarnessList("t3, t3code, t3-code")).toEqual(["t3-code"]);

		const homeDir = makeTempDir("peer-bus-t3-home-");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-t3-pkg-"));
		const settingsDir = join(homeDir, ".t3", "userdata");
		const settingsPath = join(settingsDir, "settings.json");
		mkdirSync(settingsDir, { recursive: true });

		// Existing rich T3 Code settings.json with sibling MCP servers, project overrides, disabled skills,
		// and a flat shorthand peer-bus snippet containing both a custom env var and a stale store env var.
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					disabledSkills: ["grill-me"],
					providerInstances: { claude: { driver: "claude", enabled: true } },
					projectSettingsOverrides: { proj1: { mcpServers: { github: { enabled: false } } } },
					mcpServers: {
						playwright: {
							enabled: true,
							transport: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"], env: [] },
						},
						"peer-bus": {
							command: "/old/node",
							args: ["/old/mcp.js"],
							env: {
								CUSTOM_FLAG: "keep-me",
								PEER_BUS_URL: "postgres://stale-host/db",
							},
						},
					},
				},
				null,
				2,
			),
		);

		const env: SetupEnv = {
			homeDir,
			packageRoot,
			execPath: process.execPath,
			isBun: false,
			platform: "darwin",
			which: () => null,
		};

		// Auto-detects ~/.t3 and upgrades flat entry to canonical T3 Code schema, stripping stale store env on explicit backend
		const mdPath = join(homeDir, "notes", "bus.md");
		const first = runSetup({ backend: "md", path: mdPath }, env);
		const t3Res = first.results.find((r) => r.harness === "t3-code");
		expect(t3Res?.status).toBe("updated");
		expect(t3Res?.configPath).toBe(settingsPath);

		const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			disabledSkills: string[];
			providerInstances: Record<string, unknown>;
			projectSettingsOverrides: Record<string, unknown>;
			mcpServers: Record<
				string,
				{
					enabled?: boolean;
					transport?: {
						type: string;
						command: string;
						args: string[];
						env?: Array<{ name: string; value: string; sensitive?: boolean; valueRedacted?: boolean }>;
					};
				}
			>;
		};
		expect(saved.disabledSkills).toEqual(["grill-me"]);
		expect(saved.providerInstances.claude).toBeDefined();
		expect(saved.projectSettingsOverrides.proj1).toBeDefined();
		expect(saved.mcpServers.playwright?.transport?.command).toBe("npx");
		expect(saved.mcpServers["peer-bus"]).toEqual({
			enabled: true,
			transport: {
				type: "stdio",
				command: process.execPath,
				args: [join(packageRoot, "dist", "mcp.js"), "--agent", "t3-code", "--backend", "md", "--path", mdPath],
				env: [{ name: "CUSTOM_FLAG", value: "keep-me" }],
			},
		});

		// Idempotent repeat
		const second = runSetup({ backend: "md", path: mdPath }, env);
		expect(second.results.find((r) => r.harness === "t3-code")?.status).toBe("unchanged");

		// Simulate T3 Code itself saving settings.json with redacted secret metadata on a custom env var
		saved.mcpServers["peer-bus"]!.transport!.env = [
			{ name: "CUSTOM_SECRET", value: "", sensitive: true, valueRedacted: true },
		];
		writeFileSync(settingsPath, JSON.stringify(saved, null, 2));
		const third = runSetup({ only: ["t3-code"] }, env);
		expect(third.results.find((r) => r.harness === "t3-code")?.status).toBe("updated");
		const afterRedacted = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof saved;
		expect(afterRedacted.mcpServers["peer-bus"]?.transport?.env).toEqual([
			{ name: "CUSTOM_SECRET", value: "", sensitive: true, valueRedacted: true },
		]);

		// Simulate T3 Code saving `transport.env: []` on a clean entry — re-running setup stays `unchanged`
		afterRedacted.mcpServers["peer-bus"]!.transport!.env = [];
		writeFileSync(settingsPath, JSON.stringify(afterRedacted, null, 2));
		const fourth = runSetup({ only: ["t3-code"] }, env);
		expect(fourth.results.find((r) => r.harness === "t3-code")?.status).toBe("unchanged");

		// Doctor validates canonical entry
		const dbPath = join(homeDir, "bus.sqlite");
		const doc = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		const docT3 = doc.harnesses.find((h) => h.harness === "t3-code");
		expect(docT3?.detected).toBe(true);
		expect(docT3?.configured).toBe(true);
		expect(docT3?.healthy).toBe(true);

		// Doctor notices disabled state cleanly
		afterRedacted.mcpServers["peer-bus"]!.enabled = false;
		writeFileSync(settingsPath, JSON.stringify(afterRedacted, null, 2));
		const docDisabled = await runDoctor({ backend: "sqlite", path: dbPath }, env);
		const docT3Disabled = docDisabled.harnesses.find((h) => h.harness === "t3-code");
		expect(docT3Disabled?.configured).toBe(true);
		expect(docT3Disabled?.healthy).toBe(true);
		expect(docT3Disabled?.detail).toContain("disabled in T3 Code settings");

		// Doctor also accepts T3 Code's documented flat `{ command, args }` shorthand and rejects malformed transport
		expect(parseT3CodePeerBus({ command: "/usr/bin/node", args: ["/pkg/dist/mcp.js"] })).toEqual({
			command: "/usr/bin/node",
			args: ["/pkg/dist/mcp.js"],
			enabled: true,
		});
		expect(parseT3CodePeerBus({ enabled: true, transport: { type: "http", url: "https://example.com" } }).malformed).toContain(
			"expected stdio",
		);

		// Uninstall removes only peer-bus, preserving siblings & unrelated T3 Code settings
		const un = runUninstall({ only: ["t3-code"] }, env);
		expect(un.find((r) => r.harness === "t3-code")?.status).toBe("removed");
		const afterUn = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof saved;
		expect(afterUn.mcpServers["peer-bus"]).toBeUndefined();
		expect(afterUn.mcpServers.playwright).toBeDefined();
		expect(afterUn.disabledSkills).toEqual(["grill-me"]);
	});

	test("supports custom T3CODE_HOME (t3HomeDir), desktop app-data detection, and Bun runtime selection for Postgres transport.env", () => {
		const homeDir = makeTempDir("peer-bus-t3-custom-home-");
		const customT3Home = join(homeDir, "custom-t3-state");
		const packageRoot = makeFakePackage(makeTempDir("peer-bus-t3-custom-pkg-"));
		const fakeBun = join(homeDir, "fake-bun");
		writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });

		// Existing entry requests Postgres via canonical transport.env array
		const settingsPath = join(customT3Home, "userdata", "settings.json");
		mkdirSync(join(customT3Home, "userdata"), { recursive: true });
		writeFileSync(
			settingsPath,
			JSON.stringify({
				mcpServers: {
					"peer-bus": {
						enabled: true,
						transport: {
							type: "stdio",
							command: process.execPath,
							args: [join(packageRoot, "dist", "mcp.js"), "--agent", "t3-code"],
							env: [{ name: "PEER_BUS_BACKEND", value: "postgres" }],
						},
					},
				},
			}),
		);

		const res = runSetup(
			{},
			{
				homeDir,
				t3HomeDir: customT3Home,
				packageRoot,
				execPath: process.execPath,
				isBun: false,
				platform: "linux",
				which: (bin) => (bin === "bun" ? fakeBun : null),
			},
		);
		const t3 = res.results.find((r) => r.harness === "t3-code");
		expect(t3?.status).toBe("updated");
		expect(t3?.configPath).toBe(settingsPath);
		const written = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			mcpServers: { "peer-bus": { transport: { command: string } } };
		};
		expect(written.mcpServers["peer-bus"].transport.command).toBe(fakeBun);

		// Desktop app-data detection (`t3code-v2`) without ~/.t3 created yet
		const macHome = makeTempDir("peer-bus-t3-mac-");
		mkdirSync(join(macHome, "Library", "Application Support", "t3code-v2"), { recursive: true });
		const macRes = runSetup(
			{},
			{ homeDir: macHome, packageRoot, execPath: process.execPath, isBun: false, platform: "darwin", which: () => null },
		);
		expect(macRes.results.find((r) => r.harness === "t3-code")?.status).toBe("configured");
	});
});
