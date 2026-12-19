/**
 * Versioned data contracts & cryptographic authorization for `peer-bus node` / `peer-bus offload`.
 *
 * All state lives inside existing `sessions.meta`, `tasks.labels`, `tasks.meta`, and
 * bounded message attachments — zero SQL DDL migrations and zero runtime npm dependencies.
 */
import {
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	sign,
	timingSafeEqual,
	verify,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { inferTrustZone, type ProvenanceMeta, type TrustZone } from "./security.ts";
import { BusError, localHost, type SessionRow, type TaskRow } from "./store/types.ts";

export type OffloadMode = "compute" | "agent";
export type OffloadAgentHarness = "claude" | "codex" | "agy" | "omp";
export type OffloadSyncMode = "git-bundle" | "git-ref" | "tailscale-rsync" | "none";
export type NodeAuthMode = "hmac" | "ed25519" | "hmac+ed25519" | "local_unsigned";

export const VALID_OFFLOAD_MODES: readonly OffloadMode[] = ["compute", "agent"];
export const VALID_AGENT_HARNESSES: readonly OffloadAgentHarness[] = ["claude", "codex", "agy", "omp"];
export const VALID_SYNC_MODES: readonly OffloadSyncMode[] = ["git-bundle", "git-ref", "tailscale-rsync", "none"];

export const MAX_OFFLOAD_DEPTH = 1;
export const DEFAULT_OFFLOAD_TIMEOUT_S = 900;
export const MIN_OFFLOAD_TIMEOUT_S = 10;
export const MAX_OFFLOAD_TIMEOUT_S = 14_400;
export const DEFAULT_SPEC_TTL_MS = 60 * 60 * 1000;
export const MAX_INLINE_TAIL_BYTES = 8_192;
export const MAX_LOG_ATTACHMENT_BYTES = 65_536;

export interface NodeTelemetryV1 {
	schema: "node/v1";
	slots_max: number;
	slots_busy: number;
	active_task_ids: number[];
	cpu_count: number;
	load_1m: number;
	load_ratio: number;
	mem_free_mb: number;
	mem_total_mb: number;
	platform: NodeJS.Platform;
	arch: string;
	distro?: string | null;
	gpu?: string | null;
	allow_modes: OffloadMode[];
	allow_agents: OffloadAgentHarness[];
	allow_repos: string[];
	max_load_ratio: number;
	min_free_mem_mb: number;
	draining: boolean;
	auth_mode: NodeAuthMode;
}

export interface OffloadWorkspaceSpec {
	sync_mode: OffloadSyncMode;
	repo?: string;
	clone_url?: string;
	base_ref?: string;
	head_sha?: string;
	carrier_message_id?: number;
	bundle_sha256?: string;
	tracked_patch_sha256?: string;
	untracked_sha256?: string;
	tailscale_source?: string;
}

export interface OffloadAuthEnvelope {
	scheme: "hmac-sha256" | "ed25519";
	key_id?: string;
	sig: string;
}

export interface OffloadSpecV1 {
	schema: "offload/v1";
	mode: OffloadMode;
	argv?: string[];
	harness?: OffloadAgentHarness;
	prompt?: string;
	model?: string;
	push_branch?: string;
	return_diff?: boolean;
	workspace: OffloadWorkspaceSpec;
	require_caps?: string[];
	require_os?: string;
	require_arch?: string;
	require_host?: string;
	min_free_mem_mb?: number;
	timeout_seconds: number;
	offload_depth: number;
	reply_to_session?: string;
	nonce: string;
	created_at: string;
	expires_at: string;
	auth?: OffloadAuthEnvelope;
}

export interface OffloadResultV1 {
	schema: "offload-result/v1";
	host: string;
	node_id: string;
	slot: number;
	exit_code: number | null;
	signal?: string | null;
	timed_out?: boolean;
	cancelled?: boolean;
	duration_ms: number;
	stdout_tail: string;
	stderr_tail: string;
	secrets_redacted_count: number;
	result_branch?: string;
	result_commit?: string;
	artifact_message_id?: number;
}

export interface NodeIdentityKey {
	privateKeyPem: string;
	publicKeyPem: string;
	pubkeyB64: string;
	keyId: string;
	keyPath: string;
}

export function clampOffloadTimeoutSeconds(raw?: number | null): number {
	if (raw === undefined || raw === null || !Number.isFinite(raw)) return DEFAULT_OFFLOAD_TIMEOUT_S;
	return Math.min(MAX_OFFLOAD_TIMEOUT_S, Math.max(MIN_OFFLOAD_TIMEOUT_S, Math.floor(raw)));
}

export function generateNonce(): string {
	return randomBytes(16).toString("hex");
}

/**
 * Deterministic canonical JSON with recursively sorted keys and `undefined` omitted.
 */
export function canonicalizeJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((v) => (v === undefined ? "null" : canonicalizeJson(v))).join(",")}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
	return `{${entries.join(",")}}`;
}

