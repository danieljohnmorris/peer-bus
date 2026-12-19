/**
 * Core request/push/pump engine for the peer-bus daemon.
 * Separated from process/socket/lock lifecycle in `src/daemon.ts` so every
 * wire handler, push filter, and tick invariant can be unit-tested in-process.
 */
import type { Socket } from "node:net";
import { formatAttachmentPreview } from "./attachments.ts";
import { formatMessage, formatRoster, formatScheduled, formatTaskDetail, formatTasks } from "./format.ts";
import { LeaseKeeper } from "./lease-keeper.ts";
import {
	REQUEST_CHARS,
	encode,
	excerpt,
	type BeatMessage,
	type DaemonHello,
	type DaemonReply,
	type FromDaemon,
	type HelloMessage,
	type LabelMsgRequest,
	type PeerPush,
	type ReactRequest,
	type ScheduleRequest,
	type SessionIdentity,
	type TasksRequest,
	type ToDaemon,
	type WireMessage,
} from "./protocol.ts";
import {
	BusError,
	channelMatchesSubscription,
	normalizeChannelList,
	notifyTaskApprovalDecision,
	resolveApprovalPolicy,
	type BusStore,
	type Identity,
	type MessageRow,
} from "./store/index.ts";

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
}

export interface DaemonEngineOptions {
	reader?: string;
	log?: (message: string) => void;
}

const PUSH_MEMORY = 500;
const PUSH_SESSIONS = 64;

