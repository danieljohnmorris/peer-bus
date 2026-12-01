/**
 * Store factory & default singleton for peer-bus.
 *
 * Backend selection (in priority order):
 *   1. Explicit `OMP_PEER_BUS_BACKEND=sqlite|md|postgres`
 *   2. Explicit `OMP_PEER_BUS_PATH` (`.md` -> md, `.sqlite`/`.db` -> sqlite, `postgres://` -> postgres)
 *   3. `OMP_PEER_BUS_MD_DIR` -> md
 *   4. `OMP_PEER_BUS_SQLITE` -> sqlite
 *   5. `OMP_PEER_BUS_URL` or `NEON_URL` -> postgres
 *   6. `OMP_BUS_ENV` or `~/.config/omp-peer-bus/postgres.env` (with `OMP_PEER_BUS_URL=` or `NEON_URL=`) -> postgres
 *   7. Default: `sqlite` at `~/.omp/agent/bus/peer-bus.sqlite`
 */
import { join } from "node:path";
import { STATE_DIR } from "../protocol";
import { MarkdownBusStore } from "./md";
import { PostgresBusStore, hasEnvFileUrl } from "./postgres";
import { SqliteBusStore } from "./sqlite";
import type { BackendKind, BusStore } from "./types";

export * from "./types";
export { MarkdownBusStore } from "./md";
export { PostgresBusStore, hasEnvFileUrl, resolvePostgresUrl } from "./postgres";
export { SqliteBusStore } from "./sqlite";

export interface StoreConfig {
	backend?: BackendKind | string;
	path?: string;
	url?: string;
}

function normalizeBackend(value?: string): BackendKind | undefined {
	const v = value?.trim().toLowerCase();
	if (!v) return undefined;
	if (v === "sqlite" || v === "sqlite3" || v === "db") return "sqlite";
	if (v === "md" || v === "markdown") return "md";
	if (v === "postgres" || v === "postgresql" || v === "pg" || v === "neon") return "postgres";
	throw new Error(`peer-bus: unknown backend '${value}' (use sqlite, md, or postgres)`);
}

export function createStore(config: StoreConfig = {}): BusStore {
	const explicitBackend = normalizeBackend(config.backend ?? process.env.OMP_PEER_BUS_BACKEND);
	const rawPath = config.path?.trim() || process.env.OMP_PEER_BUS_PATH?.trim();
	const rawUrl = config.url?.trim() || process.env.OMP_PEER_BUS_URL?.trim();

	let backend: BackendKind;
	if (explicitBackend) {
		backend = explicitBackend;
	} else if (rawUrl || (rawPath && /^postgres(ql)?:\/\//i.test(rawPath))) {
		backend = "postgres";
	} else if (process.env.OMP_PEER_BUS_MD_DIR?.trim() || rawPath?.toLowerCase().endsWith(".md")) {
		backend = "md";
	} else if (process.env.OMP_PEER_BUS_SQLITE?.trim() || /\.(sqlite|sqlite3|db)$/i.test(rawPath ?? "")) {
		backend = "sqlite";
	} else if (process.env.NEON_URL?.trim()) {
		backend = "postgres";
	} else if (hasEnvFileUrl()) {
		backend = "postgres";
	} else {
		backend = "sqlite";
	}

	if (backend === "sqlite") {
		const filePath =
			rawPath || process.env.OMP_PEER_BUS_SQLITE?.trim() || join(STATE_DIR, "peer-bus.sqlite");
		return new SqliteBusStore(filePath);
	}
	if (backend === "md") {
		const target =
			rawPath || process.env.OMP_PEER_BUS_MD_DIR?.trim() || join(STATE_DIR, "md");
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
