/**
 * Store factory & default singleton for peer-bus.
 *
 * Backend selection (in priority order):
 *   1. Explicit CLI/config or env: `PEER_BUS_BACKEND`, `PEER_BUS_PATH`, `PEER_BUS_URL`,
 *      `PEER_BUS_MD_DIR`, `PEER_BUS_SQLITE`, `NEON_URL`, or explicit `PEER_BUS_ENV`
 *   2. Persisted setup config: `~/.config/peer-bus/config.json` (written by `peer-bus setup --backend|--path`)
 *   3. Default Postgres env file: `~/.config/peer-bus/postgres.env` (with `PEER_BUS_URL=` or `NEON_URL=`)
 *   4. Default: `sqlite` at `~/.peer-bus/peer-bus.sqlite`
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATE_DIR } from "../protocol.ts";
import { MarkdownBusStore } from "./md.ts";
import { PostgresBusStore, hasEnvFileUrl } from "./postgres.ts";
import { SqliteBusStore } from "./sqlite.ts";
import type { ApprovalPolicy, BackendKind, BusStore, ClaudeSteerMode } from "./types.ts";

export * from "./types.ts";
export { MarkdownBusStore } from "./md.ts";
export { PostgresBusStore, hasEnvFileUrl, resolvePostgresUrl, type DbClient } from "./postgres.ts";
export { SqliteBusStore } from "./sqlite.ts";

export interface StoreConfig {
	backend?: BackendKind | string;
	path?: string;
	url?: string;
	envFile?: string;
}

export interface ResolvedStoreConfig {
	backend: BackendKind;
	path?: string;
	url?: string;
	envFile?: string;
}

const env = (primary: string, fallback?: string): string | undefined =>
	process.env[primary]?.trim() || (fallback ? process.env[fallback]?.trim() : undefined);

function normalizeBackend(value?: string): BackendKind | undefined {
	const v = value?.trim().toLowerCase();
	if (!v) return undefined;
	if (v === "sqlite" || v === "sqlite3" || v === "db") return "sqlite";
	if (v === "md" || v === "markdown") return "md";
	if (v === "postgres" || v === "postgresql" || v === "pg" || v === "neon") return "postgres";
	throw new Error(`peer-bus: unknown backend '${value}' (use sqlite, md, or postgres)`);
}

export function storeConfigFilePath(homeDir?: string): string {
	const explicit = process.env.PEER_BUS_CONFIG?.trim();
	if (explicit) return explicit;
	return join(homeDir ?? homedir(), ".config", "peer-bus", "config.json");
}

function normalizeApprovalPolicy(value?: string): ApprovalPolicy | undefined {
	const v = value?.trim().toLowerCase();
	if (!v) return undefined;
	if (v === "any_peer" || v === "any-peer" || v === "allow") return "any_peer";
	if (v === "human_only" || v === "human-only" || v === "cli_only" || v === "cli-only") return "human_only";
	if (v === "no_collusion" || v === "no-collusion" || v === "anti_collusion") return "no_collusion";
	return undefined;
}

function normalizeClaudeSteerMode(value?: string): ClaudeSteerMode | undefined {
	const v = value?.trim().toLowerCase();
	if (!v) return undefined;
	if (v === "context" || v === "allow" || v === "non-blocking" || v === "nudge") return "context";
	if (v === "deny" || v === "block" || v === "strict") return "deny";
	return undefined;
}

export function readPersistedStoreConfig(
	homeDir?: string,
): { backend?: BackendKind; path?: string; approvalPolicy?: ApprovalPolicy; claudeSteerMode?: ClaudeSteerMode } | null {
	const file = storeConfigFilePath(homeDir);
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		const backend = typeof obj.backend === "string" ? normalizeBackend(obj.backend) : undefined;
		const path = typeof obj.path === "string" && obj.path.trim() ? obj.path.trim() : undefined;
		const approvalPolicy =
			typeof obj.approvalPolicy === "string" ? normalizeApprovalPolicy(obj.approvalPolicy) : undefined;
		const claudeSteerMode =
			typeof obj.claudeSteerMode === "string" ? normalizeClaudeSteerMode(obj.claudeSteerMode) : undefined;
		if (!backend && !path && !approvalPolicy && !claudeSteerMode) return null;
		return { backend, path, approvalPolicy, claudeSteerMode };
	} catch {
		return null;
	}
}

export function resolveApprovalPolicy(homeDir?: string): ApprovalPolicy {
	const fromEnv = normalizeApprovalPolicy(env("PEER_BUS_APPROVAL_POLICY", "OMP_PEER_BUS_APPROVAL_POLICY"));
	if (fromEnv) return fromEnv;
	return readPersistedStoreConfig(homeDir)?.approvalPolicy ?? "any_peer";
}

export function resolveClaudeSteerMode(homeDir?: string): ClaudeSteerMode {
	const fromEnv = normalizeClaudeSteerMode(env("PEER_BUS_CLAUDE_STEER_MODE", "OMP_PEER_BUS_CLAUDE_STEER_MODE"));
	if (fromEnv) return fromEnv;
	return readPersistedStoreConfig(homeDir)?.claudeSteerMode ?? "context";
}

export function resolveStoreConfig(config: StoreConfig = {}, homeDir?: string): ResolvedStoreConfig {
	const explicitBackend = normalizeBackend(config.backend ?? env("PEER_BUS_BACKEND", "OMP_PEER_BUS_BACKEND"));
	const rawPath = config.path?.trim() || env("PEER_BUS_PATH", "OMP_PEER_BUS_PATH");
	const rawUrl = config.url?.trim() || env("PEER_BUS_URL", "OMP_PEER_BUS_URL");
	const explicitEnvFile = config.envFile?.trim() || undefined;
	const mdDir = env("PEER_BUS_MD_DIR", "OMP_PEER_BUS_MD_DIR");
	const sqlitePath = env("PEER_BUS_SQLITE", "OMP_PEER_BUS_SQLITE");
	const neonUrl = process.env.NEON_URL?.trim();
	const envVarFile = Boolean(env("PEER_BUS_ENV", "OMP_BUS_ENV"));

	if (explicitBackend) {
		return {
			backend: explicitBackend,
			path: rawPath || (explicitBackend === "md" ? mdDir : explicitBackend === "sqlite" ? sqlitePath : undefined),
			url: rawUrl || (rawPath && /^postgres(ql)?:\/\//i.test(rawPath) ? rawPath : undefined),
			envFile: explicitEnvFile,
		};
	}
	if (rawUrl || (rawPath && /^postgres(ql)?:\/\//i.test(rawPath))) {
		return { backend: "postgres", url: rawUrl || rawPath, envFile: explicitEnvFile };
	}
	if (explicitEnvFile) {
		return { backend: "postgres", envFile: explicitEnvFile };
	}
	if (mdDir || rawPath?.toLowerCase().endsWith(".md")) {
		return { backend: "md", path: rawPath || mdDir };
	}
	if (sqlitePath || /\.(sqlite|sqlite3|db)$/i.test(rawPath ?? "")) {
		return { backend: "sqlite", path: rawPath || sqlitePath };
	}
	if (rawPath) {
		return { backend: "sqlite", path: rawPath };
	}
	if (neonUrl) {
		return { backend: "postgres", url: neonUrl };
	}
	if (envVarFile && hasEnvFileUrl(homeDir)) {
		return { backend: "postgres" };
	}

	const persisted = readPersistedStoreConfig(homeDir);
	if (persisted) {
		if (persisted.backend) {
			return { backend: persisted.backend, path: persisted.path };
		}
		if (persisted.path?.toLowerCase().endsWith(".md")) {
			return { backend: "md", path: persisted.path };
		}
		if (persisted.path) {
			return { backend: "sqlite", path: persisted.path };
		}
	}

	if (hasEnvFileUrl(homeDir)) {
		return { backend: "postgres" };
	}
	return { backend: "sqlite" };
}

export function resolveBackendKind(config: StoreConfig = {}, homeDir?: string): BackendKind {
	return resolveStoreConfig(config, homeDir).backend;
}

export function createStore(config: StoreConfig = {}): BusStore {
	const resolved = resolveStoreConfig(config);

	if (resolved.backend === "sqlite") {
		const filePath = resolved.path || join(STATE_DIR, "peer-bus.sqlite");
		return new SqliteBusStore(filePath);
	}
	if (resolved.backend === "md") {
		const target = resolved.path || join(STATE_DIR, "md");
		return new MarkdownBusStore(target);
	}
	return new PostgresBusStore(resolved.url, resolved.envFile);
}

let singleton: BusStore | undefined;

export function getStore(): BusStore {
	if (!singleton) singleton = createStore();
	return singleton;
}

export async function closeDb(): Promise<void> {
	const current = singleton;
	singleton = undefined;
	if (current) await current.close();
}