export function canonicalizeOffloadSpec(spec: OffloadSpecV1): string {
	const { auth: _auth, ...unsigned } = spec;
	return canonicalizeJson(unsigned);
}

export function computeSpecSha256(spec: OffloadSpecV1): string {
	return createHash("sha256").update(canonicalizeOffloadSpec(spec), "utf8").digest("hex");
}

export function signOffloadSpecHmac(spec: OffloadSpecV1, secret: string): OffloadSpecV1 {
	const clean = secret.trim();
	if (!clean) throw new BusError("validation_error", "node HMAC secret cannot be empty");
	const payload = canonicalizeOffloadSpec(spec);
	const sig = createHmac("sha256", clean).update(payload, "utf8").digest("hex");
	return { ...spec, auth: { scheme: "hmac-sha256", sig } };
}

export function verifyOffloadSpecHmac(spec: OffloadSpecV1, secret: string): boolean {
	const clean = secret.trim();
	if (!clean || spec.auth?.scheme !== "hmac-sha256" || typeof spec.auth.sig !== "string") return false;
	const expected = createHmac("sha256", clean).update(canonicalizeOffloadSpec(spec), "utf8").digest("hex");
	const actualBuf = Buffer.from(spec.auth.sig.trim(), "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	if (actualBuf.length !== expectedBuf.length) return false;
	return timingSafeEqual(actualBuf, expectedBuf);
}

export function nodeIdentityKeyPath(homeDir = homedir()): string {
	return join(homeDir, ".config", "peer-bus", "node-identity.pem");
}

export function trustedKeysPath(homeDir = homedir()): string {
	return join(homeDir, ".config", "peer-bus", "trusted-keys.json");
}

export function computeKeyIdFromPubkeyB64(pubkeyB64: string): string {
	const der = Buffer.from(pubkeyB64, "base64");
	return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function loadOrCreateNodeIdentityKey(homeDir = homedir()): NodeIdentityKey {
	const keyPath = nodeIdentityKeyPath(homeDir);
	let privateKeyPem: string;
	if (existsSync(keyPath)) {
		privateKeyPem = readFileSync(keyPath, "utf8");
	} else {
		mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
		const pair = generateKeyPairSync("ed25519");
		privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		writeFileSync(keyPath, privateKeyPem, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(keyPath, 0o600);
		} catch {
			// best effort
		}
	}
	const privKey = createPrivateKey(privateKeyPem);
	const pubKey = createPublicKey(privKey);
	const publicKeyPem = pubKey.export({ type: "spki", format: "pem" }).toString();
	const pubkeyDer = pubKey.export({ type: "spki", format: "der" }) as Buffer;
	const pubkeyB64 = pubkeyDer.toString("base64");
	const keyId = computeKeyIdFromPubkeyB64(pubkeyB64);
	return { privateKeyPem, publicKeyPem, pubkeyB64, keyId, keyPath };
}

export function signOffloadSpecEd25519(spec: OffloadSpecV1, identity: NodeIdentityKey): OffloadSpecV1 {
	const privKey = createPrivateKey(identity.privateKeyPem);
	const sig = sign(null, Buffer.from(canonicalizeOffloadSpec(spec), "utf8"), privKey).toString("base64");
	return {
		...spec,
		auth: {
			scheme: "ed25519",
			key_id: identity.keyId,
			sig,
		},
	};
}

export function verifyOffloadSpecEd25519(spec: OffloadSpecV1, pubkeyB64: string): boolean {
	if (spec.auth?.scheme !== "ed25519" || typeof spec.auth.sig !== "string" || !pubkeyB64.trim()) return false;
	try {
		const pubKey = createPublicKey({
			key: Buffer.from(pubkeyB64.trim(), "base64"),
			format: "der",
			type: "spki",
		});
		return verify(
			null,
			Buffer.from(canonicalizeOffloadSpec(spec), "utf8"),
			pubKey,
			Buffer.from(spec.auth.sig.trim(), "base64"),
		);
	} catch {
		return false;
	}
}

export function loadTrustedKeys(homeDir = homedir()): Record<string, string> {
	const file = trustedKeysPath(homeDir);
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		const map =
			raw.keys && typeof raw.keys === "object" && !Array.isArray(raw.keys)
				? (raw.keys as Record<string, unknown>)
				: raw;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(map)) {
			if (typeof v === "string" && v.trim()) out[k.trim()] = v.trim();
		}
		return out;
	} catch {
		return {};
	}
}

