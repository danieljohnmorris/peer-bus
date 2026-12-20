/**
 * peer-bus MCP server (stdio JSON-RPC 2.0).
 *
 * Exposes peer-bus to any MCP-compatible coding agent (Claude Code, Codex,
 * Antigravity / agy, OpenCode, Hermes, T3 Code, pi, Cursor, etc.) over the
 * same SQLite, Markdown, or Postgres store used by omp sessions.
 *
 * Flags:
 *   --backend sqlite|md|postgres
 *   --path <file-or-dir>
 *   --url <postgres-url>
 *   --name <session-name>     explicit roster name
 *   --agent <harness-name>    e.g. claude-code, codex, agy, opencode, hermes, t3-code
 *   --model <model-name>      optional model label
 *   --cwd <dir>               working directory to advertise
 */
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import {
	agySessionIdentity,
	resolveActiveAgySession,
	resolveLocalAgySessionById,
	updateAgySessionLabel,
} from "./agy.ts";
import { resolveActiveClaudeSession, updateClaudeSessionLabel } from "./claude.ts";
import { formatAttachmentPreview, prepareAttachments, type AttachmentInput } from "./attachments.ts";
import { budgetOutput, detectEnvironmentMeta } from "./context.ts";
import { formatMessage, formatRoster, formatScheduled, formatTaskDetail, formatTasks } from "./format.ts";
import { LeaseKeeper } from "./lease-keeper.ts";
import { lineSplitter } from "./protocol.ts";
import {
	buildReservationsBySession,
	normalizeRepoKey,
	syncLocalReservationCache,
} from "./reservations.ts";
import {
	assertNoInlineSecrets,
	createSessionSigner,
	enforceSteerTrust,
	inferTrustZone,
	scanValueForInjection,
} from "./security.ts";
import {
	analyzeThreadChatter,
	formatWatchdogReport,
	inspectSwarmHealth,
	isHandoffV1Data,
	PIN_LABEL_KEY,
	validateHandoffV1,
} from "./swarm.ts";
import {
	BusError,
	createStore,
	localHost,
	normalizeChannelList,
	notifyTaskApprovalDecision,
	resolveApprovalPolicy,
	sessionMatchesRole,
	type Identity,
	type Kind,
	type ScheduledStatus,
	type SessionProfilePatch,
	type TaskFilterStatus,
} from "./store/index.ts";

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

const SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "peer-bus", version: "1.7.2" };
const SERVER_INSTRUCTIONS =
	"You are connected to peer-bus, a shared message bus, live roster, and claimable task queue for coding agent sessions (Claude Code, Codex, Cursor, OpenCode, Antigravity/agy, VS Code, Claude Desktop, omp, Hermes, T3 Code). " +
	"Use peer_sessions (with optional role/repo filters; shows active file locks), peer_label (advertise task label, set role/capabilities/seat profile, subscribe to channels, pin blackboard notes, or CAS-update message labels; board.author.* / author.* are author-locked), peer_send/peer_ask (address session, role:<role>, seat:<seat>, #channel, host:<host>, last, or all; supports labels including board.author.wake=none for non-waking mail, structured data <= 16 KB incl. handoff/v1, reply_to threads, deliver_in_seconds, and bounded attachments), peer_receive (channel/thread_id/labels/search/pinned_only/attachment_index), peer_tasks (create/update/assign/reserve/claim/renew/hold/approve/reject/complete/fail/stalled with leases, advisory file locks, human approval gates, and dependencies), peer_schedule (deferred messages), and peer_react (non-waking acks). " +
	"Keep peer chatter terse; write peer_label, approval prompts, and needs_human asks in 1 plain-English line for a human supervisor. Never send secrets or credentials over the bus.";

