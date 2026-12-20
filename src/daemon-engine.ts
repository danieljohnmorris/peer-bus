/**
 * Core request/push/pump engine for the peer-bus daemon.
 * Separated from process/socket/lock lifecycle in `src/daemon.ts` so every
 * wire handler, push filter, and tick invariant can be unit-tested in-process.
 */
import type { Socket } from "node:net";
import { formatAttachmentPreview } from "./attachments.ts";
import { budgetOutput, detectEnvironmentMeta } from "./context.ts";
import { formatMessage, formatRoster, formatScheduled, formatTaskDetail, formatTasks } from "./format.ts";
import { LeaseKeeper } from "./lease-keeper.ts";
import {
	REQUEST_CHARS,
	STATE_DIR,
	encode,
	excerpt,
	type BeatMessage,
	type DaemonHello,
	type DaemonReply,
	type FromDaemon,
	type HelloMessage,
	type LabelMsgRequest,
	type PeerPush,
	type ProfileRequest,
	type ReactRequest,
	type ScheduleRequest,
	type SessionIdentity,
	type TasksRequest,
	type ToDaemon,
	type WireMessage,
} from "./protocol.ts";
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
	isWakeSuppressed,
	scanValueForInjection,
	type SessionSigner,
} from "./security.ts";
import {
	BusError,
	channelMatchesSubscription,
	localHost,
	normalizeChannelList,
	notifyTaskApprovalDecision,
	resolveApprovalPolicy,
	sessionMatchesRole,
	type BusStore,
	type Identity,
	type Kind,
	type MessageRow,
	type SessionProfilePatch,
} from "./store/index.ts";
import {
	analyzeThreadChatter,
	formatWatchdogReport,
	inspectSwarmHealth,
	isHandoffV1Data,
	PIN_LABEL_KEY,
	validateHandoffV1,
} from "./swarm.ts";

export interface DaemonSocketLike {
	write(chunk: string): unknown;
	destroy(): unknown;
	end(): unknown;
}

export interface AttachedSession {
	socket: DaemonSocketLike;
	session: SessionIdentity;
	label: string | null;
	status: string;
	activity: string | null;
	channels: string[] | null;
	delivering: boolean;
	signer: SessionSigner;
	meta: Record<string, unknown>;
}

export interface DaemonEngineOptions {
	reader?: string;
	log?: (message: string) => void;
	stateDir?: string;
}

const PUSH_MEMORY = 500;
const PUSH_SESSIONS = 64;