export function resolveNodeSecret(
	env: NodeJS.ProcessEnv = process.env,
	explicitEnvFile?: string,
	homeDir = homedir(),
): string | null {
	const fromEnv = env.PEER_BUS_NODE_SECRET?.trim();
	if (fromEnv) return fromEnv;
	const candidates = [
		explicitEnvFile?.trim(),
		env.PEER_BUS_ENV?.trim(),
		env.OMP_BUS_ENV?.trim(),
		join(homeDir, ".config", "peer-bus", "postgres.env"),
	].filter((p): p is string => Boolean(p));
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		try {
			const content = readFileSync(file, "utf8");
			const match = /^\s*(?:export\s+)?PEER_BUS_NODE_SECRET\s*=\s*(.+)$/m.exec(content);
			const secret = match?.[1]?.trim().replace(/^["']|["']$/g, "").trim();
			if (secret) return secret;
		} catch {
			// continue
		}
	}
	return null;
}

export class NonceReplayCache {
	private readonly maxEntries: number;
	private readonly seen = new Set<string>();

	constructor(maxEntries = 2048) {
		this.maxEntries = Math.max(16, maxEntries);
	}

	has(nonce: string): boolean {
		return this.seen.has(nonce);
	}

	record(nonce: string): void {
		if (!nonce) return;
		if (this.seen.has(nonce)) this.seen.delete(nonce);
		this.seen.add(nonce);
		while (this.seen.size > this.maxEntries) {
			const oldest = this.seen.values().next().value;
			if (oldest === undefined) break;
			this.seen.delete(oldest);
		}
	}
}

export function validateOffloadSpec(raw: unknown): OffloadSpecV1 {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "offload/v1 spec must be an object");
	}
	const s = raw as Record<string, unknown>;
	if (s.schema !== "offload/v1") {
		throw new BusError("validation_error", "offload spec schema must be 'offload/v1'");
	}
	if (s.mode !== "compute" && s.mode !== "agent") {
		throw new BusError("validation_error", `offload/v1 invalid mode '${String(s.mode)}'`);
	}
	if (!s.workspace || typeof s.workspace !== "object" || Array.isArray(s.workspace)) {
		throw new BusError("validation_error", "offload/v1 requires workspace object");
	}
	const ws = s.workspace as Record<string, unknown>;
	if (typeof ws.sync_mode !== "string" || !VALID_SYNC_MODES.includes(ws.sync_mode as OffloadSyncMode)) {
		throw new BusError("validation_error", `offload/v1 invalid workspace.sync_mode '${String(ws.sync_mode)}'`);
	}
	if (typeof s.nonce !== "string" || s.nonce.trim().length < 8) {
		throw new BusError("validation_error", "offload/v1 requires nonce (>= 8 chars)");
	}
	if (typeof s.created_at !== "string" || !Number.isFinite(Date.parse(s.created_at))) {
		throw new BusError("validation_error", "offload/v1 requires valid created_at ISO timestamp");
	}
	if (typeof s.expires_at !== "string" || !Number.isFinite(Date.parse(s.expires_at))) {
		throw new BusError("validation_error", "offload/v1 requires valid expires_at ISO timestamp");
	}
	if (typeof s.offload_depth !== "number" || !Number.isInteger(s.offload_depth) || s.offload_depth < 0) {
		throw new BusError("validation_error", "offload/v1 requires non-negative integer offload_depth");
	}
	if (s.mode === "compute") {
		if (!Array.isArray(s.argv) || s.argv.length === 0 || !s.argv.every((a) => typeof a === "string")) {
			throw new BusError("validation_error", "offload/v1 compute mode requires non-empty string[] argv");
		}
	} else {
		if (typeof s.harness !== "string" || !VALID_AGENT_HARNESSES.includes(s.harness as OffloadAgentHarness)) {
			throw new BusError("validation_error", `offload/v1 agent mode invalid harness '${String(s.harness)}'`);
		}
		if (typeof s.prompt !== "string" || !s.prompt.trim()) {
			throw new BusError("validation_error", "offload/v1 agent mode requires non-empty prompt");
		}
	}
	return {
		...(s as unknown as OffloadSpecV1),
		timeout_seconds: clampOffloadTimeoutSeconds(typeof s.timeout_seconds === "number" ? s.timeout_seconds : undefined),
	};
}