const TOOLS = [
	{
		name: "peer_sessions",
		description:
			"List live coding agent sessions registered on the shared peer-bus (with harness, host, model, status, role, seat, repo@branch, active file locks, and label).",
		inputSchema: {
			type: "object",
			properties: {
				limit: { type: "number", description: "Max sessions to return (default 40)" },
				include_self: { type: "boolean", description: "Include this session in the roster (default false)" },
				role: { type: "string", description: "Optional role or capability filter (e.g. 'reviewer', 'backend')" },
				repo: { type: "string", description: "Optional repo substring filter (e.g. 'peer-bus')" },
			},
		},
	},
	{
		name: "peer_send",
		description:
			"Send a message (note, ask, reply, or steer) to another session, 'role:<role>' (directed anycast), 'seat:<seat>' (persistent seat), '#channel', 'host:<host>', 'last', or 'all'. " +
			"Setting reply_to sets kind='reply', links into the thread, and preserves channel broadcast or DM routing. Don't send secrets.",
		inputSchema: {
			type: "object",
			required: ["to", "text"],
			properties: {
				to: {
					type: "string",
					description: "Recipient: session name, id, 'role:<role>', 'seat:<seat>', '#channel', 'host:<host>', 'last', or 'all'",
				},
				text: { type: "string", description: "Message body (markdown supported)" },
				kind: {
					type: "string",
					enum: ["note", "ask", "reply", "steer"],
					description: "Message kind (default 'note'; auto-set to 'reply' when reply_to is set)",
				},
				reply_to: { type: "number", description: "Optional message id this replies to" },
				channel: { type: "string", description: "Optional channel slug (e.g. 'dev', 'auth/api')" },
				labels: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Optional key-value labels (e.g. { kind: 'bug' })",
				},
				data: {
					type: "object",
					description: "Optional structured JSON object payload (serialized UTF-8 <= 16 KB)",
				},
				deliver_in_seconds: {
					type: "number",
					description: "Optional delay in seconds (1..2592000) to schedule future delivery instead of sending immediately",
				},
				deliver_at: {
					type: "string",
					description: "Optional ISO-8601 future timestamp to schedule delivery instead of sending immediately",
				},
				attachments: {
					type: "array",
					maxItems: 4,
					description:
						"Optional bounded attachments (max 4, <= 256 KB each). Each entry specifies exactly one of 'path' (regular non-symlink file; sensitive secrets blocked) or inline UTF-8 'text'.",
					items: {
						type: "object",
						properties: {
							path: { type: "string", description: "Local regular file path (no symlinks, no .env/keys)" },
							text: { type: "string", description: "Inline UTF-8 text payload (<= 256 KB)" },
							name: { type: "string", description: "Optional filename" },
							mime: { type: "string", description: "Optional MIME type" },
						},
					},
				},
			},
		},
	},
	{
		name: "peer_ask",
		description: "Send a question to a peer session and wait for its reply.",
		inputSchema: {
			type: "object",
			required: ["to", "text"],
			properties: {
				to: { type: "string", description: "Recipient session name, id, or 'all'" },
				text: { type: "string", description: "Question to ask" },
				question: { type: "string", description: "Alias for text" },
				wait_seconds: { type: "number", description: "Max seconds to wait for a reply (default 60, max 300)" },
				timeout_seconds: { type: "number", description: "Alias for wait_seconds" },
			},
		},
	},
	{
		name: "peer_receive",
		description:
			"Read unread or recent messages for this session, fetch one message by id, read a full thread by thread_id, or filter by channel/labels/search.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "number", description: "Fetch a specific message by id" },
				attachment_index: {
					type: "number",
					description:
						"Optional 0-based attachment index on message `id` to preview (UTF-8 text up to 16 KB, or metadata + CLI extract hint for binaries)",
				},
				thread_id: { type: "number", description: "Fetch the full ordered thread containing this message id" },
				unread_only: {
					type: "boolean",
					description: "Only return unread messages and advance cursor (default false; cannot be combined with ad-hoc filters)",
				},
				channel: { type: "string", description: "Filter by channel prefix (e.g. 'auth')" },
				labels: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Filter by exact key-value labels",
				},
				search: { type: "string", description: "Case-insensitive substring search on message text" },
				pinned_only: {
					type: "boolean",
					description: "Return only pinned blackboard messages (survive prune; cannot combine with unread_only)",
				},
				limit: { type: "number", description: "Max messages to return (default 15)" },
			},
		},
	},
	{
		name: "peer_label",
		description:
			"Set session label, role, capabilities, persistent seat (survives /clear & harness swaps), channel subscriptions (channels: null clears), or atomically CAS-update message labels (message_id + set/unset/if_match).",
		inputSchema: {
			type: "object",
			properties: {
				label: { type: "string", description: "Short description of current task" },
				role: { type: ["string", "null"], description: "Session role for role:<role> routing (e.g. 'reviewer', 'backend'); null clears" },
				capabilities: {
					type: ["array", "null"],
					items: { type: "string" },
					description: "Capability tags (e.g. ['rust', 'postgres']); null clears",
				},
				seat: {
					type: ["string", "null"],
					description: "Persistent seat name (e.g. 'backend', 'qa') transferred atomically across /clear or harness swaps; null clears",
				},
				channels: {
					type: ["array", "null"],
					items: { type: "string" },
					description: "Channel prefixes to subscribe to (e.g. ['auth']); null clears subscription filter",
				},
				message_id: {
					type: "number",
					description: "Message id for atomic compare-and-swap label updates instead of session label",
				},
				set: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Labels to set on message_id (e.g. { status: 'triaged' })",
				},
				unset: {
					type: "array",
					items: { type: "string" },
					description: "Label keys to remove from message_id",
				},
				if_match: {
					type: "object",
					additionalProperties: { type: ["string", "null"] },
					description: "Compare-and-swap preconditions on message_id ('' or null asserts key absence)",
				},
				pin: {
					type: ["boolean", "string"],
					description: "Shorthand with message_id to pin/unpin a blackboard decision (true or category string pins; false unpins)",
				},
			},
		},
	},
	{
		name: "peer_tasks",
		description:
			"Manage the shared claimable task queue with TTL leases, fencing epochs (`claim_lost`), `needs` dependencies, and advisory file/path reservations (`reserve` / `paths`).",
		inputSchema: {
			type: "object",
			required: ["action"],
			properties: {
				action: {
					type: "string",
					enum: [
						"create",
						"update",
						"assign",
						"reserve",
						"list",
						"get",
						"claim",
						"renew",
						"complete",
						"fail",
						"release",
						"hold",
						"approve",
						"reject",
						"cancel",
						"stalled",
					],
					description: "Task operation to perform ('assign' sets target assignee or returns to open pool; 'reserve' claims leased path locks; 'update' edits title/body/needs/for with BRIEF-EDIT-AUTOBLOCK; 'stalled' runs swarm stall watchdog)",
				},
				id: { type: "number", description: "Task id (for get/update/assign/claim/renew/complete/fail/release/hold/approve/reject/cancel)" },
				title: { type: "string", description: "Short task title (for create/update/reserve)" },
				body: { type: "string", description: "Detailed task description (for create/update/reserve)" },
				for: {
					type: ["string", "null"],
					description: "Target assignee/peer for create/update/assign/claim (null = open pool)",
				},
				pool: {
					type: "boolean",
					description: "When true on assign/update, returns the task to the open pool (for=null) and records assigned_by/released_by provenance",
				},
				channel: { type: "string", description: "Optional channel scope (for create/reserve/list/claim)" },
				labels: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Key-value labels (for create/reserve/list/claim)",
				},
				needs: {
					type: "array",
					items: { type: "number" },
					description: "Prerequisite task ids that must complete first (for create/update)",
				},
				paths: {
					type: "array",
					items: { type: "string" },
					description: "Optional repo-relative files/dirs/globs to reserve (e.g. ['src/auth/', 'schema.sql']) for create/reserve/claim",
				},
				repo: {
					type: "string",
					description: "Optional repo slug for path reservations (auto-detected from cwd git repo when omitted)",
				},
				exclusive: {
					type: "boolean",
					description: "Whether path reservation is exclusive (default true; false = shared advisory intent)",
				},
				status: {
					type: "string",
					enum: ["open", "claimed", "waiting_human", "ready", "blocked", "completed", "failed", "cancelled", "all"],
					description: "Status filter for list (default 'all')",
				},
				limit: { type: "number", description: "Max tasks to list (default 50)" },
				lease_seconds: { type: "number", description: "Lease duration in seconds (default 900, range 30..86400)" },
				epoch: {
					type: "number",
					description: "Fencing epoch returned by claim (required for renew/complete/fail/release/hold)",
				},
				result: { type: "string", description: "Completion summary, failure reason, or decision note" },
				reason: { type: "string", description: "Approval prompt / reason explaining what decision is needed (for hold)" },
				note: { type: "string", description: "Optional decision note (for approve/reject)" },
				reopen: { type: "boolean", description: "Reopen task to open queue instead of failing (for reject)" },
			},
		},
	},
	{
		name: "peer_schedule",
		description:
			"Create, list, or cancel deferred peer-bus messages (stored outside read cursors and materialized automatically when due).",
		inputSchema: {
			type: "object",
			required: ["action"],
			properties: {
				action: { type: "string", enum: ["create", "list", "cancel"], description: "Schedule operation" },
				id: { type: "number", description: "Scheduled message id (for cancel)" },
				to: { type: "string", description: "Recipient: session name/id, '#channel', 'host:<host>', 'last', or 'all'" },
				text: { type: "string", description: "Message body (for create)" },
				kind: { type: "string", enum: ["note", "ask", "reply", "steer"], description: "Message kind (default 'note')" },
				reply_to: { type: "number", description: "Optional message id to reply to" },
				channel: { type: "string", description: "Optional channel slug" },
				labels: { type: "object", additionalProperties: { type: "string" }, description: "Optional key-value labels" },
				data: {
					type: "object",
					description: "Optional structured JSON object payload (serialized UTF-8 <= 16 KB)",
				},
				deliver_in_seconds: { type: "number", description: "Delay in seconds (1..2592000)" },
				deliver_at: { type: "string", description: "ISO-8601 future timestamp" },
				status: {
					type: "string",
					enum: ["pending", "delivered", "cancelled", "failed", "all"],
					description: "Status filter for list (default 'pending')",
				},
				limit: { type: "number", description: "Max rows to return (default 50)" },
			},
		},
	},
	{
		name: "peer_react",
		description:
			"Add or remove a lightweight, strictly non-waking reaction (e.g. 'ack', 'eyes', 'done', 'blocked', emoji) on a peer-bus message without waking idle peers.",
		inputSchema: {
			type: "object",
			required: ["message_id", "reaction"],
			properties: {
				message_id: { type: "number", description: "Message id to react to" },
				reaction: { type: "string", description: "Reaction token or emoji (1..24 chars, no newlines/control chars)" },
				remove: { type: "boolean", description: "Set true to remove your reaction instead of adding it" },
			},
		},
	},
];

