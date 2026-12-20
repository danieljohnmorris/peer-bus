/**
 * Zero-dependency Web Inspector & authenticated Supervisor Console (`peer-bus ui`)
 * built on `node:http` + SSE.
 *
 * Security invariants:
 *   - Defaults strictly to `127.0.0.1` read-only (`GET` / `HEAD` only; `405` otherwise)
 *   - Refuses non-loopback `--host` without `--allow-remote`
 *   - Refuses `--supervisor` on non-loopback `--host` unless `--token` or `--trust-tailscale` is set
 *   - DNS-rebinding defense: rejects non-loopback `Host` headers with `403`
 *     (allows `*.ts.net` when `--trust-tailscale` is enabled, or any host with `--allow-remote`)
 *   - `--trust-tailscale` only trusts `Tailscale-User-Login` when socket peer is loopback (e.g. `tailscale serve`)
 *   - `--token` accepts `Authorization: Bearer` or `HttpOnly; SameSite=Strict` HMAC cookie via `POST /api/auth`
 *   - CSRF defense on all `POST` endpoints (`Sec-Fetch-Site`, `Origin` vs `Host`, `application/json`, `<= 64 KB` body)
 *   - Strict CSP (`script-src 'self'`, `style-src 'self'`, zero inline scripts/styles, zero external URLs)
 *   - DOM rendering exclusively via `createElement` / `createElementNS` + `textContent` (zero XSS)
 *   - Zero store queries while zero SSE browser clients are connected (protects Neon idle suspend)
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { INLINE_IMAGE_MIMES, sanitizeAttachmentName } from "./attachments.ts";
import { sendNodeControl } from "./node.ts";
import { extractNodeTelemetry, extractOffloadSpec } from "./node-spec.ts";
import { buildReservationsBySession, extractTaskReservation } from "./reservations.ts";
import { assertNoInlineSecrets } from "./security.ts";
import {
	BusError,
	isLeaseActive,
	localHost,
	notifyTaskApprovalDecision,
	parseLabelPairs,
	taskEffectiveState,
	type BusStore,
	type Kind,
	type MessageFilter,
	type TaskFilterStatus,
} from "./store/index.ts";
import { inspectSwarmHealth, PIN_LABEL_KEY } from "./swarm.ts";
import { readLocalSessionTranscript, readLocalTranscriptPreviews, type TranscriptOrder } from "./transcript.ts";
import { APP_CSS, APP_JS, ICON_SVG, INDEX_HTML, MANIFEST_JSON } from "./ui-assets.ts";

export interface UiServerOptions {
	host?: string;
	port?: number;
	allowRemote?: boolean;
	supervisor?: boolean;
	transcripts?: boolean;
	allowUnauthenticatedLocal?: boolean;
	trustTailscale?: boolean;
	allowUsers?: string[];
	token?: string;
	pollIntervalMs?: number;
	transcriptHomeDir?: string;
	t3CodeHome?: string;
}

export interface UiServerHandle {
	server: Server;
	host: string;
	port: number;
	url: string;
	readonly generatedToken?: string;
	close(): Promise<void>;
}

export interface UiRequestHandler {
	handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
	activeClientCount(): number;
	readonly generatedToken?: string;
	close(): void;
}

interface UiActor {
	id: string;
	name: string;
	via: "local" | "tailscale" | "token";
}

type CallerResult =
	| { ok: true; actor: UiActor }
	| { ok: false; status: 401 | 403; error: string; tokenLoginAllowed: boolean };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST_HEADER_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const TS_HOST_HEADER_RE =
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net(?::\d+)?$/i;
const VALID_KINDS = new Set<Kind>(["note", "ask", "reply", "steer"]);
const SESSION_COOKIE_NAME = "peer_bus_ui_session";
const MAX_POST_BYTES = 65_536;

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy":
		"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
};

export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function sha256Buf(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeEquals(a: string, b: string): boolean {
	return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function deriveCookieValue(token: string): string {
	return createHmac("sha256", token).update("peer-bus-ui-session-v1").digest("hex");
}

function parseCookies(headerValue: string | string[] | undefined): Record<string, string> {
	const raw = Array.isArray(headerValue) ? headerValue.join("; ") : String(headerValue ?? "");
	const out: Record<string, string> = {};
	for (const part of raw.split(";")) {
		const idx = part.indexOf("=");
		if (idx <= 0) continue;
		const k = part.slice(0, idx).trim();
		const v = part.slice(idx + 1).trim();
		if (k) out[k] = v;
	}
	return out;
}

function isStaticShellPath(pathname: string): boolean {
	return (
		pathname === "/" ||
		pathname === "/index.html" ||
		pathname === "/app.css" ||
		pathname === "/app.js" ||
		pathname === "/manifest.json" ||
		pathname === "/icon.svg" ||
		pathname === "/favicon.ico"
	);
}

const socketPeerCache = new WeakMap<object, string>();

function isLoopbackRemoteSocket(req: IncomingMessage): boolean {
	if (!req.socket) return true; // unit-test mock IncomingMessage without socket
	const addr = socketPeerCache.get(req.socket) ?? req.socket.remoteAddress;
	if (!addr) return false; // fail closed if socket peer address is unavailable (e.g. post-RST)
	return LOOPBACK_REMOTE_ADDRS.has(addr.trim().toLowerCase());
}

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const ct = String(req.headers["content-type"] ?? "").trim().toLowerCase();
	if (!ct.startsWith("application/json")) {
		throw new HttpError(415, "Content-Type must be application/json");
	}
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_POST_BYTES) {
			throw new HttpError(413, `request body exceeds ${MAX_POST_BYTES} byte limit`);
		}
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new BusError("validation_error", "invalid JSON body");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new BusError("validation_error", "JSON body must be an object");
	}
	return parsed as Record<string, unknown>;
}

function validateCsrfHeaders(req: IncomingMessage): string | null {
	const sfs = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
	if (sfs && sfs !== "same-origin" && sfs !== "none") {
		return "Forbidden cross-site request";
	}
	const origin = String(req.headers.origin ?? "").trim();
	if (origin) {
		const hostHeader = String(req.headers.host ?? "").trim().toLowerCase();
		try {
			const parsedOrigin = new URL(origin);
			if (!hostHeader || parsedOrigin.host.toLowerCase() !== hostHeader) {
				return "Forbidden Origin header";
			}
		} catch {
			return "Forbidden Origin header";
		}
	}
	return null;
}

function extractTailscaleHost(hostHeader: string): string | null {
	const clean = hostHeader.trim().toLowerCase();
	if (!TS_HOST_HEADER_RE.test(clean)) return null;
	return clean.replace(/:\d+$/, "");
}

function parseOptionalLabels(raw: unknown): Record<string, string> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "labels must be an object of string pairs");
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v !== "string") {
			throw new BusError("validation_error", `label '${k}' must be a string`);
		}
		out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

async function computeSnapshot(
	store: BusStore,
	url: URL,
	meta: {
		supervisor: boolean;
		transcriptsEnabled: boolean;
		transcriptHomeDir?: string;
		t3CodeHome?: string;
		actor: UiActor | null;
		tailscaleHost: string | null;
	},
) {
	await store.materializeDue();
	const channel = url.searchParams.get("channel")?.trim() || undefined;
	const labelParams = url.searchParams
		.getAll("label")
		.map((s) => s.trim())
		.filter(Boolean);
	const labels = labelParams.length > 0 ? parseLabelPairs(labelParams) : undefined;
	const search = url.searchParams.get("search")?.trim() || undefined;
	const pinnedOnly = url.searchParams.get("pinned") === "1" || url.searchParams.get("pinned") === "true";
	const taskStatus = (url.searchParams.get("task_status")?.trim() || "all") as TaskFilterStatus;
	const rawLimit = Number(url.searchParams.get("limit") ?? 100);
	const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;

	const filter: MessageFilter = { channel, labels, search, pinnedOnly: pinnedOnly || undefined };
	const [stats, sessions, channels, messages, allTasks, scheduled, events, latestEventSeq] = await Promise.all([
		store.stats(),
		store.listSessions(100),
		store.listChannels(),
		store.listMessages(limit, filter),
		store.listTasks({ status: "all", limit: 500 }),
		store.listScheduled({ status: "pending", limit: 100 }),
		store.listEvents({ limit: 80 }),
		store.latestEventSeq(),
	]);
	const nowMs = Date.now();
	const byId = new Map(allTasks.map((t) => [t.id, t]));
	const filteredTasks =
		taskStatus === "all"
			? allTasks
			: await store.listTasks({ status: taskStatus, channel, labels, limit: 500, nowMs });
	const tasks = filteredTasks.map((t) => ({
		...t,
		effective_state: taskEffectiveState(t, byId, nowMs),
	}));
	const reactions = await store.listReactions(messages.map((m) => m.id));

	const nodes = [];
	for (const s of sessions) {
		const tel = extractNodeTelemetry(s);
		if (!tel) continue;
		const caps = Array.isArray(s.capabilities)
			? s.capabilities
			: Array.isArray(s.meta?.capabilities)
				? (s.meta.capabilities as unknown[]).filter((c): c is string => typeof c === "string")
				: [];
		const activeTasks = allTasks
			.filter((t) => t.status === "claimed" && (t.claimed_by_id === s.id || tel.active_task_ids.includes(t.id)))
			.map((t) => {
				const spec = extractOffloadSpec(t);
				return {
					id: t.id,
					title: t.title,
					mode: spec?.mode ?? "compute",
					epoch: t.epoch,
					lease_expires_at: t.lease_expires_at,
				};
			});
		nodes.push({
			id: s.id,
			name: s.name,
			host: s.host,
			status: s.status,
			age_seconds: s.age_seconds,
			capabilities: caps,
			telemetry: tel,
			active_tasks: activeTasks,
		});
	}

	const transcriptPreviews = meta.transcriptsEnabled
		? readLocalTranscriptPreviews(sessions, {
				localHost: localHost(),
				homeDir: meta.transcriptHomeDir,
				t3CodeHome: meta.t3CodeHome,
			})
		: {};

	const transcriptSig = Object.entries(transcriptPreviews)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([id, p]) => [id, p.last_ts, p.last_text, p.is_error, p.turn_count_hint, p.tools.map((t) => [t.label, t.status])]);

	const revSource = JSON.stringify({
		seq: latestEventSeq,
		stats,
		s: sessions.map((x) => [x.id, x.status, x.label, x.channels]),
		n: nodes.map((x) => [x.id, x.telemetry.slots_busy, x.telemetry.load_ratio, x.telemetry.mem_free_mb, x.telemetry.draining, x.telemetry.active_task_ids]),
		m: messages.map((x) => [x.id, x.labels ?? {}]),
		r: reactions,
		t: allTasks.map((x) => [x.id, x.status, x.epoch, x.updated_at]),
		sc: scheduled.map((x) => [x.id, x.status, x.deliver_at]),
		tr: transcriptSig,
	});
	const rev = createHash("sha1").update(revSource).digest("hex").slice(0, 12);

	return {
		ts: new Date(nowMs).toISOString(),
		rev,
		backend: store.kind,
		supervisor: meta.supervisor,
		transcripts_enabled: meta.transcriptsEnabled,
		actor: meta.actor ? { id: meta.actor.id, name: meta.actor.name, via: meta.actor.via } : null,
		tailscale_host: meta.tailscaleHost,
		latest_event_seq: latestEventSeq,
		stats,
		sessions,
		transcript_previews: transcriptPreviews,
		nodes,
		channels,
		messages,
		tasks,
		reservations: buildReservationsBySession(allTasks, nowMs),
		scheduled,
		reactions,
		events,
	};
}

async function computeLightweightRevision(
	store: BusStore,
	localMutationSeq: number,
	transcriptOpts: { enabled: boolean; homeDir?: string; t3CodeHome?: string } = { enabled: false },
): Promise<string> {
	await store.materializeDue();
	const [latestSeq, stats, sessions] = await Promise.all([
		store.latestEventSeq(),
		store.stats(),
		store.listSessions(100),
	]);
	const nodeSig = sessions
		.map((s) => {
			const tel = extractNodeTelemetry(s);
			return tel
				? [s.id, s.status, tel.slots_busy, tel.load_ratio, tel.mem_free_mb, tel.draining, tel.active_task_ids]
				: null;
		})
		.filter(Boolean);
	const trSig = transcriptOpts.enabled
		? Object.entries(
				readLocalTranscriptPreviews(sessions, {
					localHost: localHost(),
					homeDir: transcriptOpts.homeDir,
					t3CodeHome: transcriptOpts.t3CodeHome,
				}),
			)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([id, p]) => [id, p.last_ts, p.last_text, p.is_error, p.turn_count_hint, p.tools.map((t) => [t.label, t.status])])
		: null;
	const src = JSON.stringify({ latestSeq, stats, nodeSig, trSig, localMutationSeq });
	return createHash("sha1").update(src).digest("hex").slice(0, 12);
}

function sendResponse(
	res: ServerResponse,
	status: number,
	contentType: string,
	body: string | Buffer,
	extraHeaders: Record<string, string> = {},
	headOnly = false,
): void {
	res.writeHead(status, {
		...SECURITY_HEADERS,
		"Content-Type": contentType,
		...extraHeaders,
	});
	if (headOnly) res.end();
	else res.end(body);
}

function mapErrorStatus(error: unknown): number {
	if (error instanceof HttpError) return error.status;
	if (!(error instanceof BusError)) return 500;
	switch (error.code) {
		case "not_found":
		case "task_not_found":
			return 404;
		case "permission_denied":
			return 403;
		case "claim_lost":
		case "conflict":
		case "invalid_state":
		case "task_already_claimed":
			return 409;
		default:
			return 400;
	}
}

function resolveUiAuthConfig(options: UiServerOptions): {
	host: string;
	allowRemote: boolean;
	supervisor: boolean;
	transcriptsEnabled: boolean;
	trustTailscale: boolean;
	allowUnauthenticatedLocal: boolean;
	token: string | undefined;
	generatedToken: string | undefined;
} {
	const host = (options.host ?? "127.0.0.1").trim();
	const allowRemote = Boolean(options.allowRemote);
	const supervisor = Boolean(options.supervisor);
	const transcriptsEnabled = options.transcripts ?? supervisor;
	const trustTailscale = Boolean(options.trustTailscale);
	const allowUnauthenticatedLocal = Boolean(options.allowUnauthenticatedLocal);
	const explicitToken = options.token?.trim() || undefined;
	const requiresAuth = supervisor || transcriptsEnabled;

	if (allowUnauthenticatedLocal && !isLoopbackHost(host)) {
		throw new BusError(
			"validation_error",
			`refusing to use --no-auth-local on non-loopback host '${host}'`,
		);
	}
	if (!isLoopbackHost(host) && requiresAuth && !explicitToken && !trustTailscale) {
		const flagLabel = supervisor ? "--supervisor" : "--transcripts";
		throw new BusError(
			"validation_error",
			`refusing to bind ${flagLabel} to non-loopback host '${host}' without --token or --trust-tailscale`,
		);
	}

	if (requiresAuth && !explicitToken && !trustTailscale && !allowUnauthenticatedLocal) {
		const generatedToken = randomBytes(24).toString("hex");
		return {
			host,
			allowRemote,
			supervisor,
			transcriptsEnabled,
			trustTailscale,
			allowUnauthenticatedLocal,
			token: generatedToken,
			generatedToken,
		};
	}

	return {
		host,
		allowRemote,
		supervisor,
		transcriptsEnabled,
		trustTailscale,
		allowUnauthenticatedLocal,
		token: explicitToken,
		generatedToken: undefined,
	};
}

export function createUiHandler(store: BusStore, options: UiServerOptions = {}): UiRequestHandler {
	const auth = resolveUiAuthConfig(options);
	const { host, allowRemote, supervisor, transcriptsEnabled, trustTailscale, token, generatedToken } = auth;
	const allowUsers = new Set((options.allowUsers ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean));
	const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1500);
	const expectedCookie = token ? deriveCookieValue(token) : null;

	const sseClients = new Set<ServerResponse>();
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
	let lastRev = "";
	let localMutationSeq = 0;
	let polling = false;

	const stopSseTimersIfEmpty = () => {
		if (sseClients.size > 0) return;
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
		if (keepaliveTimer) {
			clearInterval(keepaliveTimer);
			keepaliveTimer = null;
		}
	};

	const broadcastChanged = (rev: string) => {
		lastRev = rev;
		const frame = `event: changed\ndata: ${JSON.stringify({ rev })}\n\n`;
		for (const client of sseClients) {
			try {
				client.write(frame);
			} catch {
				sseClients.delete(client);
			}
		}
		stopSseTimersIfEmpty();
	};

	const notifyMutation = () => {
		localMutationSeq++;
		if (sseClients.size === 0) return;
		broadcastChanged(`mut-${localMutationSeq}`);
	};

	const startSseTimersIfNeeded = () => {
		if (sseClients.size === 0 || pollTimer) return;
		pollTimer = setInterval(() => {
			if (sseClients.size === 0 || polling) return;
			polling = true;
			void computeLightweightRevision(store, localMutationSeq, {
				enabled: transcriptsEnabled,
				homeDir: options.transcriptHomeDir,
				t3CodeHome: options.t3CodeHome,
			})
				.then((rev) => {
					if (rev !== lastRev) {
						broadcastChanged(rev);
					}
				})
				.catch(() => {
					// transient store error
				})
				.finally(() => {
					polling = false;
				});
		}, pollIntervalMs);
		pollTimer.unref?.();

		keepaliveTimer = setInterval(() => {
			for (const client of sseClients) {
				try {
					client.write(": keepalive\n\n");
				} catch {
					sseClients.delete(client);
				}
			}
			stopSseTimersIfEmpty();
		}, 15_000);
		keepaliveTimer.unref?.();
	};

	const resolveTailscaleIdentity = (
		req: IncomingMessage,
	): { ok: true; actor: UiActor } | { ok: false; status: 401 | 403; error: string } => {
		const tsLoginRaw = req.headers["tailscale-user-login"];
		const tsLogin = (Array.isArray(tsLoginRaw) ? tsLoginRaw[0] : tsLoginRaw)?.trim() ?? "";
		if (!tsLogin || !isLoopbackRemoteSocket(req)) {
			return {
				ok: false,
				status: 401,
				error: "Tailscale-User-Login header required from loopback proxy",
			};
		}
		if (allowUsers.size > 0 && !allowUsers.has(tsLogin.toLowerCase())) {
			return { ok: false, status: 403, error: `Tailscale user '${tsLogin}' is not allowed` };
		}
		return {
			ok: true,
			actor: {
				id: `supervisor:ts:${tsLogin.toLowerCase()}`,
				name: tsLogin,
				via: "tailscale",
			},
		};
	};

	const resolveTokenAuth = (req: IncomingMessage): { ok: true } | { ok: false; error: string } => {
		if (!token || !expectedCookie) return { ok: false, error: "Authentication required" };
		const authHeader = String(req.headers.authorization ?? "").trim();
		if (/^bearer\s+/i.test(authHeader)) {
			const provided = authHeader.replace(/^bearer\s+/i, "").trim();
			if (provided && constantTimeEquals(provided, token)) {
				return { ok: true };
			}
			return { ok: false, error: "Invalid bearer token" };
		}
		const cookies = parseCookies(req.headers.cookie);
		const sessionCookie = cookies[SESSION_COOKIE_NAME];
		if (sessionCookie && constantTimeEquals(sessionCookie, expectedCookie)) {
			return { ok: true };
		}
		return { ok: false, error: "Authentication required" };
	};

	const resolveCaller = (req: IncomingMessage): CallerResult => {
		// When BOTH --trust-tailscale and --token are configured, require BOTH
		// so a local process on 127.0.0.1 cannot spoof Tailscale-User-Login to bypass --token.
		if (trustTailscale && token) {
			const ts = resolveTailscaleIdentity(req);
			if (!ts.ok) {
				return { ok: false, status: ts.status, error: ts.error, tokenLoginAllowed: false };
			}
			const tk = resolveTokenAuth(req);
			if (!tk.ok) {
				return { ok: false, status: 401, error: tk.error, tokenLoginAllowed: true };
			}
			return { ok: true, actor: ts.actor };
		}

		// 1. Tailscale identity via loopback proxy (e.g. `tailscale serve`)
		if (trustTailscale) {
			const ts = resolveTailscaleIdentity(req);
			if (!ts.ok) {
				return { ok: false, status: ts.status, error: ts.error, tokenLoginAllowed: false };
			}
			return { ok: true, actor: ts.actor };
		}

		// 2. Bearer token or signed session cookie
		if (token) {
			const tk = resolveTokenAuth(req);
			if (!tk.ok) {
				return { ok: false, status: 401, error: tk.error, tokenLoginAllowed: true };
			}
			const h = localHost();
			return {
				ok: true,
				actor: { id: `supervisor:token:${h}`, name: `supervisor@${h}`, via: "token" },
			};
		}

		const h = localHost();
		return {
			ok: true,
			actor: { id: `supervisor:local:${h}`, name: `supervisor@${h}`, via: "local" },
		};
	};

	const isHostAllowed = (hostHeader: string): boolean => {
		if (!hostHeader || allowRemote) return true;
		if (LOOPBACK_HOST_HEADER_RE.test(hostHeader)) return true;
		if (trustTailscale && TS_HOST_HEADER_RE.test(hostHeader)) return true;
		return false;
	};

	const urlBase = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}`;

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const method = (req.method ?? "GET").toUpperCase();
		const hostHeader = String(req.headers.host ?? "").trim();
		let url: URL;
		try {
			url = new URL(req.url ?? "/", urlBase);
		} catch {
			sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid request URL" }));
			return;
		}
		const pathname = url.pathname;
		const isAuthPost = method === "POST" && Boolean(token) && (pathname === "/api/auth" || pathname === "/api/logout");
		const allowedMethods = supervisor ? "GET, HEAD, POST, PATCH" : isAuthPost ? "GET, HEAD, POST" : "GET, HEAD";
		const methodOk =
			method === "GET" || method === "HEAD" || isAuthPost || (supervisor && (method === "POST" || method === "PATCH"));
		if (!methodOk) {
			sendResponse(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }), {
				Allow: allowedMethods,
			});
			return;
		}

		if (!isHostAllowed(hostHeader)) {
			sendResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Forbidden Host header" }));
			return;
		}

		const headOnly = method === "HEAD";
		const tailscaleHost = extractTailscaleHost(hostHeader);

		try {
			// CSRF check for all write routes (including /api/auth)
			if (method === "POST" || method === "PATCH") {
				const csrfErr = validateCsrfHeaders(req);
				if (csrfErr) {
					sendResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: csrfErr }));
					return;
				}
			}

			// Auth login / logout routes (available whenever token auth is enabled)
			if (method === "POST" && pathname === "/api/auth") {
				if (!token || !expectedCookie) {
					sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Token auth is not enabled" }));
					return;
				}
				if (trustTailscale) {
					const ts = resolveTailscaleIdentity(req);
					if (!ts.ok) {
						sendResponse(res, ts.status, "application/json; charset=utf-8", JSON.stringify({ error: ts.error }), {
							"Cache-Control": "no-store",
						});
						return;
					}
				}
				const body = await readJsonBody(req);
				const provided = typeof body.token === "string" ? body.token.trim() : "";
				if (!provided || !constantTimeEquals(provided, token)) {
					sendResponse(res, 401, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid token" }));
					return;
				}
				const xfProto = String(req.headers["x-forwarded-proto"] ?? "").trim().toLowerCase();
				const isSecure = xfProto === "https" || trustTailscale || Boolean(tailscaleHost);
				const cookieParts = [
					`${SESSION_COOKIE_NAME}=${expectedCookie}`,
					"Path=/",
					"HttpOnly",
					"SameSite=Strict",
					...(isSecure ? ["Secure"] : []),
				];
				sendResponse(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true }), {
					"Set-Cookie": cookieParts.join("; "),
					"Cache-Control": "no-store",
				});
				return;
			}

			if (method === "POST" && pathname === "/api/logout") {
				if (!token || !expectedCookie) {
					sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Token auth is not enabled" }));
					return;
				}
				if (trustTailscale) {
					const ts = resolveTailscaleIdentity(req);
					if (!ts.ok) {
						sendResponse(res, ts.status, "application/json; charset=utf-8", JSON.stringify({ error: ts.error }), {
							"Cache-Control": "no-store",
						});
						return;
					}
				}
				const xfProto = String(req.headers["x-forwarded-proto"] ?? "").trim().toLowerCase();
				const isSecure = xfProto === "https" || trustTailscale || Boolean(tailscaleHost);
				const clearParts = [
					`${SESSION_COOKIE_NAME}=`,
					"Path=/",
					"HttpOnly",
					"SameSite=Strict",
					...(isSecure ? ["Secure"] : []),
					"Max-Age=0",
				];
				sendResponse(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true }), {
					"Set-Cookie": clearParts.join("; "),
					"Cache-Control": "no-store",
				});
				return;
			}

			// Check caller auth
			const caller = resolveCaller(req);
			if (!caller.ok) {
				// Allow static UI shell when token login is enabled so user can enter token on phone/browser
				if (!(method === "GET" || method === "HEAD") || !caller.tokenLoginAllowed || !isStaticShellPath(pathname)) {
					sendResponse(
						res,
						caller.status,
						"application/json; charset=utf-8",
						JSON.stringify({ error: caller.error }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
			}

			// Static shell assets
			if (method === "GET" || method === "HEAD") {
				if (pathname === "/" || pathname === "/index.html") {
					sendResponse(res, 200, "text/html; charset=utf-8", INDEX_HTML, { "Cache-Control": "no-store" }, headOnly);
					return;
				}
				if (pathname === "/favicon.ico") {
					res.writeHead(204, { ...SECURITY_HEADERS, "Cache-Control": "public, max-age=86400" });
					res.end();
					return;
				}
				if (pathname === "/icon.svg") {
					sendResponse(res, 200, "image/svg+xml; charset=utf-8", ICON_SVG, { "Cache-Control": "public, max-age=86400" }, headOnly);
					return;
				}
				if (pathname === "/manifest.json") {
					sendResponse(res, 200, "application/manifest+json; charset=utf-8", MANIFEST_JSON, { "Cache-Control": "no-store" }, headOnly);
					return;
				}
				if (pathname === "/app.css") {
					sendResponse(res, 200, "text/css; charset=utf-8", APP_CSS, { "Cache-Control": "no-store" }, headOnly);
					return;
				}
				if (pathname === "/app.js") {
					sendResponse(
						res,
						200,
						"application/javascript; charset=utf-8",
						APP_JS,
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
			}

			if (!caller.ok) {
				sendResponse(res, caller.status, "application/json; charset=utf-8", JSON.stringify({ error: caller.error }));
				return;
			}
			const actor = caller.actor;

			// Read API routes
			if (method === "GET" || method === "HEAD") {
				if (pathname === "/api/snapshot") {
					const snap = await computeSnapshot(store, url, {
						supervisor,
						transcriptsEnabled,
						transcriptHomeDir: options.transcriptHomeDir,
						t3CodeHome: options.t3CodeHome,
						actor: supervisor ? actor : null,
						tailscaleHost,
					});
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify(snap),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				if (pathname === "/api/watchdog") {
					const staleRaw = Number(url.searchParams.get("stale_ready") ?? 10);
					const [sessions, tasks] = await Promise.all([
						store.listSessions(200),
						store.listTasks({ status: "all", limit: 500 }),
					]);
					const report = inspectSwarmHealth(sessions, tasks, {
						staleReadyMinutes: Number.isFinite(staleRaw) ? staleRaw : 10,
					});
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify(report),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				if (pathname === "/api/pins") {
					const channel = url.searchParams.get("channel")?.trim() || undefined;
					const limitRaw = Number(url.searchParams.get("limit") ?? 50);
					const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.round(limitRaw))) : 50;
					const messages = await store.listMessages(limit, { channel, pinnedOnly: true });
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ messages }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				if (pathname === "/api/reservations") {
					const allTasks = await store.listTasks({ status: "all", limit: 500 });
					const nowMs = Date.now();
					const reservations = buildReservationsBySession(allTasks, nowMs);
					const active = allTasks.filter(
						(t) =>
							Boolean(extractTaskReservation(t.meta)) &&
							(t.status === "waiting_human" || isLeaseActive(t, nowMs)),
					);
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ reservations, tasks: active }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				if (pathname === "/api/events/recent") {
					const sinceRaw = url.searchParams.get("since");
					const sinceSeq = sinceRaw !== null ? Number(sinceRaw) : undefined;
					if (sinceSeq !== undefined && (!Number.isInteger(sinceSeq) || sinceSeq < 0)) {
						sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid since seq" }));
						return;
					}
					const limitRaw = Number(url.searchParams.get("limit") ?? 50);
					const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.round(limitRaw))) : 50;
					const channel = url.searchParams.get("channel")?.trim() || undefined;
					const [latestSeq, events] = await Promise.all([
						store.latestEventSeq(),
						store.listEvents({ sinceSeq, channel, limit }),
					]);
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ latest_seq: latestSeq, events }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				const transcriptMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(pathname);
				if (transcriptMatch) {
					if (!transcriptsEnabled) {
						sendResponse(
							res,
							403,
							"application/json; charset=utf-8",
							JSON.stringify({
								error: "Local chat logs are disabled in read-only mode (start with --supervisor or --transcripts)",
								available: false,
								harness: null,
								reason: "disabled",
								turns: [],
							}),
							{ "Cache-Control": "no-store" },
							headOnly,
						);
						return;
					}
					let sessionId: string;
					try {
						sessionId = decodeURIComponent(transcriptMatch[1]!);
					} catch {
						sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid session id" }));
						return;
					}
					const sessions = await store.listSessions(200);
					const session = sessions.find((s) => s.id === sessionId);
					if (!session) {
						sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "session not found" }));
						return;
					}
					const limitRaw = Number(url.searchParams.get("limit") ?? 24);
					const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(120, Math.round(limitRaw))) : 24;
					const orderParam = (url.searchParams.get("order") ?? "desc").trim().toLowerCase();
					const order: TranscriptOrder = orderParam === "asc" ? "asc" : "desc";
					const result = readLocalSessionTranscript(session, {
						localHost: localHost(),
						limit,
						order,
						homeDir: options.transcriptHomeDir,
						t3CodeHome: options.t3CodeHome,
					});
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ session_id: session.id, host: session.host, ...result }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				const threadMatch = /^\/api\/thread\/([^/]+)$/.exec(pathname);
				if (threadMatch) {
					const rawId = threadMatch[1]!;
					if (!/^\d+$/.test(rawId)) {
						sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid thread id" }));
						return;
					}
					const id = Number(rawId);
					const messages = await store.getThread(id);
					if (messages.length === 0) {
						sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: `no thread #${id}` }));
						return;
					}
					const rootId = messages[0]!.thread_id ?? messages[0]!.id;
					const reactions = await store.listReactions(messages.map((m) => m.id));
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ root_id: rootId, messages, reactions }),
						{ "Cache-Control": "no-store" },
						headOnly,
					);
					return;
				}
				const attachMatch = /^\/api\/attachment\/([^/]+)\/([^/]+)$/.exec(pathname);
				if (attachMatch) {
					const rawMsgId = attachMatch[1]!;
					const rawIdx = attachMatch[2]!;
					if (!/^\d+$/.test(rawMsgId) || !/^\d+$/.test(rawIdx)) {
						sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid attachment route" }));
						return;
					}
					const msgId = Number(rawMsgId);
					const idx = Number(rawIdx);
					const loaded = await store.getAttachmentData(msgId, idx);
					if (!loaded) {
						sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "attachment not found" }));
						return;
					}
					const safeName = sanitizeAttachmentName(loaded.meta.name);
					const mime = loaded.meta.mime.toLowerCase();
					const isSafeInlineRaster = INLINE_IMAGE_MIMES.has(mime);
					const disposition = isSafeInlineRaster
						? `inline; filename="${safeName}"`
						: `attachment; filename="${safeName}"`;
					sendResponse(
						res,
						200,
						loaded.meta.mime,
						loaded.data,
						{
							"Content-Disposition": disposition,
							"Cache-Control": "private, max-age=60",
						},
						headOnly,
					);
					return;
				}
				if (pathname === "/api/events") {
					res.writeHead(200, {
						...SECURITY_HEADERS,
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache",
						Connection: "keep-alive",
					});
					if (headOnly) {
						res.end();
						return;
					}
					sseClients.add(res);
					const rev = await computeLightweightRevision(store, localMutationSeq);
					lastRev = rev;
					res.write(`event: ready\ndata: ${JSON.stringify({ rev })}\n\n`);
					startSseTimersIfNeeded();
					req.on("close", () => {
						sseClients.delete(res);
						stopSseTimersIfEmpty();
					});
					return;
				}
				sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not Found" }));
				return;
			}

			// Supervisor write API routes (method === "POST" | "PATCH" && supervisor === true)
			const body = await readJsonBody(req);

			const taskPatchMatch = method === "PATCH" ? /^\/api\/tasks\/([^/]+)$/.exec(pathname) : null;
			if (taskPatchMatch) {
				const rawId = taskPatchMatch[1]!;
				if (!/^\d+$/.test(rawId)) throw new BusError("validation_error", "invalid task id");
				const id = Number(rawId);
				const title = typeof body.title === "string" ? body.title : undefined;
				const taskBody = typeof body.body === "string" ? body.body : undefined;
				const needs = Array.isArray(body.needs) ? body.needs.map(Number) : undefined;
				const targetFor =
					body.pool === true ? null : body.for === null ? null : typeof body.for === "string" ? body.for : undefined;
				assertNoInlineSecrets({ title, body: taskBody }, `PATCH /api/tasks/${id}`);
				const task = await store.updateTask(
					id,
					{ ...actor, agent: "supervisor-ui" },
					{ title, body: taskBody, needs, for: targetFor },
				);
				notifyMutation();
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, task }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			if (method !== "POST") {
				sendResponse(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }), {
					Allow: "POST",
				});
				return;
			}

			const pinMatch = /^\/api\/messages\/([^/]+)\/pin$/.exec(pathname);
			if (pinMatch) {
				const rawId = pinMatch[1]!;
				if (!/^\d+$/.test(rawId)) throw new BusError("validation_error", "invalid message id");
				const id = Number(rawId);
				const rawPin = body.pin;
				const unpin = rawPin === false;
				const pinVal = typeof rawPin === "string" && rawPin.trim() ? rawPin.trim() : "true";
				const updated = await store.updateMessageLabels(id, actor, {
					...(unpin ? { unset: [PIN_LABEL_KEY] } : { set: { [PIN_LABEL_KEY]: pinVal } }),
				});
				notifyMutation();
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, message: updated }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			if (pathname === "/api/send") {
				const to = typeof body.to === "string" ? body.to.trim() : "";
				const text = typeof body.text === "string" ? body.text.trim() : "";
				const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "ask";
				if (!to || !text) {
					throw new BusError("validation_error", "to and text are required");
				}
				if (!VALID_KINDS.has(rawKind as Kind)) {
					throw new BusError("validation_error", `invalid kind '${rawKind}' (use note, ask, reply, or steer)`);
				}
				const replyTo =
					body.replyTo !== undefined && body.replyTo !== null ? Number(body.replyTo) : undefined;
				if (replyTo !== undefined && (!Number.isInteger(replyTo) || replyTo <= 0)) {
					throw new BusError("validation_error", "replyTo must be a positive integer");
				}
				const channel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : undefined;
				const labels = parseOptionalLabels(body.labels);
				const sent = await store.send(actor, to, rawKind as Kind, text, {
					replyTo,
					channel,
					labels,
				});
				notifyMutation();
				sendResponse(
					res,
					201,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, id: sent.id, broadcast: sent.broadcast, recipients: sent.recipients }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			if (pathname === "/api/tasks") {
				const title = typeof body.title === "string" ? body.title.trim() : "";
				if (!title) throw new BusError("validation_error", "title is required");
				const taskBody = typeof body.body === "string" ? body.body : undefined;
				const channel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : undefined;
				const labels = parseOptionalLabels(body.labels);
				const needs = Array.isArray(body.needs)
					? body.needs.map((n) => Number(n))
					: undefined;
				const task = await store.createTask(actor, { title, body: taskBody, channel, labels, needs });
				notifyMutation();
				sendResponse(
					res,
					201,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, task }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			const taskActionMatch = /^\/api\/tasks\/([^/]+)\/(approve|reject|release|cancel)$/.exec(pathname);
			if (taskActionMatch) {
				const rawId = taskActionMatch[1]!;
				const action = taskActionMatch[2]!;
				if (!/^\d+$/.test(rawId)) {
					throw new BusError("validation_error", "invalid task id");
				}
				const id = Number(rawId);

				if (action === "approve") {
					const note = typeof body.note === "string" ? body.note.trim() : undefined;
					const leaseSeconds =
						body.leaseSeconds !== undefined && body.leaseSeconds !== null ? Number(body.leaseSeconds) : undefined;
					const task = await store.approveTask(id, { ...actor, agent: "supervisor-ui" }, { note, leaseSeconds });
					const notified = await notifyTaskApprovalDecision(store, actor, task, "approved", note);
					notifyMutation();
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ ok: true, task, notified_message_id: notified?.id ?? null }),
						{ "Cache-Control": "no-store" },
					);
					return;
				}

				if (action === "reject") {
					const note = typeof body.note === "string" ? body.note.trim() : undefined;
					const reopen = Boolean(body.reopen);
					const task = await store.rejectTask(id, { ...actor, agent: "supervisor-ui" }, { note, reopen });
					const notified = await notifyTaskApprovalDecision(store, actor, task, "rejected", note);
					notifyMutation();
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ ok: true, task, notified_message_id: notified?.id ?? null }),
						{ "Cache-Control": "no-store" },
					);
					return;
				}

				if (action === "release") {
					const existing = await store.getTask(id);
					if (!existing) throw new BusError("task_not_found", `task #${id} not found`);
					if (existing.status !== "claimed" || !existing.claimed_by_id) {
						throw new BusError("invalid_state", `task #${id} is ${existing.status}, not claimed`);
					}
					const expectedEpoch =
						body.epoch !== undefined && body.epoch !== null ? Number(body.epoch) : existing.epoch;
					if (!Number.isInteger(expectedEpoch) || expectedEpoch <= 0) {
						throw new BusError("validation_error", "epoch must be a positive integer");
					}
					if (!isLeaseActive(existing, Date.now())) {
						sendResponse(
							res,
							200,
							"application/json; charset=utf-8",
							JSON.stringify({ ok: true, task: existing, already_expired: true }),
							{ "Cache-Control": "no-store" },
						);
						return;
					}
					const task = await store.releaseTask(id, expectedEpoch, {
						id: existing.claimed_by_id,
						name: existing.claimed_by_name ?? existing.claimed_by_id,
					});
					notifyMutation();
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ ok: true, task }),
						{ "Cache-Control": "no-store" },
					);
					return;
				}

				if (action === "cancel") {
					const task = await store.cancelTask(id, actor);
					notifyMutation();
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ ok: true, task }),
						{ "Cache-Control": "no-store" },
					);
					return;
				}
			}

			const nodeActionMatch = /^\/api\/nodes\/([^/]+)\/(drain|resume)$/.exec(pathname);
			if (nodeActionMatch) {
				let nodeRef: string;
				try {
					nodeRef = decodeURIComponent(nodeActionMatch[1]!);
				} catch {
					throw new BusError("validation_error", "invalid node id");
				}
				const action = nodeActionMatch[2] as "drain" | "resume";
				const sent = await sendNodeControl(store, actor, nodeRef, action);
				notifyMutation();
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, action, message_id: sent.messageId, target: sent.targetName }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			if (pathname === "/api/schedule") {
				const to = typeof body.to === "string" ? body.to.trim() : "";
				const text = typeof body.text === "string" ? body.text.trim() : "";
				const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "ask";
				if (!to || !text) throw new BusError("validation_error", "to and text are required");
				if (!VALID_KINDS.has(rawKind as Kind)) {
					throw new BusError("validation_error", `invalid kind '${rawKind}'`);
				}
				const deliverAt = typeof body.deliverAt === "string" && body.deliverAt.trim() ? body.deliverAt.trim() : undefined;
				const deliverInSeconds =
					body.deliverInSeconds !== undefined && body.deliverInSeconds !== null
						? Number(body.deliverInSeconds)
						: undefined;
				const channel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : undefined;
				const replyTo =
					body.replyTo !== undefined && body.replyTo !== null ? Number(body.replyTo) : undefined;
				const labels = parseOptionalLabels(body.labels);
				const scheduled = await store.scheduleMessage(actor, {
					to,
					kind: rawKind as Kind,
					text,
					deliverAt,
					deliverInSeconds,
					channel,
					replyTo,
					labels,
				});
				notifyMutation();
				sendResponse(
					res,
					201,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, scheduled }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			const cancelSchedMatch = /^\/api\/scheduled\/([^/]+)\/cancel$/.exec(pathname);
			if (cancelSchedMatch) {
				const rawId = cancelSchedMatch[1]!;
				if (!/^\d+$/.test(rawId)) throw new BusError("validation_error", "invalid scheduled id");
				const scheduled = await store.cancelScheduled(Number(rawId), actor, { force: true });
				notifyMutation();
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, scheduled }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			if (pathname === "/api/react") {
				const messageId = Number(body.messageId);
				const reaction = typeof body.reaction === "string" ? body.reaction.trim() : "";
				if (!Number.isInteger(messageId) || messageId <= 0 || !reaction) {
					throw new BusError("validation_error", "messageId and reaction are required");
				}
				if (body.remove) {
					const removed = await store.removeReaction(messageId, actor.id, reaction);
					notifyMutation();
					sendResponse(
						res,
						200,
						"application/json; charset=utf-8",
						JSON.stringify({ ok: true, removed }),
						{ "Cache-Control": "no-store" },
					);
					return;
				}
				const row = await store.addReaction(messageId, actor, reaction);
				notifyMutation();
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ ok: true, reaction: row }),
					{ "Cache-Control": "no-store" },
				);
				return;
			}

			sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not Found" }));
		} catch (error) {
			const status = mapErrorStatus(error);
			sendResponse(
				res,
				status,
				"application/json; charset=utf-8",
				JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
			);
		}
	};

	return {
		handleRequest,
		activeClientCount: () => sseClients.size,
		...(generatedToken ? { generatedToken } : {}),
		close() {
			for (const client of sseClients) {
				try {
					client.end();
				} catch {
					// ignore
				}
			}
			sseClients.clear();
			stopSseTimersIfEmpty();
		},
	};
}

export async function startUiServer(store: BusStore, options: UiServerOptions = {}): Promise<UiServerHandle> {
	const auth = resolveUiAuthConfig(options);
	const { host, allowRemote, supervisor, transcriptsEnabled, trustTailscale, allowUnauthenticatedLocal, token, generatedToken } = auth;
	const port = options.port ?? 4173;

	if (!isLoopbackHost(host) && !allowRemote) {
		throw new BusError(
			"validation_error",
			`refusing to bind peer-bus ui to non-loopback host '${host}' without --allow-remote (default is 127.0.0.1)`,
		);
	}
	if (!isLoopbackHost(host) && allowRemote && !token && !trustTailscale) {
		process.stderr.write(
			`peer-bus: warning: binding read-only UI to non-loopback host '${host}' (--allow-remote); peer-bus ui has no authentication\n`,
		);
	}

	const handler = createUiHandler(store, {
		...options,
		host,
		allowRemote,
		supervisor,
		transcripts: transcriptsEnabled,
		allowUnauthenticatedLocal,
		trustTailscale,
		token,
	});
	const server = createServer((req, res) => {
		void handler.handleRequest(req, res);
	});
	server.on("connection", (socket) => {
		if (socket.remoteAddress) socketPeerCache.set(socket, socket.remoteAddress);
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, host, () => {
			server.removeListener("error", rejectListen);
			resolveListen();
		});
	});

	const addr = server.address() as AddressInfo;
	const boundPort = addr.port;
	const displayHost = host.includes(":") ? `[${host}]` : host;
	const url = `http://${displayHost}:${boundPort}`;

	return {
		server,
		host,
		port: boundPort,
		url,
		...(generatedToken ? { generatedToken } : {}),
		async close() {
			handler.close();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