export function extractOffloadSpec(task: Pick<TaskRow, "meta">): OffloadSpecV1 | null {
	const raw = task.meta?.offload;
	if (!raw || typeof raw !== "object" || (raw as Record<string, unknown>).schema !== "offload/v1") return null;
	try {
		return validateOffloadSpec(raw);
	} catch {
		return null;
	}
}

export function extractOffloadResult(task: Pick<TaskRow, "meta">): OffloadResultV1 | null {
	const raw = task.meta?.offload_result;
	if (!raw || typeof raw !== "object" || (raw as Record<string, unknown>).schema !== "offload-result/v1") return null;
	return raw as OffloadResultV1;
}

export function extractNodeTelemetry(session: Pick<SessionRow, "meta">): NodeTelemetryV1 | null {
	const raw = session.meta?.node;
	if (!raw || typeof raw !== "object" || (raw as Record<string, unknown>).schema !== "node/v1") return null;
	return raw as NodeTelemetryV1;
}

export interface VerifyOffloadAuthOptions {
	nodeSecret?: string | null;
	trustedKeys?: Record<string, string>;
	allowLocalUnsigned?: boolean;
	localHostName?: string;
	replayCache?: NonceReplayCache;
	nowMs?: number;
}

export type OffloadAuthResult =
	| { ok: true; scheme: "hmac-sha256" | "ed25519" | "local_unsigned"; trust: TrustZone }
	| { ok: false; reason: string };

/**
 * Verify cryptographic authorization, `NO-REMOTE-EXEC-1` trust zone, expiry,
 * recursion depth, and replay nonce before a node claims or runs an offload task.
 */