const MCP_BOOLEAN_FLAGS = new Set(["hook-managed"]);

function parseFlags(argv: string[]): Record<string, string> {
	const flags: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (!token.startsWith("--")) continue;
		const body = token.slice(2);
		const eqIdx = body.indexOf("=");
		const name = eqIdx === -1 ? body : body.slice(0, eqIdx);
		const inline = eqIdx === -1 ? undefined : body.slice(eqIdx + 1);
		if (inline !== undefined) flags[name] = inline;
		else if (MCP_BOOLEAN_FLAGS.has(name)) flags[name] = "1";
		else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) flags[name] = argv[++i]!;
		else flags[name] = "1";
	}
	return flags;
}

function sendJson(payload: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null | undefined, result: unknown): void {
	if (id === undefined) return;
	sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
	if (id === undefined) return;
	sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

export function runMcpServer(argv: string[]): Promise<number> {
	const flags = parseFlags(argv);
	if (flags.url?.trim() || (flags.path && /^postgres(ql)?:\/\//i.test(flags.path.trim()))) {
		process.stderr.write(
			"peer-bus: warning: passing a Postgres URL in argv exposes credentials to local process listings; prefer --env-file or ~/.config/peer-bus/postgres.env\n",
		);
	}
	const store = createStore({
		backend: flags.backend,
		path: flags.path,
		url: flags.url,
		envFile: flags["env-file"],
	});

	const host = localHost();
	const cwd = flags.cwd || process.env.PEER_BUS_CWD || process.env.OMP_PEER_BUS_CWD || process.cwd();
	const agent = flags.agent || process.env.PEER_BUS_AGENT || process.env.OMP_PEER_BUS_AGENT || "mcp";
	const model = flags.model || process.env.PEER_BUS_MODEL || process.env.OMP_PEER_BUS_MODEL || null;
	const hookManaged = flags["hook-managed"] === "1" || process.env.PEER_BUS_HOOK_MANAGED === "1";
	const envAgyConvId = agent === "agy" ? process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() : undefined;
	const tag = randomBytes(2).toString("hex");
	const defaultIdentity: Identity = envAgyConvId
		? agySessionIdentity(envAgyConvId, cwd, model, host)
		: {
				id:
					(process.env.PEER_BUS_SESSION_ID ?? process.env.OMP_PEER_BUS_SESSION_ID)?.trim() ||
					`${agent}:${host}:${process.pid}:${tag}`,
				name: flags.name?.trim() || `${basename(cwd) || agent}@${host}#${tag}`,
				host,
				agent,
				cwd,
				model,
				pid: process.pid,
			};

	let currentLabel: string | null = null;
	let migrated = false;
	let registerPromise: Promise<void> | null = null;
	let registered = false;
	let beatTimer: ReturnType<typeof setInterval> | null = null;
	let closing: Promise<void> | null = null;
	const leaseKeeper = new LeaseKeeper(store, { autoTimer: true });
	const sessionSigner = createSessionSigner();

	async function ensureMigrated(): Promise<void> {
		if (migrated) return;
		await store.migrate();
		migrated = true;
	}

	function ensureRegistered(): Promise<void> {
		if (registered) return Promise.resolve();
		if (registerPromise) return registerPromise;
		registerPromise = (async () => {
			await ensureMigrated();
			const envMeta = { ...detectEnvironmentMeta(cwd), pubkey: sessionSigner.pubkeyB64 };
			await store.heartbeat(defaultIdentity, { status: "idle", label: currentLabel, meta: envMeta });
			await store.initCursor("mcp", defaultIdentity.id);
			registered = true;
			beatTimer = setInterval(() => {
				void store
					.heartbeat(defaultIdentity, { label: currentLabel, meta: { ...detectEnvironmentMeta(cwd), pubkey: sessionSigner.pubkeyB64 } })
					.catch(() => {});
			}, 20_000);
			beatTimer.unref?.();
		})().catch((error) => {
			registerPromise = null;
			throw error;
		});
		return registerPromise;
	}

	async function retireFallbackIdentity(): Promise<void> {
		if (beatTimer) {
			clearInterval(beatTimer);
			beatTimer = null;
		}
		if (registered) {
			registered = false;
			registerPromise = null;
			try {
				await store.setStatus(defaultIdentity.id, "offline");
			} catch {
				// best effort
			}
		}
	}

	async function resolveCallerIdentity(): Promise<{ identity: Identity; reader: string }> {
		if (hookManaged && agent === "agy") {
			const bound = resolveActiveAgySession(cwd);
			if (bound) {
				await ensureMigrated();
				await retireFallbackIdentity();
				return { identity: bound, reader: "agy" };
			}
		}
		if (hookManaged && agent === "claude-code") {
			const bound = resolveActiveClaudeSession(cwd);
			if (bound) {
				await ensureMigrated();
				await retireFallbackIdentity();
				return { identity: bound, reader: "claude" };
			}
		}
		await ensureRegistered();
		return { identity: defaultIdentity, reader: envAgyConvId ? "agy" : "mcp" };
	}

	function shutdown(): Promise<void> {
		if (closing) return closing;
		closing = (async () => {
			leaseKeeper.stop();
			if (beatTimer) {
				clearInterval(beatTimer);
				beatTimer = null;
			}
			if (registered) {
				try {
					await store.setStatus(defaultIdentity.id, "offline");
				} catch {
					// best effort
				}
			}
			await store.close();
		})();
		return closing;
	}

	async function callTool(
		name: string,
		args: Record<string, unknown>,
	): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
		const { identity: me, reader } = await resolveCallerIdentity();
		const canAccessMessage = (row: { from_id: string; to_id: string | null }): boolean =>
			row.from_id === me.id || row.to_id === me.id || row.to_id === null;
		try {
			switch (name) {
				case "peer_sessions": {
					const limit = typeof args.limit === "number" ? args.limit : 40;
					const includeSelf = Boolean(args.include_self);
					const roleFilter = typeof args.role === "string" && args.role.trim() ? args.role.trim() : null;
					const repoFilter = typeof args.repo === "string" && args.repo.trim() ? args.repo.trim().toLowerCase() : null;
					const rows = await store.listSessions(roleFilter || repoFilter ? Math.max(limit, 100) : limit);
					let visible = includeSelf ? rows : rows.filter((r) => r.id !== me.id);
					if (roleFilter) visible = visible.filter((r) => sessionMatchesRole(r, roleFilter));
					if (repoFilter) {
						visible = visible.filter(
							(r) =>
								(r.repo && r.repo.toLowerCase().includes(repoFilter)) ||
								(r.cwd && r.cwd.toLowerCase().includes(repoFilter)),
						);
					}
					visible = visible.slice(0, limit);
					let reservationsBySession: Record<string, string[]> | undefined;
					try {
						const activeTasks = await store.listTasks({ status: "all", limit: 200 });
						const map = buildReservationsBySession(activeTasks);
						if (Object.keys(map).length > 0) reservationsBySession = map;
					} catch {
						// best effort
					}
					return {
						content: [
							{
								type: "text",
								text: budgetOutput(formatRoster(visible, me.id, { reservationsBySession }), {
									hint: "narrow with role/repo/limit",
								}),
							},
						],
					};
				}
				case "peer_send": {
					let sender = me;
					let to = String(args.to ?? "").trim();
					const text = String(args.text ?? "");
					let kind = (typeof args.kind === "string" ? args.kind : "note") as Kind;
					const replyTo = typeof args.reply_to === "number" ? args.reply_to : null;
					let channel = typeof args.channel === "string" ? args.channel : undefined;
					const labels =
						args.labels && typeof args.labels === "object" && !Array.isArray(args.labels)
							? (args.labels as Record<string, string>)
							: undefined;
					let data = args.data !== undefined ? (args.data as Record<string, unknown>) : undefined;
					if (data && isHandoffV1Data(data)) {
						data = validateHandoffV1(data) as unknown as Record<string, unknown>;
					}
					assertNoInlineSecrets({ text, data, labels }, "peer_send");
					const deliverInSeconds = typeof args.deliver_in_seconds === "number" ? args.deliver_in_seconds : undefined;
					const deliverAt = typeof args.deliver_at === "string" ? args.deliver_at : undefined;
					const preparedAttachments =
						args.attachments !== undefined
							? prepareAttachments(args.attachments as AttachmentInput[], {
									allowSymlinks: false,
									allowSensitive: false,
								})
							: undefined;
					if (replyTo !== null) {
						const original = await store.getMessage(replyTo);
						let allowed = Boolean(original && canAccessMessage(original));
						if (!allowed && original && agent === "agy" && original.to_id) {
							const localTarget = resolveLocalAgySessionById(original.to_id);
							if (localTarget) {
								sender = localTarget;
								allowed = true;
							}
						}
						if (!original || !allowed) throw new Error(`no peer-bus message #${replyTo}`);
						if (original.to_id === null) {
							// Preserve broadcast / #channel delivery unless caller explicitly targets a direct session
							const isBroadcastTo =
								!to ||
								/^(all|broadcast|\*)$/i.test(to) ||
								to.startsWith("#") ||
								/^channel:/i.test(to);
							if (isBroadcastTo) {
								const ch = channel ?? original.channel ?? null;
								to = ch ? `#${ch}` : "all";
							}
							if (!channel && original.channel) channel = original.channel;
						} else {
							to = original.from_id;
						}
						kind = "reply";
					}
					if (deliverInSeconds !== undefined || deliverAt !== undefined) {
						const sched = await store.scheduleMessage(sender, {
							to,
							kind,
							text,
							replyTo,
							channel,
							labels,
							data,
							deliverInSeconds,
							deliverAt,
							meta:
								preparedAttachments && preparedAttachments.length > 0
									? { attachments: preparedAttachments }
									: undefined,
						});
						return {
							content: [
								{ type: "text", text: `scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}` },
							],
						};
					}
					let loopGuardMeta: Record<string, unknown> | undefined;
					let loopHint: string | null = null;
					if (replyTo !== null && deliverInSeconds === undefined && deliverAt === undefined) {
						try {
							const thread = await store.getThread(replyTo);
							const chatter = analyzeThreadChatter({
								thread,
								senderId: sender.id,
								kind,
								text,
							});
							if (chatter.tripped) {
								loopGuardMeta = {
									tripped: true,
									reason: chatter.reason,
									suppressWake: chatter.suppressWake,
									hint: chatter.hint,
									pairTurns: chatter.pairTurns,
									threadCount: chatter.threadCount,
								};
								loopHint = chatter.hint;
								if (kind === "ask") kind = "note";
							}
						} catch {
							// best effort
						}
					}
					const senderTrust = inferTrustZone(sender, host);
					kind = enforceSteerTrust(kind, senderTrust);
					const injScan = scanValueForInjection({ text, data });
					const provenance = {
						trust: senderTrust,
						origin_kind: sender.agent ?? agent,
						origin_host: host,
						pubkey: sessionSigner.pubkeyB64,
						sig: sessionSigner.signMessage({ fromId: sender.id, toRef: to, kind, channel, text, data }),
						sig_verified: true,
					};
					const extraMeta: Record<string, unknown> = {
						provenance,
						...(loopGuardMeta ? { loop_guard: loopGuardMeta } : {}),
						...(injScan.flagged ? { security: { injection_flagged: true, findings: injScan.findings } } : {}),
					};
					const res = await store.send(sender, to, kind, text, {
						replyTo,
						channel,
						labels,
						data,
						attachments: preparedAttachments,
						meta: extraMeta,
					});
					const destLabel =
						res.recipients.map((r) => r.name).join(", ") ||
						(channel ? `#${channel.replace(/^#/, "")}` : "(broadcast)");
					const suffix = loopHint ? `\n[loop-guard: ${loopHint}]` : "";
					return { content: [{ type: "text", text: `#${res.id} ${kind} -> ${destLabel}${suffix}` }] };
				}
				case "peer_ask": {
					const to = String(args.to ?? "").trim();
					const text = String(args.text ?? args.question ?? "");
					const rawWait =
						typeof args.wait_seconds === "number"
							? args.wait_seconds
							: typeof args.timeout_seconds === "number"
								? args.timeout_seconds
								: 60;
					const waitSec = Math.min(300, Math.max(1, rawWait));
					assertNoInlineSecrets(text, "peer_ask");
					const senderTrust = inferTrustZone(me, host);
					const injScan = scanValueForInjection(text);
					const res = await store.send(me, to, "ask", text, {
						meta: {
							provenance: {
								trust: senderTrust,
								origin_kind: me.agent ?? agent,
								origin_host: host,
								pubkey: sessionSigner.pubkeyB64,
								sig: sessionSigner.signMessage({ fromId: me.id, toRef: to, kind: "ask", text }),
								sig_verified: true,
							},
							...(injScan.flagged ? { security: { injection_flagged: true, findings: injScan.findings } } : {}),
						},
					});
					const reply = await store.awaitReply(reader, me.id, res.id, waitSec * 1000, 1000);
					if (!reply) {
						return {
							content: [{ type: "text", text: `no reply within ${waitSec}s (question #${res.id} is still open)` }],
						};
					}
					return { content: [{ type: "text", text: formatMessage(reply, me.id) }] };
				}
				case "peer_receive": {
					const canSeeRow = (row: { from_id: string; to_id: string | null }): string | null => {
						if (canAccessMessage(row)) return me.id;
						if (agent === "agy" && row.to_id) {
							const localRecipient = resolveLocalAgySessionById(row.to_id);
							if (localRecipient) return localRecipient.id;
						}
						return null;
					};

					if (args.attachment_index !== undefined && typeof args.id !== "number") {
						throw new BusError("validation_error", "attachment_index requires message id");
					}

					if (typeof args.id === "number") {
						const row = await store.getMessage(args.id);
						const viewerId = row ? canSeeRow(row) : null;
						if (!row || !viewerId) {
							return { content: [{ type: "text", text: `no message #${args.id}` }], isError: true };
						}
						if (args.attachment_index !== undefined) {
							const idx = Number(args.attachment_index);
							if (!Number.isInteger(idx) || idx < 0) {
								throw new BusError("validation_error", "attachment_index must be a non-negative integer");
							}
							const loaded = await store.getAttachmentData(row.id, idx);
							if (!loaded) {
								return { content: [{ type: "text", text: `no attachment #${idx} on message #${row.id}` }], isError: true };
							}
							return {
								content: [{ type: "text", text: formatAttachmentPreview(loaded.meta, loaded.data, row.id, idx) }],
							};
						}
						const rxMap = await store.listReactions([row.id]);
						return { content: [{ type: "text", text: formatMessage(row, viewerId, { reactions: rxMap[row.id] }) }] };
					}

					const channel = typeof args.channel === "string" ? args.channel : undefined;
					const threadId = typeof args.thread_id === "number" ? args.thread_id : undefined;
					const labels =
						args.labels && typeof args.labels === "object" && !Array.isArray(args.labels)
							? (args.labels as Record<string, string>)
							: undefined;
					const search = typeof args.search === "string" ? args.search : undefined;
					const pinnedOnly = Boolean(args.pinned_only);
					const hasAdHocFilter = Boolean(
						channel ||
							threadId !== undefined ||
							pinnedOnly ||
							(labels && Object.keys(labels).length > 0) ||
							(search && search.trim()),
					);

					if (args.unread_only && hasAdHocFilter) {
						throw new BusError(
							"validation_error",
							"unread_only cannot be combined with ad-hoc filters (channel/thread_id/labels/search/pinned_only) because advancing the shared cursor would skip unread DMs; omit unread_only for filtered reads or set persistent channels via peer_label",
						);
					}

					if (threadId !== undefined) {
						const thread = await store.getThread(threadId);
						const visible = thread
							.map((r) => ({ row: r, viewerId: canSeeRow(r) }))
							.filter((entry): entry is { row: (typeof thread)[number]; viewerId: string } => entry.viewerId !== null);
						if (visible.length === 0) {
							return { content: [{ type: "text", text: `no thread #${threadId}` }], isError: true };
						}
						const rxMap = await store.listReactions(visible.map((v) => v.row.id));
						const rendered = visible
							.map((v) => formatMessage(v.row, v.viewerId, { reactions: rxMap[v.row.id] }))
							.join("\n\n");
						return {
							content: [
								{
									type: "text",
									text: budgetOutput(rendered, { hint: "fetch specific message with peer_receive({ id })" }),
								},
							],
						};
					}

					const limit = typeof args.limit === "number" ? args.limit : 15;
					if (args.unread_only) {
						await store.initCursor(reader, me.id);
						const rows = await store.poll(reader, me.id, limit);
						const rxMap = await store.listReactions(rows.map((r) => r.id));
						const text = rows.length
							? budgetOutput(
									rows.map((r) => formatMessage(r, me.id, { reactions: rxMap[r.id] })).join("\n\n"),
									{ hint: "fetch individual messages via peer_receive({ id })" },
								)
							: "(no unread messages)";
						return { content: [{ type: "text", text }] };
					}
					const rows = await store.recent(me.id, limit, { channel, labels, search, pinnedOnly: pinnedOnly || undefined });
					const ordered = rows.reverse();
					const rxMap = await store.listReactions(ordered.map((r) => r.id));
					const text = ordered.length
						? budgetOutput(
								ordered.map((r) => formatMessage(r, me.id, { reactions: rxMap[r.id] })).join("\n\n"),
								{ hint: "narrow with channel/labels/search/limit or fetch by id" },
							)
						: "(no traffic yet)";
					return { content: [{ type: "text", text }] };
				}
				case "peer_label": {
					const hasMessageId = args.message_id !== undefined;
					const hasLabel = args.label !== undefined;
					const hasChannels = args.channels !== undefined;
					const hasRole = args.role !== undefined;
					const hasCapabilities = args.capabilities !== undefined;
					const hasSeat = args.seat !== undefined;
					if (!hasMessageId && !hasLabel && !hasChannels && !hasRole && !hasCapabilities && !hasSeat) {
						throw new BusError("validation_error", "peer_label requires label, channels, role, capabilities, seat, or message_id");
					}
					const parts: string[] = [];
					if (hasMessageId) {
						const messageId = typeof args.message_id === "number" ? args.message_id : Number(args.message_id);
						if (!Number.isInteger(messageId) || messageId <= 0) {
							throw new BusError("validation_error", "message_id must be a positive integer");
						}
						const set: Record<string, string> | undefined =
							args.set && typeof args.set === "object" && !Array.isArray(args.set)
								? { ...(args.set as Record<string, string>) }
								: args.pin !== undefined && args.pin !== false
									? {}
									: undefined;
						const unset: string[] | undefined = Array.isArray(args.unset)
							? args.unset.map(String)
							: args.pin === false
								? []
								: undefined;
						if (args.pin !== undefined) {
							if (args.pin === false) {
								if (unset && !unset.includes(PIN_LABEL_KEY)) unset.push(PIN_LABEL_KEY);
							} else if (set) {
								set[PIN_LABEL_KEY] = typeof args.pin === "string" && args.pin.trim() ? args.pin.trim() : "true";
							}
						}
						const ifMatch =
							args.if_match && typeof args.if_match === "object" && !Array.isArray(args.if_match)
								? (args.if_match as Record<string, string | null>)
								: undefined;
						let actor = me;
						const existing = await store.getMessage(messageId);
						if (existing && !canAccessMessage(existing) && agent === "agy" && existing.to_id) {
							const localTarget = resolveLocalAgySessionById(existing.to_id);
							if (localTarget) actor = localTarget;
						}
						const updated = await store.updateMessageLabels(messageId, actor, { set, unset, ifMatch });
						const entries = Object.entries(updated.labels ?? {}).map(([k, v]) => `${k}=${v}`);
						parts.push(`#${updated.id} labels = ${entries.length > 0 ? entries.join(", ") : "(none)"}`);
					}
					if (hasLabel) {
						currentLabel = String(args.label ?? "").trim() || null;
						await store.heartbeat(me, { label: currentLabel });
						updateAgySessionLabel(me.id, currentLabel);
						updateClaudeSessionLabel(me.id, currentLabel);
						parts.push(`label = ${currentLabel ?? "(cleared)"}`);
					}
					if (hasRole || hasCapabilities || hasSeat) {
						const patch: SessionProfilePatch = {};
						if (hasRole) patch.role = args.role === null ? null : String(args.role);
						if (hasCapabilities) {
							patch.capabilities =
								args.capabilities === null
									? null
									: Array.isArray(args.capabilities)
										? args.capabilities.map(String)
										: null;
						}
						if (hasSeat) patch.seat = args.seat === null ? null : String(args.seat);
						const updated = await store.setSessionProfile(me.id, patch);
						if (hasRole) parts.push(`role = ${updated?.role ?? "(cleared)"}`);
						if (hasCapabilities) parts.push(`capabilities = ${updated?.capabilities?.join(",") ?? "(cleared)"}`);
						if (hasSeat) parts.push(`seat = ${updated?.seat ?? "(cleared)"}`);
					}
					if (hasChannels) {
						const rawCh = args.channels === null ? null : Array.isArray(args.channels) ? args.channels.map(String) : null;
						const norm = normalizeChannelList(rawCh);
						await store.setSessionChannels(me.id, norm);
						parts.push(`channels = ${norm ? norm.map((c) => `#${c}`).join(", ") : "(all)"}`);
					}
					return { content: [{ type: "text", text: `${me.name}: ${parts.join("; ")}` }] };
				}
				case "peer_tasks": {
					const action = String(args.action ?? "").trim();
					const id = typeof args.id === "number" ? args.id : undefined;
					const epoch = typeof args.epoch === "number" ? args.epoch : undefined;
					const channel = typeof args.channel === "string" ? args.channel : undefined;
					const labels =
						args.labels && typeof args.labels === "object" && !Array.isArray(args.labels)
							? (args.labels as Record<string, string>)
							: undefined;
					const leaseSeconds = typeof args.lease_seconds === "number" ? args.lease_seconds : undefined;
					const paths = Array.isArray(args.paths) ? args.paths.map(String) : undefined;
					const repo = typeof args.repo === "string" ? args.repo : paths && paths.length > 0 ? normalizeRepoKey(null, me.cwd ?? cwd) : undefined;
					const exclusive = typeof args.exclusive === "boolean" ? args.exclusive : undefined;
					const refreshLocalCache = async () => {
						try {
							syncLocalReservationCache(await store.listTasks({ status: "all", limit: 200 }));
						} catch {
							// best effort
						}
					};
					switch (action) {
						case "create": {
							const needs = Array.isArray(args.needs) ? args.needs.map(Number) : undefined;
							const titleStr = String(args.title ?? "");
							const bodyStr = typeof args.body === "string" ? args.body : undefined;
							const targetFor = typeof args.for === "string" ? args.for : null;
							assertNoInlineSecrets({ title: titleStr, body: bodyStr, labels }, "peer_tasks create");
							const task = await store.createTask(me, {
								title: titleStr,
								body: bodyStr,
								channel,
								labels,
								needs,
								for: targetFor,
								paths,
								repo,
								exclusive,
							});
							return { content: [{ type: "text", text: `created #${task.id}: ${task.title}` }] };
						}
						case "update": {
							if (id === undefined) throw new BusError("validation_error", "update requires id");
							const titleStr = typeof args.title === "string" ? args.title : undefined;
							const bodyStr = typeof args.body === "string" ? args.body : undefined;
							const needs = Array.isArray(args.needs) ? args.needs.map(Number) : undefined;
							const targetFor =
								args.pool === true
									? null
									: args.for === null
										? null
										: typeof args.for === "string"
											? args.for
											: undefined;
							assertNoInlineSecrets({ title: titleStr, body: bodyStr }, "peer_tasks update");
							const task = await store.updateTask(id, me, {
								title: titleStr,
								body: bodyStr,
								needs,
								for: targetFor,
							});
							if (task.status === "waiting_human") {
								return {
									content: [
										{
											type: "text",
											text: `held #${task.id} (waiting_human — brief edit auto-blocked for human_only review, epoch ${task.epoch}): ${task.title}`,
										},
									],
								};
							}
							return { content: [{ type: "text", text: `updated #${task.id}: ${task.title}` }] };
						}
						case "assign": {
							if (id === undefined) throw new BusError("validation_error", "assign requires id");
							const targetFor =
								args.pool === true
									? null
									: args.for === null
										? null
										: typeof args.for === "string"
											? args.for
											: undefined;
							if (targetFor === undefined) {
								throw new BusError("validation_error", "assign requires 'for' (string|null) or pool: true");
							}
							const task = await store.assignTask(id, me, { for: targetFor });
							if (targetFor === null) leaseKeeper.untrack(task.id);
							return {
								content: [
									{
										type: "text",
										text:
											targetFor === null
												? `returned #${task.id} to open pool: ${task.title}`
												: `assigned #${task.id} to ${targetFor}: ${task.title}`,
									},
								],
							};
						}
						case "reserve": {
							if (!paths || paths.length === 0) {
								throw new BusError("validation_error", "reserve requires non-empty paths[]");
							}
							assertNoInlineSecrets({ title: args.title, body: args.body, labels }, "peer_tasks reserve");
							const task = await store.reserveTask(me, {
								paths,
								repo: normalizeRepoKey(typeof args.repo === "string" ? args.repo : null, me.cwd ?? cwd),
								title: typeof args.title === "string" ? args.title : undefined,
								body: typeof args.body === "string" ? args.body : undefined,
								channel,
								labels,
								exclusive,
								leaseSeconds,
							});
							leaseKeeper.track(task.id, me, leaseSeconds);
							await refreshLocalCache();
							return {
								content: [
									{
										type: "text",
										text: `reserved #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${paths.join(", ")}`,
									},
								],
							};
						}
						case "list": {
							const status = (typeof args.status === "string" ? args.status : "all") as TaskFilterStatus;
							const limit = typeof args.limit === "number" ? args.limit : 50;
							const all = await store.listTasks({ status: "all", limit: 500 });
							const rows = await store.listTasks({ status, channel, labels, limit });
							return {
								content: [
									{
										type: "text",
										text: budgetOutput(formatTasks(rows, all), {
											hint: "narrow with status/channel/labels/limit or peer_tasks({ action: 'get', id })",
										}),
									},
								],
							};
						}
						case "get": {
							if (id === undefined) throw new BusError("validation_error", "get requires id");
							const task = await store.getTask(id);
							if (!task) throw new BusError("task_not_found", `task #${id} not found`);
							const all = await store.listTasks({ status: "all", limit: 500 });
							return { content: [{ type: "text", text: formatTaskDetail(task, all) }] };
						}
						case "claim": {
							const targetFor = typeof args.for === "string" ? args.for : undefined;
							const task = await store.claimTask(me, {
								id,
								channel,
								labels,
								leaseSeconds,
								paths,
								repo,
								exclusive,
								for: targetFor,
							});
							if (!task) return { content: [{ type: "text", text: "peer-bus: no ready task available to claim" }] };
							leaseKeeper.track(task.id, me, leaseSeconds);
							await refreshLocalCache();
							return {
								content: [
									{
										type: "text",
										text: `claimed #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`,
									},
								],
							};
						}
						case "renew": {
							if (id === undefined || epoch === undefined) {
								throw new BusError("validation_error", "renew requires id and epoch");
							}
							const task = await store.renewTask(id, epoch, me, leaseSeconds);
							leaseKeeper.track(task.id, me, leaseSeconds);
							await refreshLocalCache();
							return {
								content: [
									{ type: "text", text: `renewed #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at})` },
								],
							};
						}
						case "complete": {
							if (id === undefined || epoch === undefined) {
								throw new BusError("validation_error", "complete requires id and epoch");
							}
							const result = typeof args.result === "string" ? args.result : undefined;
							assertNoInlineSecrets(result, "peer_tasks complete");
							const task = await store.completeTask(id, epoch, me, result);
							leaseKeeper.untrack(task.id);
							await refreshLocalCache();
							return { content: [{ type: "text", text: `completed #${task.id}: ${task.title}` }] };
						}
						case "fail": {
							if (id === undefined || epoch === undefined) {
								throw new BusError("validation_error", "fail requires id and epoch");
							}
							const result = typeof args.result === "string" ? args.result : undefined;
							assertNoInlineSecrets(result, "peer_tasks fail");
							const task = await store.failTask(id, epoch, me, result);
							leaseKeeper.untrack(task.id);
							await refreshLocalCache();
							return { content: [{ type: "text", text: `failed #${task.id}: ${task.title}` }] };
						}
						case "release": {
							if (id === undefined || epoch === undefined) {
								throw new BusError("validation_error", "release requires id and epoch");
							}
							const task = await store.releaseTask(id, epoch, me);
							leaseKeeper.untrack(task.id);
							await refreshLocalCache();
							return { content: [{ type: "text", text: `released #${task.id}: ${task.title}` }] };
						}
						case "hold": {
							if (id === undefined || epoch === undefined) {
								throw new BusError("validation_error", "hold requires id and epoch");
							}
							const reason =
								typeof args.reason === "string"
									? args.reason
									: typeof args.result === "string"
										? args.result
										: "";
							const task = await store.holdTask(id, epoch, me, reason);
							return {
								content: [
									{
										type: "text",
										text: `held #${task.id} (waiting_human, epoch ${task.epoch}): ${task.title}`,
									},
								],
							};
						}
						case "approve": {
							if (resolveApprovalPolicy() === "human_only") {
								throw new BusError(
									"permission_denied",
									"task approval is restricted to CLI/human (approvalPolicy=human_only)",
								);
							}
							if (id === undefined) throw new BusError("validation_error", "approve requires id");
							const note =
								typeof args.note === "string"
									? args.note
									: typeof args.result === "string"
										? args.result
										: undefined;
							const leaseSeconds = typeof args.lease_seconds === "number" ? args.lease_seconds : undefined;
							const task = await store.approveTask(id, { id: me.id, name: me.name, agent: me.agent ?? agent }, {
								note,
								leaseSeconds,
							});
							await notifyTaskApprovalDecision(store, me, task, "approved", note);
							return {
								content: [
									{
										type: "text",
										text: `approved #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`,
									},
								],
							};
						}
						case "reject": {
							if (resolveApprovalPolicy() === "human_only") {
								throw new BusError(
									"permission_denied",
									"task rejection is restricted to CLI/human (approvalPolicy=human_only)",
								);
							}
							if (id === undefined) throw new BusError("validation_error", "reject requires id");
							const note =
								typeof args.note === "string"
									? args.note
									: typeof args.result === "string"
										? args.result
										: undefined;
							const reopen = Boolean(args.reopen);
							const task = await store.rejectTask(id, { id: me.id, name: me.name, agent: me.agent ?? agent }, {
								note,
								reopen,
							});
							await notifyTaskApprovalDecision(store, me, task, "rejected", note);
							return {
								content: [{ type: "text", text: `rejected #${task.id} (${task.status}): ${task.title}` }],
							};
						}
						case "cancel": {
							if (id === undefined) throw new BusError("validation_error", "cancel requires id");
							const task = await store.cancelTask(id, me);
							leaseKeeper.untrack(task.id);
							await refreshLocalCache();
							return { content: [{ type: "text", text: `cancelled #${task.id}: ${task.title}` }] };
						}
						case "stalled": {
							const [sessions, tasks] = await Promise.all([
								store.listSessions(200),
								store.listTasks({ status: "all", limit: 500 }),
							]);
							const report = inspectSwarmHealth(sessions, tasks);
							return { content: [{ type: "text", text: formatWatchdogReport(report) }] };
						}
						default:
							throw new BusError("validation_error", `unknown peer_tasks action '${action}'`);
					}
				}
				case "peer_schedule": {
					const action = String(args.action ?? "").trim();
					switch (action) {
						case "create": {
							let sender = me;
							let to = String(args.to ?? "").trim();
							let kind = (typeof args.kind === "string" ? args.kind : "note") as Kind;
							let channel = typeof args.channel === "string" ? args.channel : undefined;
							const replyTo = typeof args.reply_to === "number" ? args.reply_to : null;
							const labels =
								args.labels && typeof args.labels === "object" && !Array.isArray(args.labels)
									? (args.labels as Record<string, string>)
									: undefined;
							if (replyTo !== null) {
								const original = await store.getMessage(replyTo);
								let allowed = Boolean(original && canAccessMessage(original));
								if (!allowed && original && agent === "agy" && original.to_id) {
									const localTarget = resolveLocalAgySessionById(original.to_id);
									if (localTarget) {
										sender = localTarget;
										allowed = true;
									}
								}
								if (!original || !allowed) throw new BusError("validation_error", `no peer-bus message #${replyTo}`);
								if (original.to_id === null) {
									const isBroadcastTo =
										!to ||
										/^(all|broadcast|\*)$/i.test(to) ||
										to.startsWith("#") ||
										/^channel:/i.test(to);
									if (isBroadcastTo) {
										const ch = channel ?? original.channel ?? null;
										to = ch ? `#${ch}` : "all";
									}
									if (!channel && original.channel) channel = original.channel;
								} else {
									to = original.from_id;
								}
								kind = "reply";
							}
							const data = args.data !== undefined ? (args.data as Record<string, unknown>) : undefined;
							const schedText = String(args.text ?? "");
							assertNoInlineSecrets({ text: schedText, data, labels }, "peer_schedule create");
							const sched = await store.scheduleMessage(sender, {
								to,
								kind,
								text: schedText,
								replyTo,
								channel,
								labels,
								data,
								deliverInSeconds: typeof args.deliver_in_seconds === "number" ? args.deliver_in_seconds : undefined,
								deliverAt: typeof args.deliver_at === "string" ? args.deliver_at : undefined,
							});
							return {
								content: [
									{
										type: "text",
										text: `scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`,
									},
								],
							};
						}
						case "list": {
							const status = (typeof args.status === "string" ? args.status : "pending") as ScheduledStatus | "all";
							const limit = typeof args.limit === "number" ? args.limit : 50;
							const rows = await store.listScheduled({ status, visibleToId: me.id, limit });
							return { content: [{ type: "text", text: formatScheduled(rows) }] };
						}
						case "cancel": {
							const id = typeof args.id === "number" ? args.id : undefined;
							if (id === undefined) throw new BusError("validation_error", "cancel requires id");
							const row = await store.cancelScheduled(id, me);
							return { content: [{ type: "text", text: `cancelled scheduled #${row.id}` }] };
						}
						default:
							throw new BusError("validation_error", `unknown peer_schedule action '${action}'`);
					}
				}
				case "peer_react": {
					const messageId = typeof args.message_id === "number" ? args.message_id : Number(args.message_id);
					const reaction = String(args.reaction ?? "");
					const remove = Boolean(args.remove);
					if (!Number.isInteger(messageId) || messageId <= 0) {
						throw new BusError("validation_error", "peer_react requires a positive integer message_id");
					}
					const row = await store.getMessage(messageId);
					let actor = me;
					let allowed = Boolean(row && canAccessMessage(row));
					if (!allowed && row && agent === "agy" && row.to_id) {
						const localTarget = resolveLocalAgySessionById(row.to_id);
						if (localTarget) {
							actor = localTarget;
							allowed = true;
						}
					}
					if (!row || !allowed) {
						return { content: [{ type: "text", text: `no message #${messageId}` }], isError: true };
					}
					if (remove) {
						const removed = await store.removeReaction(messageId, actor.id, reaction);
						return {
							content: [
								{
									type: "text",
									text: removed
										? `removed reaction '${reaction.trim()}' from #${messageId}`
										: `no matching reaction '${reaction.trim()}' on #${messageId}`,
								},
							],
						};
					}
					const saved = await store.addReaction(messageId, actor, reaction);
					return {
						content: [
							{
								type: "text",
								text: `reacted '${saved.reaction}' on #${saved.message_id} (non-waking)`,
							},
						],
					};
				}
				default:
					return { content: [{ type: "text", text: `unknown tool '${name}'` }], isError: true };
			}
		} catch (error) {
			const text =
				error instanceof BusError
					? `[${error.code}] ${error.message}`
					: error instanceof Error
						? error.message
						: String(error);
			return {
				content: [{ type: "text", text }],
				isError: true,
			};
		}
	}

	async function handleMessage(raw: string): Promise<void> {
		let req: JsonRpcRequest;
		try {
			req = JSON.parse(raw) as JsonRpcRequest;
		} catch {
			sendError(null, -32700, "Parse error");
			return;
		}
		if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
			sendError(req?.id ?? null, -32600, "Invalid Request");
			return;
		}

		switch (req.method) {
			case "initialize": {
				if (!hookManaged) await ensureRegistered();
				const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
				const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
				sendResult(req.id, {
					protocolVersion,
					capabilities: { tools: {} },
					serverInfo: SERVER_INFO,
					instructions: SERVER_INSTRUCTIONS,
				});
				return;
			}
			case "notifications/initialized":
			case "notifications/cancelled":
				return;
			case "ping":
				sendResult(req.id, {});
				return;
			case "tools/list":
				sendResult(req.id, { tools: TOOLS });
				return;
			case "tools/call": {
				const params = req.params ?? {};
				const name = typeof params.name === "string" ? params.name : "";
				const args =
					params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
						? (params.arguments as Record<string, unknown>)
						: {};
				const result = await callTool(name, args);
				sendResult(req.id, result);
				return;
			}
			default:
				sendError(req.id, -32601, `Method not found: ${req.method}`);
		}
	}

	return new Promise<number>((resolve) => {
		const done = () => {
			void shutdown().finally(() => resolve(0));
		};
		process.stdin.setEncoding("utf8");
		process.stdin.on(
			"data",
			lineSplitter((line) => {
				void handleMessage(line);
			}),
		);
		process.stdin.on("end", done);
		process.once("SIGINT", done);
		process.once("SIGTERM", done);
	});
}