export function createDaemonEngine(bus: BusStore, options: DaemonEngineOptions = {}) {
	const READER = options.reader ?? "daemon";
	const log = options.log ?? (() => {});
	const attached = new Map<string, AttachedSession>();
	const delivered = new Map<string, Set<number>>();
	const leaseKeeper = new LeaseKeeper(bus);
	let lastEvent = Date.now();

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
		const conn: AttachedSession = {
			socket,
			session: message.session,
			label: message.label?.trim() || null,
			status: "idle",
			activity: null,
			channels: null,
			delivering: true,
		};
		attached.set(message.session.id, conn);
		lastEvent = Date.now();
		try {
			await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label });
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
		const me = { id: conn.session.id, name: conn.session.name };
		if (message.deliverInSeconds !== undefined || message.deliverAt !== undefined) {
			if (message.replyTo !== undefined) {
				const orig = await bus.getMessage(message.replyTo);
				const ok = orig && (orig.from_id === me.id || orig.to_id === me.id || orig.to_id === null);
				if (!ok) throw new BusError("validation_error", `no peer-bus message #${message.replyTo}`);
			}
			const sched = await bus.scheduleMessage(me, {
				to: message.to,
				kind: message.kind,
				text: message.text,
				replyTo: message.replyTo,
				channel: message.channel,
				labels: message.labels,
				data: message.data,
				deliverInSeconds: message.deliverInSeconds,
				deliverAt: message.deliverAt,
				meta: message.attachments && message.attachments.length > 0 ? { attachments: message.attachments } : undefined,
			});
			return {
				t: "reply",
				n: message.n,
				ok: true,
				scheduled: sched,
				text: `scheduled #${sched.id} ${sched.kind} -> ${sched.to_ref} at ${sched.deliver_at}`,
			};
		}
		const result = await bus.send(me, message.to, message.kind, message.text, {
			replyTo: message.replyTo,
			channel: message.channel,
			labels: message.labels,
			data: message.data,
			attachments: message.attachments,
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
		return { t: "reply", n: message.n, ok: true, messageId: result.id, text: `#${result.id} ${message.kind} -> ${names}` };
	}

	async function handleSchedule(conn: AttachedSession, message: ScheduleRequest): Promise<DaemonReply> {
		const me = { id: conn.session.id, name: conn.session.name };
		switch (message.action) {
			case "create": {
				if (message.replyTo !== undefined) {
					const orig = await bus.getMessage(message.replyTo);
					const ok = orig && (orig.from_id === me.id || orig.to_id === me.id || orig.to_id === null);
					if (!ok) throw new BusError("validation_error", `no peer-bus message #${message.replyTo}`);
				}
				const sched = await bus.scheduleMessage(me, {
					to: message.to ?? "",
					kind: message.kind ?? "note",
					text: message.text ?? "",
					replyTo: message.replyTo,
					channel: message.channel,
					labels: message.labels,
					data: message.data,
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
				text: thread.map((row) => formatMessage(row, conn.session.id, { reactions: rxMap[row.id] })).join("\n\n"),
				message: thread[thread.length - 1] ? wireMessage(thread[thread.length - 1]!) : undefined,
			};
		}
		const rows = await bus.recent(conn.session.id, message.limit ?? 15, {
			channel: message.channel,
			labels: message.labels,
			search: message.search,
		});
		if (rows.length === 0) return { t: "reply", n: message.n, ok: true, text: "peer-bus: no traffic yet" };
		const ordered = rows.reverse();
		const rxMap = await bus.listReactions(ordered.map((r) => r.id));
		return {
			t: "reply",
			n: message.n,
			ok: true,
			text: ordered.map((row) => formatMessage(row, conn.session.id, { reactions: rxMap[row.id] })).join("\n\n"),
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
		const updated = await bus.updateMessageLabels(message.messageId, me, {
			set: message.set,
			unset: message.unset,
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

	async function handleSessions(conn: AttachedSession, message: ToDaemon & { t: "sessions" }): Promise<DaemonReply> {
		const rows = await bus.listSessions(message.limit ?? 40);
		const visible = message.includeSelf ? rows : rows.filter((row) => row.id !== conn.session.id);
		return {
			t: "reply",
			n: message.n,
			ok: true,
			text: formatRoster(visible, conn.session.id),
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
			})),
		};
	}

	async function handleTasks(conn: AttachedSession, message: TasksRequest): Promise<DaemonReply> {
		const me = { id: conn.session.id, name: conn.session.name };
		switch (message.action) {
			case "create": {
				const task = await bus.createTask(me, {
					title: message.title ?? "",
					body: message.body,
					channel: message.channel,
					labels: message.labels,
					needs: message.needs,
				});
				return { t: "reply", n: message.n, ok: true, task, text: `created #${task.id}: ${task.title}` };
			}
			case "list": {
				const all = await bus.listTasks({ status: "all", limit: 500 });
				const rows = await bus.listTasks({
					status: message.status ?? "all",
					channel: message.channel,
					labels: message.labels,
					limit: message.limit ?? 50,
				});
				return { t: "reply", n: message.n, ok: true, tasks: rows, text: formatTasks(rows, all) };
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
				});
				if (!task) {
					return { t: "reply", n: message.n, ok: true, text: "peer-bus: no ready task available to claim" };
				}
				leaseKeeper.track(task.id, me, message.leaseSeconds);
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
				const task = await bus.completeTask(message.id, message.epoch, me, message.result);
				leaseKeeper.untrack(task.id);
				return { t: "reply", n: message.n, ok: true, task, text: `completed #${task.id}: ${task.title}` };
			}
			case "fail": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "fail requires id and epoch");
				}
				const task = await bus.failTask(message.id, message.epoch, me, message.result);
				leaseKeeper.untrack(task.id);
				return { t: "reply", n: message.n, ok: true, task, text: `failed #${task.id}: ${task.title}` };
			}
			case "release": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "release requires id and epoch");
				}
				const task = await bus.releaseTask(message.id, message.epoch, me);
				leaseKeeper.untrack(task.id);
				return { t: "reply", n: message.n, ok: true, task, text: `released #${task.id}: ${task.title}` };
			}
			case "hold": {
				if (message.id === undefined || message.epoch === undefined) {
					throw new BusError("validation_error", "hold requires id and epoch");
				}
				const task = await bus.holdTask(message.id, message.epoch, me, message.reason ?? message.result ?? "");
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
				const decider = { id: conn.session.id, name: conn.session.name, agent: conn.session.agent ?? "omp" };
				const task = await bus.approveTask(message.id, decider, {
					note: message.note ?? message.result,
					leaseSeconds: message.leaseSeconds,
				});
				const notified = await notifyTaskApprovalDecision(bus, decider, task, "approved", message.note ?? message.result);
				if (notified && notified.to_id) {
					const local = attached.get(notified.to_id);
					if (local) push(local, notified);
				}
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
				const decider = { id: conn.session.id, name: conn.session.name, agent: conn.session.agent ?? "omp" };
				const task = await bus.rejectTask(message.id, decider, {
					note: message.note ?? message.result,
					reopen: message.reopen,
				});
				const notified = await notifyTaskApprovalDecision(bus, decider, task, "rejected", message.note ?? message.result);
				if (notified && notified.to_id) {
					const local = attached.get(notified.to_id);
					if (local) push(local, notified);
				}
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
		lastEvent = Date.now();
		if (labelChanged || statusChanged) {
			await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label, activity: conn.activity });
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
			await bus.heartbeat(identity(conn), { status: conn.status, label: conn.label, activity: conn.activity });
		}
		await leaseKeeper.tick();
	}

	function detach(conn: AttachedSession | null, socket: Socket | DaemonSocketLike): void {
		if (conn && attached.get(conn.session.id)?.socket === socket) {
			attached.delete(conn.session.id);
			leaseKeeper.untrackOwner(conn.session.id);
			void bus.setStatus(conn.session.id, "offline");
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