export function verifyOffloadAuthorization(
	task: Pick<TaskRow, "id" | "created_by_id" | "created_by_name" | "meta">,
	spec: OffloadSpecV1,
	options: VerifyOffloadAuthOptions = {},
): OffloadAuthResult {
	const nowMs = options.nowMs ?? Date.now();
	const hostName = options.localHostName ?? localHost();

	const prov = task.meta?.provenance as Partial<ProvenanceMeta> | undefined;
	const originHost =
		typeof prov?.origin_host === "string" && prov.origin_host.trim()
			? prov.origin_host.trim()
			: (() => {
					const m = /@([^#]+)(?:#|$)/.exec(task.created_by_name);
					return m?.[1]?.trim() || null;
				})();
	const trust: TrustZone =
		prov?.trust ??
		inferTrustZone({
			id: task.created_by_id,
			host: originHost,
			agent: prov?.origin_kind ?? null,
		}, hostName);

	// NO-REMOTE-EXEC-1: external bridges and untrusted actors can NEVER trigger remote execution
	if (trust === "external_bridge" || trust === "untrusted") {
		return {
			ok: false,
			reason: `rejected by NO-REMOTE-EXEC-1: trust zone '${trust}' cannot execute offload tasks`,
		};
	}

	if (spec.offload_depth >= MAX_OFFLOAD_DEPTH) {
		return {
			ok: false,
			reason: `offload_depth ${spec.offload_depth} exceeds MAX_OFFLOAD_DEPTH (${MAX_OFFLOAD_DEPTH})`,
		};
	}

	const expiresMs = Date.parse(spec.expires_at);
	if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
		return { ok: false, reason: `offload spec expired at ${spec.expires_at}` };
	}

	if (options.replayCache?.has(spec.nonce)) {
		return { ok: false, reason: `replayed offload nonce '${spec.nonce}'` };
	}

	if (spec.auth?.scheme === "hmac-sha256") {
		if (!options.nodeSecret) {
			return { ok: false, reason: "node has no PEER_BUS_NODE_SECRET configured to verify HMAC signature" };
		}
		if (!verifyOffloadSpecHmac(spec, options.nodeSecret)) {
			return { ok: false, reason: "invalid HMAC-SHA256 signature on offload spec" };
		}
		return { ok: true, scheme: "hmac-sha256", trust };
	}

	if (spec.auth?.scheme === "ed25519") {
		const keyId = spec.auth.key_id?.trim() ?? "";
		const pubkey = keyId ? options.trustedKeys?.[keyId] : undefined;
		if (!pubkey) {
			return { ok: false, reason: `untrusted Ed25519 key_id '${keyId || "(missing)"}'` };
		}
		if (!verifyOffloadSpecEd25519(spec, pubkey)) {
			return { ok: false, reason: `invalid Ed25519 signature for key_id '${keyId}'` };
		}
		return { ok: true, scheme: "ed25519", trust };
	}

	if (
		options.allowLocalUnsigned &&
		originHost === hostName &&
		(trust === "human_supervisor" || trust === "local_verified_peer")
	) {
		return { ok: true, scheme: "local_unsigned", trust };
	}

	return { ok: false, reason: "missing cryptographic signature on offload spec (configure PEER_BUS_NODE_SECRET or Ed25519 trusted keys)" };
}

export function isNodeEligibleToClaim(telemetry: NodeTelemetryV1): boolean {
	return (
		!telemetry.draining &&
		telemetry.slots_busy < telemetry.slots_max &&
		telemetry.load_ratio <= telemetry.max_load_ratio &&
		telemetry.mem_free_mb >= telemetry.min_free_mem_mb
	);
}

export function matchesPlacementConstraints(
	spec: OffloadSpecV1,
	telemetry: NodeTelemetryV1,
	capabilities: readonly string[],
	hostName: string,
): { ok: true } | { ok: false; reason: string } {
	if (spec.require_host && spec.require_host.trim().toLowerCase() !== hostName.toLowerCase()) {
		return { ok: false, reason: `host '${hostName}' != require_host '${spec.require_host}'` };
	}
	if (spec.require_os && spec.require_os.trim().toLowerCase() !== telemetry.platform.toLowerCase()) {
		return { ok: false, reason: `os '${telemetry.platform}' != require_os '${spec.require_os}'` };
	}
	if (spec.require_arch && spec.require_arch.trim().toLowerCase() !== telemetry.arch.toLowerCase()) {
		return { ok: false, reason: `arch '${telemetry.arch}' != require_arch '${spec.require_arch}'` };
	}
	if (typeof spec.min_free_mem_mb === "number" && telemetry.mem_free_mb < spec.min_free_mem_mb) {
		return { ok: false, reason: `free RAM ${telemetry.mem_free_mb}MB < min_free_mem_mb ${spec.min_free_mem_mb}MB` };
	}
	if (spec.require_caps && spec.require_caps.length > 0) {
		const capSet = new Set(capabilities.map((c) => c.trim().toLowerCase()));
		for (const req of spec.require_caps) {
			const norm = req.trim().toLowerCase();
			if (norm && !capSet.has(norm)) {
				return { ok: false, reason: `missing capability '${norm}'` };
			}
		}
	}
	return { ok: true };
}
