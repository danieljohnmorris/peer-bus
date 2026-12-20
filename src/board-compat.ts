/**
 * Optional `vercel/board` wire-compatible loopback HTTP adapter (`peer-bus serve --board-compat`).
 *
 * Zero runtime dependencies (`node:http` + `node:crypto`). Exposes peer-bus channels,
 * threads, CAS labels, non-waking reactions, leased tasks (with BRIEF-EDIT-AUTOBLOCK),
 * SSE/NDJSON `/events`, long-poll `/wait`, swarm `/watchdog`, and HMAC-verified
 * `POST /connect/:source/events` external webhook ingress (strictly enforcing
 * `trust = "external_bridge"`, `NO-COMMAND-PUSH-1`, inline secret block, and
 * `HomoglyphInjectionScanner`).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	assertNoInlineSecrets,
	enforceSteerTrust,
	inferTrustZone,
	scanValueForInjection,
} from "./security.ts";
import {
	BusError,
	formatTaskProvenanceView,
	localHost,
	notifyTaskApprovalDecision,
	sessionMatchesRole,
	sleep,
	validateMessageData,
	type BusEventRow,
	type BusStore,
	type Kind,
	type TaskFilterStatus,
	type TaskRow,
	type TrustZone,
} from "./store/index.ts";

function serializeBoardTask(task: TaskRow) {
	return {
		...task,
		...formatTaskProvenanceView(task),
	};
}
import { inspectSwarmHealth, isHandoffV1Data, validateHandoffV1 } from "./swarm.ts";

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface BoardCompatOptions {
	host?: string;
	port?: number;
	allowRemote?: boolean;
	token?: string;
	connectSecret?: string;
	pollMs?: number;
}

export interface BoardCompatHandle {
	url: string;
	port: number;
	host: string;
	server: Server;
	close(): Promise<void>;
}

function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function sha256Buf(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(a: string, b: string): boolean {
	return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function verifyHmacSha256(secret: string, rawBody: Buffer, sigHeader: string | undefined): boolean {
	if (!sigHeader) return false;
	const trimmed = sigHeader.trim();
	const hex = trimmed.startsWith("sha256=") ? trimmed.slice("sha256=".length) : trimmed;
	if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
	const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
	return safeEqual(expected.toLowerCase(), hex.toLowerCase());
}

function checkHostHeader(req: IncomingMessage, bindHost: string, allowRemote: boolean): boolean {
	const raw = req.headers.host;
	if (!raw) return false;
	// Strip port (handling IPv6 brackets)
	const hostOnly = raw.startsWith("[")
		? raw.slice(0, raw.indexOf("]") + 1).toLowerCase()
		: raw.split(":")[0]!.toLowerCase();
	if (isLoopbackHost(hostOnly)) return true;
	if (allowRemote && hostOnly === bindHost.trim().toLowerCase()) return true;
	return false;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const payload = `${JSON.stringify(body)}\n`;
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(payload),
		"Cache-Control": "no-store",
	});
	res.end(payload);
}

function mapErrorStatus(error: unknown): { status: number; code: string; message: string } {
	if (error instanceof BusError) {
		switch (error.code) {
			case "not_found":
			case "task_not_found":
				return { status: 404, code: error.code, message: error.message };
			case "conflict":
			case "claim_lost":
			case "task_already_claimed":
			case "task_not_ready":
			case "invalid_state":
				return { status: 409, code: error.code, message: error.message };
			case "permission_denied":
				return { status: 403, code: error.code, message: error.message };
			case "sensitive_attachment_blocked":
			case "invalid_dependency":
				return { status: 400, code: error.code, message: error.message };
			case "validation_error":
				if (error.message.startsWith("reserved_label:")) {
					return { status: 400, code: "reserved_label", message: error.message };
				}
				return { status: 400, code: error.code, message: error.message };
		}
	}
	return {
		status: 500,
		code: "internal_error",
		message: error instanceof Error ? error.message : String(error),
	};
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new BusError("validation_error", `request body exceeds ${MAX_BODY_BYTES} bytes`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

function parseJsonBody(raw: Buffer): Record<string, unknown> {
	const text = raw.toString("utf8").trim();
	if (!text) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new BusError("validation_error", "invalid JSON request body");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new BusError("validation_error", "JSON request body must be an object");
	}
	return parsed as Record<string, unknown>;
}

function extractActor(
	req: IncomingMessage,
	body: Record<string, unknown>,
	authenticatedToken: boolean,
): { id: string; name: string; host: string; agent: string; trust: TrustZone } {
	const host = localHost();
	const bodyActor =
		body.actor && typeof body.actor === "object" && !Array.isArray(body.actor)
			? (body.actor as Record<string, unknown>)
			: {};
	let id = String(bodyActor.id ?? req.headers["x-peer-bus-actor-id"] ?? `board:${host}`).trim() || `board:${host}`;
	const name =
		String(bodyActor.name ?? req.headers["x-peer-bus-actor-name"] ?? id).trim() || `board@${host}`;
	let agent =
		String(bodyActor.agent ?? req.headers["x-peer-bus-actor-agent"] ?? "board-client").trim() || "board-client";

	// Prevent anonymous unauthenticated HTTP callers from spoofing human_supervisor privilege
	if (!authenticatedToken) {
		if (id.startsWith("cli:") || id === "ui:supervisor" || id.startsWith("supervisor:")) id = `board:${id}`;
		if (agent === "cli" || agent === "human" || agent === "supervisor-ui") agent = "board-client";
	}
	const trust = inferTrustZone({ id, host, agent }, host);
	return { id, name, host, agent, trust };
}

interface SseClient {
	res: ServerResponse;
	format: "sse" | "ndjson";
	cursor: number;
	types?: string[];
	channel?: string;
}

export async function startBoardCompatServer(
	store: BusStore,
	options: BoardCompatOptions = {},
): Promise<BoardCompatHandle> {
	const host = options.host?.trim() || "127.0.0.1";
	const port = options.port ?? 4100;
	const allowRemote = Boolean(options.allowRemote);
	const token = options.token?.trim() || undefined;
	const connectSecret = options.connectSecret?.trim() || undefined;
	const pollMs = Math.max(50, options.pollMs ?? 400);

	if (!isLoopbackHost(host) && (!allowRemote || !token)) {
		throw new BusError(
			"permission_denied",
			"board-compat refuses non-loopback bind without both --allow-remote and --token",
		);
	}

	await store.migrate();

	const sseClients = new Set<SseClient>();
	let sseTimer: ReturnType<typeof setInterval> | null = null;
	let polling = false;

	const writeEvent = (client: SseClient, ev: BusEventRow): void => {
		if (client.res.writableEnded || client.res.destroyed) return;
		if (client.format === "ndjson") {
			client.res.write(`${JSON.stringify(ev)}\n`);
		} else {
			client.res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
		}
	};

	const pumpSse = async (): Promise<void> => {
		if (polling || sseClients.size === 0) return;
		polling = true;
		try {
			await store.materializeDue();
			for (const client of [...sseClients]) {
				if (client.res.writableEnded || client.res.destroyed) {
					sseClients.delete(client);
					continue;
				}
				const batch = await store.listEvents({
					sinceSeq: client.cursor,
					types: client.types,
					channel: client.channel,
					visibleToId: null,
					limit: 100,
				});
				for (const ev of batch) {
					client.cursor = Math.max(client.cursor, ev.seq);
					writeEvent(client, ev);
				}
			}
		} catch {
			// keep SSE alive on transient errors
		} finally {
			polling = false;
			if (sseClients.size === 0 && sseTimer) {
				clearInterval(sseTimer);
				sseTimer = null;
			}
		}
	};

	const ensureSseTimer = () => {
		if (sseTimer || sseClients.size === 0) return;
		sseTimer = setInterval(() => {
			void pumpSse();
		}, pollMs);
		sseTimer.unref?.();
	};

	const checkAuth = (req: IncomingMessage, url: URL): boolean => {
		if (!token) return false;
		const auth = req.headers.authorization;
		if (auth && auth.toLowerCase().startsWith("bearer ")) {
			const candidate = auth.slice(7).trim();
			if (safeEqual(candidate, token)) return true;
		}
		const qToken = url.searchParams.get("token");
		if (qToken && safeEqual(qToken, token)) return true;
		return false;
	};

	const server = createServer((req, res) => {
		void (async () => {
			if (!checkHostHeader(req, host, allowRemote)) {
				sendJson(res, 403, { error: "forbidden_host", message: "Host header rejected (DNS-rebinding guard)" });
				return;
			}

			const method = (req.method ?? "GET").toUpperCase();
			const url = new URL(req.url ?? "/", `http://${host}`);
			const path = url.pathname.replace(/\/+$/, "") || "/";

			// Public health probe
			if (method === "GET" && path === "/health") {
				sendJson(res, 200, { ok: true, backend: store.kind, spec: "board-compat/v1" });
				return;
			}

			// External signed webhook ingress uses its own HMAC secret (not the admin bearer token)
			const connectMatch = /^\/connect\/([a-z0-9._-]{1,48})\/events$/i.exec(path);
			if (method === "POST" && connectMatch) {
				if (!connectSecret) {
					sendJson(res, 503, {
						error: "connect_disabled",
						message: "external /connect/:source/events ingress requires --connect-secret",
					});
					return;
				}
				const raw = await readRawBody(req);
				const sigHeader =
					(req.headers["x-board-signature"] as string | undefined) ??
					(req.headers["x-hub-signature-256"] as string | undefined);
				if (!verifyHmacSha256(connectSecret, raw, sigHeader)) {
					sendJson(res, 401, { error: "invalid_signature", message: "HMAC-SHA256 signature verification failed" });
					return;
				}
				const source = connectMatch[1]!.toLowerCase();
				const body = parseJsonBody(raw);
				const channel = String(body.channel ?? `connect/${source}`).replace(/^#/, "");
				const text = String(body.text ?? body.summary ?? JSON.stringify(body.event ?? body)).trim();
				const rawKind = (typeof body.kind === "string" ? body.kind : "note") as Kind;
				// NO-COMMAND-PUSH-1: external bridges can NEVER send steer!
				const kind = enforceSteerTrust(rawKind, "external_bridge", { mode: "reject" });
				const data = body.data !== undefined ? validateMessageData(body.data) : undefined;
				const labels =
					body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)
						? (body.labels as Record<string, string>)
						: { source };
				assertNoInlineSecrets({ text, data, labels }, `connect:${source}`);
				const scan = scanValueForInjection({ text, data });
				const actor = { id: `connect:${source}`, name: `connect:${source}` };
				const sent = await store.send(actor, `#${channel}`, kind, text, {
					channel,
					labels,
					data,
					meta: {
						provenance: {
							trust: "external_bridge" satisfies TrustZone,
							origin_kind: `connect:${source}`,
							origin_host: localHost(),
						},
						...(scan.flagged ? { security: { injection_flagged: true, findings: scan.findings } } : {}),
					},
				});
				const created = await store.getMessage(sent.id);
				sendJson(res, 201, { id: sent.id, message: created });
				return;
			}

			// Bearer auth enforcement when --token is set
			const authed = checkAuth(req, url);
			if (token && !authed) {
				sendJson(res, 401, { error: "unauthorized", message: "Bearer token required" });
				return;
			}

			// Info & Watchdog
			if (method === "GET" && path === "/api/v1/info") {
				const stats = await store.stats();
				sendJson(res, 200, {
					name: "peer-bus",
					adapter: "board-compat/v1",
					backend: store.kind,
					stats,
					capabilities: [
						"channels",
						"threads",
						"cas_labels",
						"author_labels",
						"post_message_labels",
						"reactions",
						"tasks",
						"task_provenance",
						"reservations",
						"brief_edit_autoblock",
						"sse_events",
						"long_poll_wait",
						"connect_hmac",
					],
				});
				return;
			}

			if (method === "GET" && path === "/watchdog") {
				const staleMin = Number(url.searchParams.get("stale_ready") ?? 10);
				const [sessions, tasks] = await Promise.all([
					store.listSessions(200),
					store.listTasks({ status: "all", limit: 500 }),
				]);
				sendJson(
					res,
					200,
					inspectSwarmHealth(sessions, tasks, { staleReadyMinutes: Number.isFinite(staleMin) ? staleMin : 10 }),
				);
				return;
			}

			// Sessions
			if (method === "GET" && path === "/sessions") {
				const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 40)));
				const role = url.searchParams.get("role")?.trim() || null;
				const repo = url.searchParams.get("repo")?.trim().toLowerCase() || null;
				let rows = await store.listSessions(role || repo ? 200 : limit);
				if (role) rows = rows.filter((r) => sessionMatchesRole(r, role));
				if (repo) {
					rows = rows.filter(
						(r) => (r.repo && r.repo.toLowerCase().includes(repo)) || (r.cwd && r.cwd.toLowerCase().includes(repo)),
					);
				}
				sendJson(res, 200, { sessions: rows.slice(0, limit) });
				return;
			}

			// Channels
			if (method === "GET" && path === "/channels") {
				const channels = await store.listChannels();
				sendJson(res, 200, { channels });
				return;
			}

			const chMsgsMatch = /^\/channels\/(.+)\/messages$/.exec(path);
			if (chMsgsMatch) {
				const channel = decodeURIComponent(chMsgsMatch[1]!);
				if (method === "GET") {
					const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
					const search = url.searchParams.get("search") ?? undefined;
					const pinnedOnly = url.searchParams.get("pinned") === "1" || url.searchParams.get("pinned") === "true";
					const rows = await store.listMessages(limit, { channel, search, pinnedOnly: pinnedOnly || undefined });
					sendJson(res, 200, { channel, messages: rows.reverse() });
					return;
				}
				if (method === "POST") {
					const body = parseJsonBody(await readRawBody(req));
					const actor = extractActor(req, body, authed);
					const text = String(body.text ?? "");
					const rawKind = (typeof body.kind === "string" ? body.kind : "note") as Kind;
					const kind = enforceSteerTrust(rawKind, actor.trust, { mode: "reject" });
					const replyTo = typeof body.reply_to === "number" ? body.reply_to : null;
					const labels =
						body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)
							? (body.labels as Record<string, string>)
							: undefined;
					let data = body.data !== undefined ? validateMessageData(body.data) : undefined;
					if (data && isHandoffV1Data(data)) {
						data = validateHandoffV1(data) as unknown as Record<string, unknown>;
					}
					assertNoInlineSecrets({ text, data, labels }, `POST /channels/${channel}/messages`);
					const scan = scanValueForInjection({ text, data });
					const sent = await store.send(actor, `#${channel}`, kind, text, {
						replyTo,
						channel,
						labels,
						data,
						meta: {
							provenance: { trust: actor.trust, origin_kind: actor.agent, origin_host: actor.host },
							...(scan.flagged ? { security: { injection_flagged: true, findings: scan.findings } } : {}),
						},
					});
					const created = await store.getMessage(sent.id);
					sendJson(res, 201, { id: sent.id, message: created });
					return;
				}
			}

			// Messages by ID, threads, CAS labels, reactions
			const msgThreadMatch = /^\/messages\/(\d+)\/thread$/.exec(path);
			if (method === "GET" && msgThreadMatch) {
				const id = Number(msgThreadMatch[1]);
				const messages = await store.getThread(id);
				if (messages.length === 0) {
					sendJson(res, 404, { error: "not_found", message: `thread #${id} not found` });
					return;
				}
				sendJson(res, 200, { thread_id: messages[0]!.thread_id ?? messages[0]!.id, messages });
				return;
			}

			const msgLabelsMatch = /^\/messages\/(\d+)\/labels$/.exec(path);
			if ((method === "POST" || method === "PATCH") && msgLabelsMatch) {
				const id = Number(msgLabelsMatch[1]);
				const body = parseJsonBody(await readRawBody(req));
				const actor = extractActor(req, body, authed);
				const hasIf = body.if !== undefined;
				const hasIfMatch = body.if_match !== undefined;
				if (hasIf && hasIfMatch) {
					throw new BusError("validation_error", "specify either 'if' or 'if_match', not both");
				}
				const rawCond = hasIf ? body.if : body.if_match;
				if (rawCond !== undefined && (typeof rawCond !== "object" || rawCond === null || Array.isArray(rawCond))) {
					throw new BusError("validation_error", "label precondition must be an object");
				}
				const updated = await store.updateMessageLabels(id, actor, {
					set:
						body.set && typeof body.set === "object" && !Array.isArray(body.set)
							? (body.set as Record<string, string>)
							: undefined,
					unset: Array.isArray(body.unset) ? body.unset.map(String) : undefined,
					ifMatch: rawCond ? (rawCond as Record<string, string | null>) : undefined,
				});
				sendJson(res, 200, { message: updated });
				return;
			}

			const msgReactMatch = /^\/messages\/(\d+)\/reactions$/.exec(path);
			if ((method === "POST" || method === "DELETE") && msgReactMatch) {
				const id = Number(msgReactMatch[1]);
				const body = parseJsonBody(await readRawBody(req));
				const actor = extractActor(req, body, authed);
				const reaction = String(body.reaction ?? "");
				if (method === "POST") {
					const saved = await store.addReaction(id, actor, reaction);
					sendJson(res, 201, { reaction: saved });
				} else {
					const removed = await store.removeReaction(id, actor.id, reaction);
					sendJson(res, 200, { removed });
				}
				return;
			}

			const msgIdMatch = /^\/messages\/(\d+)$/.exec(path);
			if (method === "GET" && msgIdMatch) {
				const id = Number(msgIdMatch[1]);
				const row = await store.getMessage(id);
				if (!row) {
					sendJson(res, 404, { error: "not_found", message: `message #${id} not found` });
					return;
				}
				const reactions = (await store.listReactions([id]))[id] ?? [];
				sendJson(res, 200, { message: row, reactions });
				return;
			}

			// Tasks
			if (path === "/tasks") {
				if (method === "GET") {
					const status = (url.searchParams.get("status") ?? "all") as TaskFilterStatus;
					const channel = url.searchParams.get("channel") ?? undefined;
					const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
					const tasks = await store.listTasks({ status, channel, limit });
					sendJson(res, 200, { tasks: tasks.map(serializeBoardTask) });
					return;
				}
				if (method === "POST") {
					const body = parseJsonBody(await readRawBody(req));
					const actor = extractActor(req, body, authed);
					const title = String(body.title ?? "");
					const taskBody = typeof body.body === "string" ? body.body : undefined;
					const labels =
						body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)
							? (body.labels as Record<string, string>)
							: undefined;
					const targetFor = typeof body.for === "string" ? body.for : null;
					assertNoInlineSecrets({ title, body: taskBody, labels }, "POST /tasks");
					const task = await store.createTask(actor, {
						title,
						body: taskBody,
						channel: typeof body.channel === "string" ? body.channel : undefined,
						labels,
						needs: Array.isArray(body.needs) ? body.needs.map(Number) : undefined,
						for: targetFor,
						trust: actor.trust,
						paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
						repo: typeof body.repo === "string" ? body.repo : undefined,
						exclusive: typeof body.exclusive === "boolean" ? body.exclusive : undefined,
					});
					sendJson(res, 201, { task: serializeBoardTask(task) });
					return;
				}
			}

			if (method === "POST" && path === "/tasks/claim") {
				const body = parseJsonBody(await readRawBody(req));
				const actor = extractActor(req, body, authed);
				const task = await store.claimTask(actor, {
					channel: typeof body.channel === "string" ? body.channel : undefined,
					labels:
						body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)
							? (body.labels as Record<string, string>)
							: undefined,
					leaseSeconds: typeof body.lease_seconds === "number" ? body.lease_seconds : undefined,
					for: typeof body.for === "string" ? body.for : undefined,
					trust: actor.trust,
					paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
					repo: typeof body.repo === "string" ? body.repo : undefined,
					exclusive: typeof body.exclusive === "boolean" ? body.exclusive : undefined,
				});
				if (!task) {
					res.writeHead(204);
					res.end();
					return;
				}
				sendJson(res, 200, { task: serializeBoardTask(task) });
				return;
			}

			const taskIdMatch = /^\/tasks\/(\d+)$/.exec(path);
			if (taskIdMatch) {
				const id = Number(taskIdMatch[1]);
				if (method === "GET") {
					const task = await store.getTask(id);
					if (!task) {
						sendJson(res, 404, { error: "task_not_found", message: `task #${id} not found` });
						return;
					}
					sendJson(res, 200, { task: serializeBoardTask(task) });
					return;
				}
				if (method === "PATCH") {
					const body = parseJsonBody(await readRawBody(req));
					const actor = extractActor(req, body, authed);
					const title = typeof body.title === "string" ? body.title : undefined;
					const taskBody = typeof body.body === "string" ? body.body : undefined;
					const needs = Array.isArray(body.needs) ? body.needs.map(Number) : undefined;
					const targetFor =
						body.pool === true
							? null
							: body.for === null
								? null
								: typeof body.for === "string"
									? body.for
									: undefined;
					assertNoInlineSecrets({ title, body: taskBody }, `PATCH /tasks/${id}`);
					const task = await store.updateTask(id, actor, {
						title,
						body: taskBody,
						needs,
						for: targetFor,
						trust: actor.trust,
					});
					sendJson(res, 200, { task: serializeBoardTask(task) });
					return;
				}
			}

			const taskActionMatch = /^\/tasks\/(\d+)\/(assign|claim|renew|complete|fail|release|block|hold|approve|reject|cancel)$/.exec(
				path,
			);
			if (method === "POST" && taskActionMatch) {
				const id = Number(taskActionMatch[1]);
				const action = taskActionMatch[2]!;
				const body = parseJsonBody(await readRawBody(req));
				const actor = extractActor(req, body, authed);
				const epoch = typeof body.epoch === "number" ? body.epoch : NaN;
				const leaseSeconds = typeof body.lease_seconds === "number" ? body.lease_seconds : undefined;
				let task;
				switch (action) {
					case "assign": {
						const targetFor =
							body.pool === true
								? null
								: body.for === null
									? null
									: typeof body.for === "string"
										? body.for
										: undefined;
						if (targetFor === undefined) {
							throw new BusError("validation_error", "assign requires 'for' (string|null) or pool: true");
						}
						task = await store.assignTask(id, actor, { for: targetFor, trust: actor.trust });
						break;
					}
					case "claim":
						task = await store.claimTask(actor, {
							id,
							leaseSeconds,
							for: typeof body.for === "string" ? body.for : undefined,
							trust: actor.trust,
							paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
							repo: typeof body.repo === "string" ? body.repo : undefined,
							exclusive: typeof body.exclusive === "boolean" ? body.exclusive : undefined,
						});
						break;
					case "renew":
						task = await store.renewTask(id, epoch, actor, leaseSeconds);
						break;
					case "complete": {
						const result = typeof body.result === "string" ? body.result : undefined;
						assertNoInlineSecrets(result, `POST /tasks/${id}/complete`);
						task = await store.completeTask(id, epoch, actor, result);
						break;
					}
					case "fail": {
						const result = typeof body.result === "string" ? body.result : undefined;
						assertNoInlineSecrets(result, `POST /tasks/${id}/fail`);
						task = await store.failTask(id, epoch, actor, result);
						break;
					}
					case "release":
						task = await store.releaseTask(id, epoch, actor);
						break;
					case "block":
					case "hold": {
						const reason = String(body.reason ?? body.prompt ?? "");
						assertNoInlineSecrets(reason, `POST /tasks/${id}/${action}`);
						task = await store.holdTask(id, epoch, actor, reason);
						break;
					}
					case "approve": {
						const note = typeof body.note === "string" ? body.note : undefined;
						task = await store.approveTask(id, actor, { note, leaseSeconds });
						await notifyTaskApprovalDecision(store, actor, task, "approved", note);
						break;
					}
					case "reject": {
						const note = typeof body.note === "string" ? body.note : undefined;
						task = await store.rejectTask(id, actor, { note, reopen: Boolean(body.reopen) });
						await notifyTaskApprovalDecision(store, actor, task, "rejected", note);
						break;
					}
					case "cancel":
						task = await store.cancelTask(id, actor);
						break;
				}
				sendJson(res, 200, { task: task ? serializeBoardTask(task) : null });
				return;
			}

			// Long-poll `/wait`
			if (method === "GET" && path === "/wait") {
				const sinceRaw = url.searchParams.get("since");
				let cursor = sinceRaw !== null ? Number(sinceRaw) : await store.latestEventSeq();
				if (!Number.isInteger(cursor) || cursor < 0) {
					throw new BusError("validation_error", "since must be a non-negative integer");
				}
				const timeoutSec = Math.min(60, Math.max(0.05, Number(url.searchParams.get("timeout") ?? 15)));
				const typesRaw = url.searchParams.get("types");
				const types = typesRaw ? typesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
				const channel = url.searchParams.get("channel") ?? undefined;
				const deadline = Date.now() + timeoutSec * 1000;

				for (;;) {
					await store.materializeDue();
					const events = await store.listEvents({ sinceSeq: cursor, types, channel, visibleToId: null, limit: 100 });
					if (events.length > 0) {
						cursor = Math.max(cursor, ...events.map((e) => e.seq));
						sendJson(res, 200, { events, cursor });
						return;
					}
					const remaining = deadline - Date.now();
					if (remaining <= 0 || res.destroyed) {
						sendJson(res, 200, { events: [], cursor });
						return;
					}
					await sleep(Math.min(pollMs, remaining));
				}
			}

			// SSE / NDJSON `/events`
			if (method === "GET" && path === "/events") {
				const accept = String(req.headers.accept ?? "").toLowerCase();
				const fmtParam = url.searchParams.get("format")?.toLowerCase();
				const format: "sse" | "ndjson" =
					fmtParam === "ndjson" || accept.includes("application/x-ndjson") ? "ndjson" : "sse";
				const sinceParam = url.searchParams.get("since") ?? (req.headers["last-event-id"] as string | undefined);
				let cursor = sinceParam !== undefined ? Number(sinceParam) : await store.latestEventSeq();
				if (!Number.isInteger(cursor) || cursor < 0) cursor = 0;
				const typesRaw = url.searchParams.get("types");
				const types = typesRaw ? typesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
				const channel = url.searchParams.get("channel") ?? undefined;
				const once = url.searchParams.get("once") === "1";

				res.writeHead(200, {
					"Content-Type": format === "ndjson" ? "application/x-ndjson; charset=utf-8" : "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
				});
				const client: SseClient = { res, format, cursor, types, channel };
				const initial = await store.listEvents({ sinceSeq: cursor, types, channel, visibleToId: null, limit: 100 });
				for (const ev of initial) {
					client.cursor = Math.max(client.cursor, ev.seq);
					writeEvent(client, ev);
				}
				if (once) {
					res.end();
					return;
				}
				if (format === "sse") res.write(`: connected seq=${client.cursor}\n\n`);
				sseClients.add(client);
				ensureSseTimer();
				req.once("close", () => {
					sseClients.delete(client);
					if (sseClients.size === 0 && sseTimer) {
						clearInterval(sseTimer);
						sseTimer = null;
					}
				});
				return;
			}

			sendJson(res, 404, { error: "not_found", message: `no route for ${method} ${path}` });
		})().catch((error) => {
			if (!res.headersSent) {
				const mapped = mapErrorStatus(error);
				sendJson(res, mapped.status, { error: mapped.code, message: mapped.message });
			} else if (!res.writableEnded) {
				res.end();
			}
		});
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, host, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const addr = server.address() as AddressInfo;
	const boundPort = addr.port;
	const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	const urlStr = `http://${displayHost}:${boundPort}`;

	return {
		url: urlStr,
		port: boundPort,
		host,
		server,
		async close() {
			if (sseTimer) {
				clearInterval(sseTimer);
				sseTimer = null;
			}
			for (const c of sseClients) {
				try {
					c.res.end();
				} catch {
					// ignore
				}
			}
			sseClients.clear();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