export function createDaemonEngine(bus: BusStore, options: DaemonEngineOptions = {}) {
	const READER = options.reader ?? "daemon";
	const log = options.log ?? (() => {});
	const stateDir = options.stateDir ?? STATE_DIR;
	const host = localHost();
	const attached = new Map<string, AttachedSession>();
	const delivered = new Map<string, Set<number>>();
	const leaseKeeper = new LeaseKeeper(bus);
	let lastEvent = Date.now();
	let lastReservationSyncAt = 0;

	async function refreshLocalReservationCache(force = false): Promise<void> {
		const now = Date.now();
		if (!force && now - lastReservationSyncAt < 10_000) return;
		lastReservationSyncAt = now;
		try {
			syncLocalReservationCache(await bus.listTasks({ status: "all", limit: 200 }), stateDir, now);
		} catch {
			// best effort
		}
	}

	function identity(conn: AttachedSession): Identity {
		return {
			id: conn.session.id,
			name: conn.session.name,
			host: conn.session.host,
			agent: conn.session.agent ?? null,
			cwd: conn.session.cwd ?? null,
			model: conn.session.model ?? null,
			pid: conn.session.pid ?? null,
		};
	}

	function remember(sessionId: string, id: number): void {
		let seen = delivered.get(sessionId);
		if (seen) delivered.delete(sessionId);
		else seen = new Set<number>();
		delivered.set(sessionId, seen);
		seen.add(id);
		while (seen.size > PUSH_MEMORY) {
			const oldest = seen.values().next().value;
			if (oldest === undefined) break;
			seen.delete(oldest);
		}
		while (delivered.size > PUSH_SESSIONS) {
			const oldest = delivered.keys().next().value;
			if (oldest === undefined) break;
			delivered.delete(oldest);
		}
	}

	function push(conn: AttachedSession, row: MessageRow): void {
		if (!conn.delivering) return;
		const request = row.kind === "ask" || row.kind === "steer";
		const clipped = excerpt(row.text, request ? REQUEST_CHARS : undefined);
		const prov = row.meta?.provenance as { trust?: string; sig_verified?: boolean } | undefined;
		const sec = row.meta?.security as { findings?: string[] } | undefined;
		const suppressWake = isWakeSuppressed(row);
		const payload: PeerPush = {
			t: "msg",
			id: row.id,
			kind: row.kind,
			from_id: row.from_id,
			to_id: row.to_id,
			from_name: row.from_name,
			ts: row.ts,
			reply_to: row.reply_to,
			channel: row.channel ?? null,
			thread_id: row.thread_id ?? null,
			labels: row.labels ?? {},
			...(prov?.trust ? { trust: prov.trust } : {}),
			...(prov?.sig_verified ? { sig: "verified" } : {}),
			...(sec?.findings?.length ? { injection_findings: sec.findings } : {}),
			...(suppressWake ? { suppress_wake: true } : {}),
			excerpt: clipped.text,
			more: clipped.more,
		};
		conn.socket.write(encode(payload));
		remember(conn.session.id, row.id);
	}

	function wireMessage(row: MessageRow): WireMessage {
		const rawData = row.meta?.data;
		const data =
			rawData && typeof rawData === "object" && !Array.isArray(rawData)
				? (rawData as Record<string, unknown>)
				: undefined;
		return {
			id: row.id,
			ts: row.ts,
			kind: row.kind,
			from_id: row.from_id,
			from_name: row.from_name,
			to_id: row.to_id,
			reply_to: row.reply_to,
			channel: row.channel ?? null,
			thread_id: row.thread_id ?? null,
			labels: row.labels ?? {},
			...(data !== undefined ? { data } : {}),
			text: row.text,
		};
	}

	function requireSession(conn: AttachedSession | null): AttachedSession {
		if (!conn) throw new Error("peer-bus: session not registered on the bus daemon");
		return conn;
	}

	async function handleHello(socket: DaemonSocketLike, message: HelloMessage): Promise<DaemonHello> {
		const previous = attached.get(message.session.id);
		if (previous && previous.socket !== socket) previous.socket.destroy();
		const signer = previous?.signer ?? createSessionSigner();
		const envMeta = detectEnvironmentMeta(message.session.cwd);
		const mergedMeta: Record<string, unknown> = {
			...envMeta,
			...(message.meta ?? {}),
			pubkey: signer.pubkeyB64,
		};
		const conn: AttachedSession = {
			socket,
			session: message.session,
			label: message.label?.trim() || null,
			status: "idle",
			activity: null,
			channels: null,
			delivering: true,
			signer,
			meta: mergedMeta,
		};
		attached.set(message.session.id, conn);
		lastEvent = Date.now();
		try {
			await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label, meta: conn.meta });
			await bus.initCursor(READER, message.session.id);
		} catch (error) {
			if (attached.get(message.session.id) === conn) attached.delete(message.session.id);
			const text = error instanceof Error ? error.message : String(error);
			log(`hello ${conn.session.name} failed: ${text}`);
			return { t: "hello", ok: false, error: text, close: true };
		}
		log(`hello ${conn.session.name} (${attached.size} attached)`);
		return { t: "hello", ok: true };
	}

	async function handleSend(conn: AttachedSession, message: ToDaemon & { t: "send" }): Promise<DaemonReply> {
		const me = identity(conn);
		let data = message.data;
		if (data && isHandoffV1Data(data)) {
			data = validateHandoffV1(data) as unknown as Record<string, unknown>;
		}
		assertNoInlineSecrets({ text: message.text, data, labels: message.labels }, "peer_send");
		const senderTrust = inferTrustZone(me, host);
		let kind: Kind = enforceSteerTrust(message.kind, senderTrust);
		const injScan = scanValueForInjection({ text: message.text, data });

		if (message.deliverInSeconds !== undefined || message.deliverAt !== undefined) {
			if (message.replyTo !== undefined) {
				const orig = await bus.getMessage(message.replyTo);
				const ok = orig && (orig.from_id === me.id || orig.to_id === me.id || orig.to_id === null);
				if (!ok) throw new BusError("validation_error", `no peer-bus message #${message.replyTo}`);
			}
			const provenance = {
				trust: senderTrust,
				origin_kind: me.agent ?? "omp",
				origin_host: host,
				pubkey: conn.signer.pubkeyB64,
				sig: conn.signer.signMessage({
					fromId: me.id,
					toRef: message.to,
					kind,
					channel: message.channel,
					text: message.text,
					data,
				}),
				sig_verified: true,
			};
			const sched = await bus.scheduleMessage(me, {
				to: message.to,
				kind,
				text: message.text,
				replyTo: message.replyTo,
				channel: message.channel,
				labels: message.labels,
				data,
				deliverInSeconds: message.deliverInSeconds,
				deliverAt: message.deliverAt,
				meta: {
					provenance,
					...(injScan.flagged ? { security: { injection_flagged: true, findings: injScan.findings } } : {}),
					...(message.attachments && message.attachments.length > 0 ? { attachments: message.attachments } : {}),
				},
			});
			return {
				t: "reply",
				n: message.n,
				ok: true,
				scheduled: sched,
				text: `scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`,
			};
		}

		let loopGuardMeta: Record<string, unknown> | undefined;
		let loopHint: string | null = null;
		if (message.replyTo !== undefined) {
			try {
				const thread = await bus.getThread(message.replyTo);
				const chatter = analyzeThreadChatter({
					thread,
					senderId: me.id,
					kind,
					text: message.text,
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

		const provenance = {
			trust: senderTrust,
			origin_kind: me.agent ?? "omp",
			origin_host: host,
			pubkey: conn.signer.pubkeyB64,
			sig: conn.signer.signMessage({
				fromId: me.id,
				toRef: message.to,
				kind,
				channel: message.channel,
				text: message.text,
				data,
			}),
			sig_verified: true,
		};
		const extraMeta: Record<string, unknown> = {
			provenance,
			...(loopGuardMeta ? { loop_guard: loopGuardMeta } : {}),
			...(injScan.flagged ? { security: { injection_flagged: true, findings: injScan.findings } } : {}),
		};
		const result = await bus.send(me, message.to, kind, message.text, {
			replyTo: message.replyTo,
			channel: message.channel,
			labels: message.labels,
			data,
			attachments: message.attachments,
			meta: extraMeta,
		});
		const row = await bus.getMessage(result.id);
		for (const recipient of result.recipients) {
			const local = attached.get(recipient.id);
			if (!local || !row) continue;
			if (row.to_id === null && !channelMatchesSubscription(row.channel, local.channels)) continue;
			push(local, row);
		}
		const names =
			result.recipients.map((recipient) => recipient.name).join(", ") ||
			(row?.channel ? `#${row.channel}` : "(broadcast)");
		const suffix = loopHint ? `\n[loop-guard: ${loopHint}]` : "";
		return {
			t: "reply",
			n: message.n,
			ok: true,
			messageId: result.id,
			text: `#${result.id} ${kind} -> ${names}${suffix}`,
		};
	}

	async function handleSchedule(conn: AttachedSession, message: ScheduleRequest): Promise<DaemonReply> {
		const me = identity(conn);
		switch (message.action) {
			case "create": {
				let data = message.data;
				if (data && isHandoffV1Data(data)) {
					data = validateHandoffV1(data) as unknown as Record<string, unknown>;
				}
				const schedText = message.text ?? "";
				assertNoInlineSecrets({ text: schedText, data, labels: message.labels }, "peer_schedule create");
				const senderTrust = inferTrustZone(me, host);
				const kind = enforceSteerTrust(message.kind ?? "note", senderTrust);
				if (message.replyTo !== undefined) {
					const orig = await bus.getMessage(message.replyTo);
					const ok = orig && (orig.from_id === me.id || orig.to_id === me.id || orig.to_id === null);
					if (!ok) throw new BusError("validation_error", `no peer-bus message #${message.replyTo}`);
				}
				const sched = await bus.scheduleMessage(me, {
					to: message.to ?? "",
					kind,
					text: schedText,
					replyTo: message.replyTo,
					channel: message.channel,
					labels: message.labels,
					data,
					deliverInSeconds: message.deliverInSeconds,
					deliverAt: message.deliverAt,
				});
				return {
					t: "reply",
					n: message.n,
					ok: true,
					scheduled: sched,
					text: `scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`,
				};
			}
			case "list": {
				const rows = await bus.listScheduled({
					status: message.status ?? "pending",
					visibleToId: me.id,
					limit: message.limit ?? 50,
				});
				return { t: "reply", n: message.n, ok: true, scheduledList: rows, text: formatScheduled(rows) };
			}
			case "cancel": {
				if (message.id === undefined) throw new BusError("validation_error", "cancel requires id");
				const row = await bus.cancelScheduled(message.id, me);
				return { t: "reply", n: message.n, ok: true, scheduled: row, text: `cancelled scheduled #${row.id}` };
			}
		}
	}

	async function handleInbox(conn: AttachedSession, message: ToDaemon & { t: "inbox" }): Promise<DaemonReply> {
		const canAccess = (row: MessageRow) =>
			row.from_id === conn.session.id || row.to_id === conn.session.id || row.to_id === null;

		if (message.msgId !== undefined) {
			const row = await bus.getMessage(message.msgId);
			if (!row || !canAccess(row)) {
				return { t: "reply", n: message.n, ok: false, error: `no peer-bus message #${message.msgId}` };
			}
			if (message.attachmentIndex !== undefined) {
				const loaded = await bus.getAttachmentData(row.id, message.attachmentIndex);
				if (!loaded) {
					return {
						t: "reply",
						n: message.n,
						ok: false,
						error: `no attachment #${message.attachmentIndex} on message #${row.id}`,
					};
				}
				return {
					t: "reply",
					n: message.n,
					ok: true,
					text: formatAttachmentPreview(loaded.meta, loaded.data, row.id, message.attachmentIndex),
					message: wireMessage(row),
				};
			}
			const rxMap = await bus.listReactions([row.id]);
			return {
				t: "reply",
				n: message.n,
				ok: true,
				body: row.text,
				text: formatMessage(row, conn.session.id, { reactions: rxMap[row.id] }),
				message: wireMessage(row),
			};
		}
		if (message.threadId !== undefined) {
			const thread = (await bus.getThread(message.threadId)).filter(canAccess);
			if (thread.length === 0) {
				return { t: "reply", n: message.n, ok: false, error: `no peer-bus thread #${message.threadId}` };
			}
			const rxMap = await bus.listReactions(thread.map((r) => r.id));
			return {
				t: "reply",
				n: message.n,
				ok: true,
				text: budgetOutput(
					thread.map((row) => formatMessage(row, conn.session.id, { reactions: rxMap[row.id] })).join("\n\n"),
					{ hint: "fetch individual messages via peer_receive({ id })" },
				),
				message: thread[thread.length - 1] ? wireMessage(thread[thread.length - 1]!) : undefined,
			};
		}
		const rows = await bus.recent(conn.session.id, message.limit ?? 15, {
			channel: message.channel,
			labels: message.labels,
			search: message.search,
			pinnedOnly: message.pinnedOnly || undefined,
		});
		if (rows.length === 0) {
			return {
				t: "reply",
				n: message.n,
				ok: true,
				text: message.pinnedOnly ? "peer-bus: no pinned blackboard notes" : "peer-bus: no traffic yet",
			};
		}
		const ordered = rows.reverse();
		const rxMap = await bus.listReactions(ordered.map((r) => r.id));
		return {
			t: "reply",
			n: message.n,
			ok: true,
			text: budgetOutput(
				ordered.map((row) => formatMessage(row, conn.session.id, { reactions: rxMap[row.id] })).join("\n\n"),
				{ hint: "narrow with channel/labels/search/limit or fetch by id" },
			),
			message: ordered[ordered.length - 1] ? wireMessage(ordered[ordered.length - 1]!) : undefined,
		};
	}

	async function handleReact(conn: AttachedSession, message: ReactRequest): Promise<DaemonReply> {
		const me = { id: conn.session.id, name: conn.session.name };
		const row = await bus.getMessage(message.messageId);
		const canAccess = row && (row.from_id === me.id || row.to_id === me.id || row.to_id === null);
		if (!canAccess) {
			return { t: "reply", n: message.n, ok: false, error: `no peer-bus message #${message.messageId}` };
		}
		if (message.remove) {
			const removed = await bus.removeReaction(message.messageId, me.id, message.reaction);
			return {
				t: "reply",
				n: message.n,
				ok: true,
				removed,
				text: removed
					? `removed reaction '${message.reaction.trim()}' from #${message.messageId}`
					: `no matching reaction '${message.reaction.trim()}' on #${message.messageId}`,
			};
		}
		const reaction = await bus.addReaction(message.messageId, me, message.reaction);
		return {
			t: "reply",
			n: message.n,
			ok: true,
			reaction,
			text: `reacted '${reaction.reaction}' on #${reaction.message_id} (non-waking)`,
		};
	}

	async function handleLabelMsg(conn: AttachedSession, message: LabelMsgRequest): Promise<DaemonReply> {
		const me = { id: conn.session.id, name: conn.session.name };
		const set: Record<string, string> | undefined =
			message.set ? { ...message.set } : message.pin !== undefined && message.pin !== false ? {} : undefined;
		const unset: string[] | undefined = message.unset
			? [...message.unset]
			: message.pin === false
				? []
				: undefined;
		if (message.pin !== undefined) {
			if (message.pin === false) {
				if (unset && !unset.includes(PIN_LABEL_KEY)) unset.push(PIN_LABEL_KEY);
			} else if (set) {
				set[PIN_LABEL_KEY] =
					typeof message.pin === "string" && message.pin.trim() ? message.pin.trim() : "true";
			}
		}
		const updated = await bus.updateMessageLabels(message.messageId, me, {
			set,
			unset,
			ifMatch: message.ifMatch,
		});
		const entries = Object.entries(updated.labels ?? {}).map(([k, v]) => `${k}=${v}`);
		return {
			t: "reply",
			n: message.n,
			ok: true,
			message: wireMessage(updated),
			text: `updated labels on #${updated.id}: ${entries.length > 0 ? entries.join(", ") : "(none)"}`,
		};
	}

	async function handleProfile(conn: AttachedSession, message: ProfileRequest): Promise<DaemonReply> {
		const patch: SessionProfilePatch = {};
		if (message.roleSet) patch.role = message.role ?? null;
		if (message.capabilitiesSet) patch.capabilities = message.capabilities ?? null;
		if (message.seatSet) patch.seat = message.seat ?? null;
		const updated = await bus.setSessionProfile(conn.session.id, patch);
		if (updated && updated.channels !== undefined && message.seatSet) {
			conn.channels = updated.channels ?? null;
		}
		const parts: string[] = [];
		if (message.roleSet) parts.push(`role = ${updated?.role ?? "(cleared)"}`);
		if (message.capabilitiesSet) parts.push(`capabilities = ${updated?.capabilities?.join(",") ?? "(cleared)"}`);
		if (message.seatSet) parts.push(`seat = ${updated?.seat ?? "(cleared)"}`);
		return {
			t: "reply",
			n: message.n,
			ok: true,
			profile: {
				role: updated?.role ?? null,
				capabilities: updated?.capabilities ?? null,
				seat: updated?.seat ?? null,
				channels: updated?.channels ?? null,
			},
			text: parts.join("; ") || `${conn.session.name}: profile updated`,
		};
	}

	async function handleSessions(conn: AttachedSession, message: ToDaemon & { t: "sessions" }): Promise<DaemonReply> {
		const limit = message.limit ?? 40;
		const roleFilter = message.role?.trim() || null;
		const repoFilter = message.repo?.trim().toLowerCase() || null;
		const rows = await bus.listSessions(roleFilter || repoFilter ? Math.max(limit, 100) : limit);
		let visible = message.includeSelf ? rows : rows.filter((row) => row.id !== conn.session.id);
		if (roleFilter) visible = visible.filter((row) => sessionMatchesRole(row, roleFilter));
		if (repoFilter) {
			visible = visible.filter(
				(row) =>
					(row.repo && row.repo.toLowerCase().includes(repoFilter)) ||
					(row.cwd && row.cwd.toLowerCase().includes(repoFilter)),
			);
		}
		visible = visible.slice(0, limit);
		let reservationsBySession: Record<string, string[]> | undefined;
		try {
			const activeTasks = await bus.listTasks({ status: "all", limit: 200 });
			const map = buildReservationsBySession(activeTasks);
			if (Object.keys(map).length > 0) reservationsBySession = map;
		} catch {
			// best effort
		}
		return {
			t: "reply",
			n: message.n,
			ok: true,
			text: budgetOutput(formatRoster(visible, conn.session.id, { reservationsBySession }), {
				hint: "narrow with role/repo/limit",
			}),
			rows: visible.map((row) => ({
				id: row.id,
				name: row.name,
				host: row.host,
				agent: row.agent,
				model: row.model,
				status: row.status,
				label: row.label,
				activity: row.activity,
				age_seconds: row.age_seconds,
				role: row.role ?? null,
				capabilities: row.capabilities ?? null,
				seat: row.seat ?? null,
				repo: row.repo ?? null,
				branch: row.branch ?? null,
				rex_block: row.rex_block ?? null,
			})),
		};
	}

	async function handleTasks(conn: AttachedSession, message: TasksRequest): Promise<DaemonReply> {
		const me = identity(conn);
		const repo =
			message.repo ??
			(message.paths && message.paths.length > 0 ? normalizeRepoKey(null, conn.session.cwd ?? process.cwd()) : undefined);
		switch (message.action) {
			case "create": {
				assertNoInlineSecrets({ title: message.title, body: message.body, labels: message.labels }, "peer_tasks create");
				const task = await bus.createTask(me, {
					title: message.title ?? "",
					body: message.body,
					channel: message.channel,
					labels: message.labels,
					needs: message.needs,
					...(message.forTargetSet ? { for: message.forTarget ?? null } : {}),
					paths: message.paths,
					repo,
					exclusive: message.exclusive,
				});
				return { t: "reply", n: message.n, ok: true, task, text: `created #${task.id}: ${task.title}` };
			}
			case "reserve": {
				if (!message.paths || message.paths.length === 0) {
					throw new BusError("validation_error", "reserve requires non-empty paths[]");
				}
				assertNoInlineSecrets({ title: message.title, body: message.body, labels: message.labels }, "peer_tasks reserve");
				const task = await bus.reserveTask(me, {
					paths: message.paths,
					repo: normalizeRepoKey(message.repo ?? null, conn.session.cwd ?? process.cwd()),
					title: message.title,
					body: message.body,
					channel: message.channel,
					labels: message.labels,
					exclusive: message.exclusive,
					leaseSeconds: message.leaseSeconds,
				});
				leaseKeeper.track(task.id, me, message.leaseSeconds);
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `reserved #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${message.paths.join(", ")}`,
				};
			}
			case "update": {
				if (message.id === undefined) throw new BusError("validation_error", "update requires id");
				assertNoInlineSecrets({ title: message.title, body: message.body }, "peer_tasks update");
				const task = await bus.updateTask(message.id, me, {
					title: message.title,
					body: message.body,
					...(message.needsSet ? { needs: message.needs ?? [] } : {}),
					...(message.forTargetSet ? { for: message.forTarget ?? null } : {}),
				});
				await refreshLocalReservationCache(true);
				if (task.status === "waiting_human") {
					return {
						t: "reply",
						n: message.n,
						ok: true,
						task,
						text: `held #${task.id} (waiting_human — brief edit auto-blocked for human_only review, epoch ${task.epoch}): ${task.title}`,
					};
				}
				return { t: "reply", n: message.n, ok: true, task, text: `updated #${task.id}: ${task.title}` };
			}
			case "assign": {
				if (message.id === undefined) throw new BusError("validation_error", "assign requires id");
				if (!message.forTargetSet) {
					throw new BusError("validation_error", "assign requires 'for' (string|null) or pool: true");
				}
				const targetFor = message.forTarget ?? null;
				const task = await bus.assignTask(message.id, me, { for: targetFor });
				if (targetFor === null) leaseKeeper.untrack(task.id);
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text:
						targetFor === null
							? `returned #${task.id} to open pool: ${task.title}`
							: `assigned #${task.id} to ${targetFor}: ${task.title}`,
				};
			}
			case "stalled": {
				const [sessions, tasks] = await Promise.all([
					bus.listSessions(200),
					bus.listTasks({ status: "all", limit: 500 }),
				]);
				const report = inspectSwarmHealth(sessions, tasks, {
					staleReadyMinutes: message.staleReadyMinutes,
				});
				return { t: "reply", n: message.n, ok: true, text: formatWatchdogReport(report) };
			}
			case "list": {
				const all = await bus.listTasks({ status: "all", limit: 500 });
				const rows = await bus.listTasks({
					status: message.status ?? "all",
					channel: message.channel,
					labels: message.labels,
					limit: message.limit ?? 50,
				});
				return {
					t: "reply",
					n: message.n,
					ok: true,
					tasks: rows,
					text: budgetOutput(formatTasks(rows, all), {
						hint: "narrow with status/channel/labels/limit or peer_tasks({ action: 'get', id })",
					}),
				};
			}
			case "get": {
				const task = await bus.getTask(message.id ?? 0);
				if (!task) throw new BusError("task_not_found", `task #${message.id} not found`);
				const all = await bus.listTasks({ status: "all", limit: 500 });
				return { t: "reply", n: message.n, ok: true, task, text: formatTaskDetail(task, all) };
			}
			case "claim": {
				const task = await bus.claimTask(me, {
					id: message.id,
					channel: message.channel,
					labels: message.labels,
					leaseSeconds: message.leaseSeconds,
					paths: message.paths,
					repo,
					exclusive: message.exclusive,
				});
				if (!task) {
					return { t: "reply", n: message.n, ok: true, text: "peer-bus: no ready task available to claim" };
				}
				leaseKeeper.track(task.id, me, message.leaseSeconds);
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `claimed #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`,
				};
			}
			case "renew": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "renew requires id and epoch");
				}
				const task = await bus.renewTask(message.id, message.epoch, me, message.leaseSeconds);
				leaseKeeper.track(task.id, me, message.leaseSeconds);
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `renewed #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at})`,
				};
			}
			case "complete": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "complete requires id and epoch");
				}
				assertNoInlineSecrets(message.result, "peer_tasks complete");
				const task = await bus.completeTask(message.id, message.epoch, me, message.result);
				leaseKeeper.untrack(task.id);
				await refreshLocalReservationCache(true);
				return { t: "reply", n: message.n, ok: true, task, text: `completed #${task.id}: ${task.title}` };
			}
			case "fail": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "fail requires id and epoch");
				}
				assertNoInlineSecrets(message.result, "peer_tasks fail");
				const task = await bus.failTask(message.id, message.epoch, me, message.result);
				leaseKeeper.untrack(task.id);
				await refreshLocalReservationCache(true);
				return { t: "reply", n: message.n, ok: true, task, text: `failed #${task.id}: ${task.title}` };
			}
			case "release": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "release requires id and epoch");
				}
				const task = await bus.releaseTask(message.id, message.epoch, me);
				leaseKeeper.untrack(task.id);
				await refreshLocalReservationCache(true);
				return { t: "reply", n: message.n, ok: true, task, text: `released #${task.id}: ${task.title}` };
			}
			case "hold": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "hold requires id and epoch");
				}
				const reason = message.reason ?? message.result ?? "";
				assertNoInlineSecrets(reason, "peer_tasks hold");
				const task = await bus.holdTask(message.id, message.epoch, me, reason);
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `held #${task.id} (waiting_human, epoch ${task.epoch}): ${task.title}`,
				};
			}
			case "approve": {
				if (resolveApprovalPolicy() === "human_only") {
					throw new BusError(
						"permission_denied",
						"task approval is restricted to CLI/human (approvalPolicy=human_only)",
					);
				}
				if (message.id === undefined) throw new BusError("validation_error", "approve requires id");
				const note = message.note ?? message.result;
				assertNoInlineSecrets(note, "peer_tasks approve");
				const decider = { id: conn.session.id, name: conn.session.name, agent: conn.session.agent ?? "omp" };
				const task = await bus.approveTask(message.id, decider, {
					note,
					leaseSeconds: message.leaseSeconds,
				});
				const notified = await notifyTaskApprovalDecision(bus, decider, task, "approved", note);
				if (notified && notified.to_id) {
					const local = attached.get(notified.to_id);
					if (local) push(local, notified);
				}
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `approved #${task.id} (epoch ${task.epoch}, lease until ${task.lease_expires_at}): ${task.title}`,
				};
			}
			case "reject": {
				if (resolveApprovalPolicy() === "human_only") {
					throw new BusError(
						"permission_denied",
						"task rejection is restricted to CLI/human (approvalPolicy=human_only)",
					);
				}
				if (message.id === undefined) throw new BusError("validation_error", "reject requires id");
				const note = message.note ?? message.result;
				assertNoInlineSecrets(note, "peer_tasks reject");
				const decider = { id: conn.session.id, name: conn.session.name, agent: conn.session.agent ?? "omp" };
				const task = await bus.rejectTask(message.id, decider, {
					note,
					reopen: message.reopen,
				});
				const notified = await notifyTaskApprovalDecision(bus, decider, task, "rejected", note);
				if (notified && notified.to_id) {
					const local = attached.get(notified.to_id);
					if (local) push(local, notified);
				}
				await refreshLocalReservationCache(true);
				return {
					t: "reply",
					n: message.n,
					ok: true,
					task,
					text: `rejected #${task.id} (${task.status}): ${task.title}`,
				};
			}
			case "cancel": {
				if (message.id === undefined) throw new BusError("validation_error", "cancel requires id");
				const task = await bus.cancelTask(message.id, me);
				leaseKeeper.untrack(task.id);
				await refreshLocalReservationCache(true);
				return { t: "reply", n: message.n, ok: true, task, text: `cancelled #${task.id}: ${task.title}` };
			}
		}
	}

	async function handleBeat(conn: AttachedSession, message: BeatMessage): Promise<void> {
		const nextLabel = message.label !== undefined ? (message.label?.trim() || null) : conn.label;
		const nextStatus = message.status ?? conn.status;
		const labelChanged = nextLabel !== conn.label;
		const statusChanged = nextStatus !== conn.status;
		conn.label = nextLabel;
		conn.status = nextStatus;
		conn.activity = message.activity ?? null;
		conn.meta = {
			...conn.meta,
			...detectEnvironmentMeta(conn.session.cwd),
			...(message.meta ?? {}),
			pubkey: conn.signer.pubkeyB64,
		};
		lastEvent = Date.now();
		if (labelChanged || statusChanged) {
			await bus.heartbeat(identity(conn), {
				status: conn.status,
				label: conn.label,
				activity: conn.activity,
				meta: conn.meta,
			});
		}
		if (message.channelsSet) {
			conn.channels = normalizeChannelList(message.channels ?? null);
			await bus.setSessionChannels(conn.session.id, conn.channels);
		}
	}

	async function handleMessage(
		socket: DaemonSocketLike,
		conn: AttachedSession | null,
		message: ToDaemon,
	): Promise<{ conn: AttachedSession | null; out?: FromDaemon; close?: boolean }> {
		switch (message.t) {
			case "hello": {
				const hello = await handleHello(socket, message);
				return { conn: attached.get(message.session.id) ?? null, out: hello, close: hello.close === true };
			}
			case "beat":
				await handleBeat(requireSession(conn), message);
				return { conn };
			case "watch": {
				const session = requireSession(conn);
				session.delivering = message.enabled;
				return {
					conn,
					out: {
						t: "reply",
						n: message.n,
						ok: true,
						text: message.enabled ? "peer-bus: receiving" : "peer-bus: muted (messages queue on the bus)",
					},
				};
			}
			case "send":
				return { conn, out: await handleSend(requireSession(conn), message) };
			case "label_msg":
				return { conn, out: await handleLabelMsg(requireSession(conn), message) };
			case "profile":
				return { conn, out: await handleProfile(requireSession(conn), message) };
			case "inbox":
				return { conn, out: await handleInbox(requireSession(conn), message) };
			case "sessions":
				return { conn, out: await handleSessions(requireSession(conn), message) };
			case "tasks":
				return { conn, out: await handleTasks(requireSession(conn), message) };
			case "schedule":
				return { conn, out: await handleSchedule(requireSession(conn), message) };
			case "react":
				return { conn, out: await handleReact(requireSession(conn), message) };
		}
	}

	async function dispatchFrame(
		socket: DaemonSocketLike,
		conn: AttachedSession | null,
		message: ToDaemon,
	): Promise<{ conn: AttachedSession | null; close?: boolean }> {
		try {
			const handled = await handleMessage(socket, conn, message);
			if (handled.out) socket.write(encode(handled.out));
			if (handled.close) socket.end();
			return { conn: handled.conn, close: handled.close };
		} catch (error) {
			const n = "n" in message ? message.n : 0;
			const text = error instanceof Error ? error.message : String(error);
			const errorCode = error instanceof BusError ? error.code : undefined;
			socket.write(encode({ t: "reply", n, ok: false, error: text, ...(errorCode ? { errorCode } : {}) }));
			if (!conn) socket.end();
			return { conn };
		}
	}

	async function pump(): Promise<void> {
		if (attached.size === 0) return;
		// Materialize due scheduled messages ONCE per poll tick (avoids N+1 transactions on Neon).
		await bus.materializeDue();
		for (const [id, conn] of attached) {
			if (!conn.delivering) continue;
			const rows = await bus.poll(READER, id, 25, { materialize: false });
			const seen = delivered.get(id);
			for (const row of rows) {
				if (seen?.has(row.id)) continue;
				push(conn, row);
			}
		}
	}

	async function publishRegistry(): Promise<void> {
		for (const conn of attached.values()) {
			await bus.heartbeat(identity(conn), {
				status: conn.status,
				label: conn.label,
				activity: conn.activity,
				meta: { ...conn.meta, ...detectEnvironmentMeta(conn.session.cwd), pubkey: conn.signer.pubkeyB64 },
			});
		}
		await leaseKeeper.tick();
		await refreshLocalReservationCache(false);
	}

	function detach(conn: AttachedSession | null, socket: Socket | DaemonSocketLike): void {
		if (conn && attached.get(conn.session.id)?.socket === socket) {
			attached.delete(conn.session.id);
			leaseKeeper.untrackOwner(conn.session.id);
			void bus.setStatus(conn.session.id, "offline").catch(() => {});
			log(`bye ${conn.session.name} (${attached.size} attached)`);
		}
	}

	return {
		attached,
		delivered,
		leaseKeeper,
		getLastEvent: () => lastEvent,
		dispatchFrame,
		handleMessage,
		pump,
		publishRegistry,
		detach,
	};
}
