/**
 * Store factory & default singleton for peer-bus.
 *
 * Backend selection (in priority order):
 *   1. Explicit `PEER_BUS_BACKEND=sqlite|md|postgres`
 *   2. Explicit `PEER_BUS_PATH` (`.md` -> md, `.sqlite`/`.db` -> sqlite, `postgres://` -> postgres)
 *   3. `PEER_BUS_MD_DIR` -> md
 *   4. `PEER_BUS_SQLITE` -> sqlite
 *   5. `PEER_BUS_URL` or `NEON_URL` -> postgres
 *   6. `PEER_BUS_ENV` or `~/.config/peer-bus/postgres.env` (with `PEER_BUS_URL=` or `NEON_URL=`) -> postgres
 *   7. Default: `sqlite` at `~/.peer-bus/peer-bus.sqlite`
 */
import { join } from "node:path";
import { STATE_DIR } from "../protocol.ts";
import { MarkdownBusStore } from "./md.ts";
import { PostgresBusStore, hasEnvFileUrl } from "./postgres.ts";
import { SqliteBusStore } from "./sqlite.ts";
import type { BackendKind, BusStore } from "./types.ts";

export * from "./types.ts";
export { MarkdownBusStore } from "./md.ts";
export { PostgresBusStore, hasEnvFileUrl, resolvePostgresUrl } from "./postgres.ts";
export { SqliteBusStore } from "./sqlite.ts";

export interface StoreConfig {
	backend?: BackendKind | string;
	path?: string;
	url?: string;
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

export function resolveBackendKind(config: StoreConfig = {}, homeDir?: string): BackendKind {
	const explicitBackend = normalizeBackend(config.backend ?? env("PEER_BUS_BACKEND", "OMP_PEER_BUS_BACKEND"));
	const rawPath = config.path?.trim() || env("PEER_BUS_PATH", "OMP_PEER_BUS_PATH");
	const rawUrl = config.url?.trim() || env("PEER_BUS_URL", "OMP_PEER_BUS_URL");
	const mdDir = env("PEER_BUS_MD_DIR", "OMP_PEER_BUS_MD_DIR");
	const sqlitePath = env("PEER_BUS_SQLITE", "OMP_PEER_BUS_SQLITE");

	if (explicitBackend) return explicitBackend;
	if (rawUrl || (rawPath && /^postgres(ql)?:\/\//i.test(rawPath))) return "postgres";
	if (mdDir || rawPath?.toLowerCase().endsWith(".md")) return "md";
	if (sqlitePath || /\.(sqlite|sqlite3|db)$/i.test(rawPath ?? "")) return "sqlite";
	if (process.env.NEON_URL?.trim() || hasEnvFileUrl(homeDir)) return "postgres";
	return "sqlite";
}

export function createStore(config: StoreConfig = {}): BusStore {
	const rawPath = config.path?.trim() || env("PEER_BUS_PATH", "OMP_PEER_BUS_PATH");
	const rawUrl = config.url?.trim() || env("PEER_BUS_URL", "OMP_PEER_BUS_URL");
	const mdDir = env("PEER_BUS_MD_DIR", "OMP_PEER_BUS_MD_DIR");
	const sqlitePath = env("PEER_BUS_SQLITE", "OMP_PEER_BUS_SQLITE");
	const backend = resolveBackendKind(config);

	if (backend === "sqlite") {
		const filePath = rawPath || sqlitePath || join(STATE_DIR, "peer-bus.sqlite");
		return new SqliteBusStore(filePath);
	}
	if (backend === "md") {
		const target = rawPath || mdDir || join(STATE_DIR, "md");
		return new MarkdownBusStore(target);
	}
	return new PostgresBusStore(rawUrl || (rawPath && /^postgres(ql)?:\/\//i.test(rawPath) ? rawPath : undefined));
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
