import { afterEach, describe, expect, test } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatDoctorReport,
	formatSetupReport,
	parseHarnessList,
	removeCodexToml,
	runDoctor,
	runSetup,
	runUninstall,
	upsertCodexToml,
	type SetupEnv,
} from "../src/setup.ts";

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
	if (withDist) {
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist", "mcp.js"), "#!/usr/bin/env node\n");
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
		expect(parseHarnessList("claude, antigravity, codex, claude-code")).toEqual(["claude-code", "agy", "codex"]);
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
		]);

		const agyJson = JSON.parse(readFileSync(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		expect(agyJson.mcpServers.keepme).toBeDefined();
		expect(agyJson.mcpServers["peer-bus"]?.args).toEqual([join(packageRoot, "dist", "mcp.js"), "--agent", "agy"]);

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
		expect(claudeJson.mcpServers["peer-bus"]?.args).toEqual(["-y", "peer-bus", "mcp", "--agent", "claude-code"]);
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
		expect(neonCfg.mcpServers["peer-bus"]?.args).toEqual([join(packageRoot, "dist", "mcp.js"), "--agent", "agy"]);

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
			"--backend",
			"sqlite",
		]);
	});
});
