/**
 * Swarm coordination intelligence for peer-bus:
 *
 * 1. `handoff/v1` typed agent-to-agent handoff packets (schema-compatible with
 *    `sig-dsl-kit/schemas/handoff.v1.schema.json`) + low-token dual renderer.
 * 2. Shared CAS Blackboard pins (`labels.pin` protection & filtering).
 * 3. Anti-chatter loop circuit-breaker (pair cap, thread cap, polite-ack detector —
 *    grounded in Grok Bot group-chat lessons & `chappe` attention budgets).
 * 4. Swarm Stall Watchdog & "Decisions Needed" brief (detects dead-owner claims,
 *    waiting_human queues, idle unclaimed ready tasks, and deadlocked DAG chains).
 */
import {
	extractNodeTelemetry,
	extractOffloadSpec,
	isNodeEligibleToClaim,
	matchesPlacementConstraints,
	type NodeTelemetryV1,
} from "./node-spec.ts";
import {
	BusError,
	extractTaskApproval,
	isLeaseActive,
	taskEffectiveState,
	type Kind,
	type MessageRow,
	type SessionRow,
	type TaskRow,
} from "./store/types.ts";

// ── 1. Typed Handoff Packets (`handoff/v1`, sig-dsl-kit compatible) ──────────

export type HandoffStatus = "in_progress" | "blocked" | "ready_for_review" | "done" | "failed";
export type HandoffFactStatus = "active" | "superseded" | "refuted";
export type HandoffDecisionStatus = "accepted" | "rejected" | "superseded" | "deferred";
export type HandoffSeverity = "low" | "medium" | "high" | "critical";
export type HandoffFileAction = "read" | "created" | "modified" | "deleted" | "keep";
export type HandoffCheckOutcome = "pass" | "fail" | "skip" | "pending";

export interface HandoffV1Packet {
	schema: "handoff/v1";
	id: string;
	version: number;
	comment?: string;
	task: {
		id: string;
		title: string;
		from_agent: string;
		to_agent: string;
		next_action: string;
	};
	status: HandoffStatus;
	facts: Array<{
		key: string;
		value: string | number | boolean;
		status?: HandoffFactStatus;
		supersedes?: string;
	}>;
	decisions: Array<{
		id: string;
		summary: string;
		status: HandoffDecisionStatus;
		rationale?: string;
	}>;
	blockers: Array<{
		id: string;
		summary: string;
		severity: HandoffSeverity;
		owner?: string;
		resolved?: boolean;
	}>;
	files: Array<{
		path: string;
		action: HandoffFileAction;
		digest?: string;
	}>;
	checks: Array<{
		name: string;
		outcome: HandoffCheckOutcome;
		detail?: string;
	}>;
}

const VALID_HANDOFF_STATUSES = new Set<HandoffStatus>(["in_progress", "blocked", "ready_for_review", "done", "failed"]);
const VALID_FACT_STATUSES = new Set<HandoffFactStatus>(["active", "superseded", "refuted"]);
const VALID_DECISION_STATUSES = new Set<HandoffDecisionStatus>(["accepted", "rejected", "superseded", "deferred"]);
const VALID_SEVERITIES = new Set<HandoffSeverity>(["low", "medium", "high", "critical"]);
const VALID_FILE_ACTIONS = new Set<HandoffFileAction>(["read", "created", "modified", "deleted", "keep"]);
const VALID_CHECK_OUTCOMES = new Set<HandoffCheckOutcome>(["pass", "fail", "skip", "pending"]);

export function isHandoffV1Data(data: unknown): data is HandoffV1Packet {
	return Boolean(
		data &&
			typeof data === "object" &&
			!Array.isArray(data) &&
			(data as Record<string, unknown>).schema === "handoff/v1",
	);
}

/**
 * Validate a `handoff/v1` packet (schema + semantic invariants matching `sig-dsl-kit`).
 * Throws `BusError("validation_error", ...)` with actionable guidance on any violation.
 */
export function validateHandoffV1(raw: unknown): HandoffV1Packet {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new BusError("validation_error", "handoff/v1 payload must be an object");
	}
	const p = raw as Record<string, unknown>;
	if (p.schema !== "handoff/v1") {
		throw new BusError("validation_error", "handoff packet schema must be 'handoff/v1'");
	}
	if (typeof p.id !== "string" || !/^[a-z][a-z0-9_-]{1,63}$/.test(p.id)) {
		throw new BusError("validation_error", "handoff/v1 id must match /^[a-z][a-z0-9_-]{1,63}$/");
	}
	if (typeof p.version !== "number" || !Number.isInteger(p.version) || p.version < 1 || p.version > 10_000) {
		throw new BusError("validation_error", "handoff/v1 version must be an integer 1..10000");
	}
	if (!p.task || typeof p.task !== "object" || Array.isArray(p.task)) {
		throw new BusError("validation_error", "handoff/v1 requires task object { id, title, from_agent, to_agent, next_action }");
	}
	const task = p.task as Record<string, unknown>;
	for (const k of ["id", "title", "from_agent", "to_agent", "next_action"] as const) {
		if (typeof task[k] !== "string" || !task[k].trim()) {
			throw new BusError("validation_error", `handoff/v1 task.${k} must be a non-empty string`);
		}
	}
	if (typeof p.status !== "string" || !VALID_HANDOFF_STATUSES.has(p.status as HandoffStatus)) {
		throw new BusError("validation_error", `handoff/v1 invalid status '${String(p.status)}'`);
	}
	const status = p.status as HandoffStatus;

	if (!Array.isArray(p.facts) || p.facts.length < 1 || p.facts.length > 32) {
		throw new BusError("validation_error", "handoff/v1 requires 1..32 facts");
	}
	const factByKey = new Map<string, { status: HandoffFactStatus }>();
	for (const f of p.facts as Array<Record<string, unknown>>) {
		if (!f || typeof f !== "object" || typeof f.key !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(f.key)) {
			throw new BusError("validation_error", "handoff/v1 fact.key must match /^[a-z][a-z0-9_.-]{0,63}$/");
		}
		if (factByKey.has(f.key)) {
			throw new BusError("validation_error", `handoff/v1 duplicate fact key '${f.key}'`);
		}
		if (!["string", "number", "boolean"].includes(typeof f.value)) {
			throw new BusError("validation_error", `handoff/v1 fact '${f.key}' value must be string|number|boolean`);
		}
		const fs = (f.status ?? "active") as HandoffFactStatus;
		if (!VALID_FACT_STATUSES.has(fs)) {
			throw new BusError("validation_error", `handoff/v1 fact '${f.key}' invalid status '${String(f.status)}'`);
		}
		factByKey.set(f.key, { status: fs });
	}
	for (const f of p.facts as Array<Record<string, unknown>>) {
		if (typeof f.supersedes === "string") {
			const target = factByKey.get(f.supersedes);
			if (!target || target.status !== "superseded") {
				throw new BusError(
					"validation_error",
					`handoff/v1 fact '${String(f.key)}' supersedes '${f.supersedes}' which must exist with status='superseded'`,
				);
			}
		}
	}

	const decisions = Array.isArray(p.decisions) ? (p.decisions as Array<Record<string, unknown>>) : [];
	if (decisions.length > 16) throw new BusError("validation_error", "handoff/v1 allows at most 16 decisions");
	for (const d of decisions) {
		if (
			!d ||
			typeof d.id !== "string" ||
			typeof d.summary !== "string" ||
			!VALID_DECISION_STATUSES.has(d.status as HandoffDecisionStatus)
		) {
			throw new BusError("validation_error", "handoff/v1 decision requires id, summary, and valid status");
		}
	}

	const blockers = Array.isArray(p.blockers) ? (p.blockers as Array<Record<string, unknown>>) : [];
	if (blockers.length > 16) throw new BusError("validation_error", "handoff/v1 allows at most 16 blockers");
	let unresolvedBlockers = 0;
	for (const b of blockers) {
		if (
			!b ||
			typeof b.id !== "string" ||
			typeof b.summary !== "string" ||
			!VALID_SEVERITIES.has(b.severity as HandoffSeverity)
		) {
			throw new BusError("validation_error", "handoff/v1 blocker requires id, summary, and valid severity");
		}
		if (b.resolved !== true) unresolvedBlockers++;
	}

	const files = Array.isArray(p.files) ? (p.files as Array<Record<string, unknown>>) : [];
	if (files.length > 32) throw new BusError("validation_error", "handoff/v1 allows at most 32 files");
	for (const f of files) {
		if (
			!f ||
			typeof f.path !== "string" ||
			!f.path.trim() ||
			f.path.startsWith("/") ||
			f.path.split("/").includes("..") ||
			!VALID_FILE_ACTIONS.has(f.action as HandoffFileAction)
		) {
			throw new BusError("validation_error", `handoff/v1 invalid file entry '${String(f?.path)}'`);
		}
	}

	const checks = Array.isArray(p.checks) ? (p.checks as Array<Record<string, unknown>>) : [];
	if (checks.length > 16) throw new BusError("validation_error", "handoff/v1 allows at most 16 checks");
	let failedChecks = 0;
	for (const c of checks) {
		if (!c || typeof c.name !== "string" || !VALID_CHECK_OUTCOMES.has(c.outcome as HandoffCheckOutcome)) {
			throw new BusError("validation_error", "handoff/v1 check requires name and valid outcome");
		}
		if (c.outcome === "fail") failedChecks++;
	}

	// Semantic invariants (matching sig-dsl-kit):
	if (status === "blocked" && unresolvedBlockers === 0) {
		throw new BusError("validation_error", "handoff/v1 status='blocked' requires at least 1 unresolved blocker");
	}
	if (status === "done" && (unresolvedBlockers > 0 || failedChecks > 0)) {
		throw new BusError("validation_error", "handoff/v1 status='done' forbids unresolved blockers and failed checks");
	}

	return {
		schema: "handoff/v1",
		id: p.id,
		version: p.version,
		...(typeof p.comment === "string" && p.comment.trim() ? { comment: p.comment.trim() } : {}),
		task: {
			id: String(task.id).trim(),
			title: String(task.title).trim(),
			from_agent: String(task.from_agent).trim(),
			to_agent: String(task.to_agent).trim(),
			next_action: String(task.next_action).trim(),
		},
		status,
		facts: p.facts as HandoffV1Packet["facts"],
		decisions: decisions as HandoffV1Packet["decisions"],
		blockers: blockers as HandoffV1Packet["blockers"],
		files: files as HandoffV1Packet["files"],
		checks: checks as HandoffV1Packet["checks"],
	};
}

/**
 * Deterministic, low-token dual-projection of `handoff/v1` separating active vs. refuted/superseded facts
 * (mirroring `sig-dsl-kit` render-human which reduced receiver reasoning tokens 2.3x with 0/3 misreads).
 */
export function renderHandoffV1Compact(packet: HandoffV1Packet): string {
	const lines: string[] = [
		`  [handoff/v1 ${packet.id}@v${packet.version} status=${packet.status} task=${packet.task.id}: ${packet.task.title}]`,
		`  next_action (${packet.task.from_agent} -> ${packet.task.to_agent}): ${packet.task.next_action}`,
	];
	const activeFacts = packet.facts.filter((f) => (f.status ?? "active") === "active");
	const retiredFacts = packet.facts.filter((f) => f.status === "superseded" || f.status === "refuted");
	if (activeFacts.length > 0) {
		lines.push(`  facts(active): ${activeFacts.map((f) => `${f.key}=${JSON.stringify(f.value)}`).join("; ")}`);
	}
	if (retiredFacts.length > 0) {
		lines.push(
			`  facts(do-not-use): ${retiredFacts.map((f) => `${f.key}[${f.status}]=${JSON.stringify(f.value)}`).join("; ")}`,
		);
	}
	if (packet.decisions.length > 0) {
		lines.push(`  decisions: ${packet.decisions.map((d) => `${d.id}[${d.status}]: ${d.summary}`).join("; ")}`);
	}
	const openBlockers = packet.blockers.filter((b) => b.resolved !== true);
	if (openBlockers.length > 0) {
		lines.push(`  blockers(open): ${openBlockers.map((b) => `${b.id}[${b.severity}]: ${b.summary}`).join("; ")}`);
	}
	if (packet.files.length > 0) {
		lines.push(`  files: ${packet.files.map((f) => `${f.action}:${f.path}`).join(", ")}`);
	}
	if (packet.checks.length > 0) {
		lines.push(`  checks: ${packet.checks.map((c) => `${c.name}=${c.outcome}`).join(", ")}`);
	}
	return lines.join("\n");
}

// ── 2. Shared CAS Blackboard Pins ────────────────────────────────────────────

export const PIN_LABEL_KEY = "pin";

export function isMessagePinned(row: { labels?: Record<string, string> | null }): boolean {
	const val = row.labels?.[PIN_LABEL_KEY];
	return typeof val === "string" && val.trim().length > 0 && val.trim().toLowerCase() !== "false";
}

// ── 3. Anti-Chatter Loop Circuit-Breaker ─────────────────────────────────────

export interface ChatterAnalysis {
	tripped: boolean;
	reason: "pair_cap" | "thread_cap" | "polite_noop" | null;
	suppressWake: boolean;
	hint: string | null;
	pairTurns: number;
	threadCount: number;
}

const POLITE_NOOP_RE =
	/^(?:thanks?(?:\s+you|\s+a\s+lot|\s+so\s+much)?|got\s+it|sounds\s+good|looks\s+good|lgtm|ok(?:ay)?|roger|copy\s+that|ack(?:nowledged)?|will\s+do|noted|understood|makes\s+sense|awesome|great|perfect|cool|cheers)[.!,\s]*$/i;

export function isPoliteNoopText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 48 || trimmed.includes("?") || trimmed.includes("`")) return false;
	return POLITE_NOOP_RE.test(trimmed);
}

/**
 * Evaluate thread chatter budgets before sending a reply (inspired by Grok Bots group-chat
 * deprecation + `chappe`'s hard turn budgets). Never drops messages — instead marks
 * `meta.loop_guard` and suppresses wakeups so two peers cannot burn tokens in a thank-you loop.
 */
export function analyzeThreadChatter(options: {
	thread: readonly MessageRow[];
	senderId: string;
	kind: Kind;
	text: string;
	nowMs?: number;
	pairCap?: number;
	threadCap?: number;
	windowMs?: number;
}): ChatterAnalysis {
	const pairCap = Math.max(
		2,
		options.pairCap ?? Number(process.env.PEER_BUS_PAIR_THREAD_CAP ?? 4),
	);
	const threadCap = Math.max(
		4,
		options.threadCap ?? Number(process.env.PEER_BUS_THREAD_CAP ?? 12),
	);
	const windowMs = options.windowMs ?? 10 * 60 * 1000;
	const nowMs = options.nowMs ?? Date.now();
	const thread = options.thread;

	// Count messages since the last human_supervisor message in this thread
	let sinceHumanStart = 0;
	for (let i = thread.length - 1; i >= 0; i--) {
		const prov = thread[i]?.meta?.provenance as { trust?: string } | undefined;
		if (prov?.trust === "human_supervisor" || thread[i]?.from_id?.startsWith("cli:") || thread[i]?.from_id === "ui:supervisor") {
			sinceHumanStart = i + 1;
			break;
		}
	}
	const recentThread = thread.slice(sinceHumanStart);
	const threadCount = recentThread.length + 1;

	// Detect consecutive alternating ping-pong between the same 2 participants within `windowMs`
	const lastMsg = recentThread[recentThread.length - 1];
	let pairTurns = 1;
	if (lastMsg && lastMsg.from_id !== options.senderId) {
		const pair = new Set([options.senderId, lastMsg.from_id]);
		for (let i = recentThread.length - 1; i >= 0; i--) {
			const m = recentThread[i]!;
			const mTs = Date.parse(m.ts);
			if (Number.isFinite(mTs) && nowMs - mTs > windowMs) break;
			if (!pair.has(m.from_id)) break;
			pairTurns++;
		}
	}

	if (options.kind !== "steer" && thread.length > 0 && isPoliteNoopText(options.text)) {
		return {
			tripped: true,
			reason: "polite_noop",
			suppressWake: true,
			hint: "Polite ack detected: wake suppressed. Prefer peer_react(message_id, 'ack') to save peer turns.",
			pairTurns,
			threadCount,
		};
	}

	if (options.kind !== "steer" && threadCount > threadCap) {
		return {
			tripped: true,
			reason: "thread_cap",
			suppressWake: true,
			hint: `Thread exceeded ${threadCap} agent turns without human input: wake suppressed. Summarize into a pinned blackboard note or hold a task for human review.`,
			pairTurns,
			threadCount,
		};
	}

	if (options.kind !== "steer" && pairTurns > pairCap) {
		return {
			tripped: true,
			reason: "pair_cap",
			suppressWake: true,
			hint: `Pair ping-pong exceeded ${pairCap} rapid turns: wake suppressed. Use peer_react or a handoff/v1 packet to converge.`,
			pairTurns,
			threadCount,
		};
	}

	return {
		tripped: false,
		reason: null,
		suppressWake: false,
		hint: null,
		pairTurns,
		threadCount,
	};
}

// ── 4. Swarm Stall Watchdog & "Decisions Needed" Brief ───────────────────────

export interface StalledTaskItem {
	task_id: number;
	title: string;
	channel: string | null;
	category: "decisions_needed" | "orphaned_claim" | "idle_ready" | "deadlocked_dependency";
	detail: string;
	age_seconds: number;
	owner: string | null;
}

export interface SaturatedNodeItem {
	node_id: string;
	name: string;
	host: string;
	slots_busy: number;
	slots_max: number;
	load_ratio: number;
	max_load_ratio: number;
	mem_free_mb: number;
	min_free_mem_mb: number;
	reason: string;
}

export interface UnservicedOffloadItem {
	task_id: number;
	title: string;
	channel: string | null;
	mode: string;
	detail: string;
	age_seconds: number;
}

export interface WatchdogNodesSummary {
	online_nodes: number;
	eligible_nodes: number;
	draining_nodes: number;
	saturated: boolean;
	saturated_nodes: SaturatedNodeItem[];
	unserviced_offloads: UnservicedOffloadItem[];
}

export interface SwarmWatchdogReport {
	generated_at: string;
	live_sessions: number;
	idle_sessions: number;
	decisions_needed: StalledTaskItem[];
	orphaned_claims: StalledTaskItem[];
	idle_ready: StalledTaskItem[];
	deadlocked_dependencies: StalledTaskItem[];
	nodes: WatchdogNodesSummary;
}

export function inspectSwarmHealth(
	sessions: readonly SessionRow[],
	tasks: readonly TaskRow[],
	options: { nowMs?: number; staleReadyMinutes?: number; staleHoldMinutes?: number } = {},
): SwarmWatchdogReport {
	const nowMs = options.nowMs ?? Date.now();
	const staleReadySec = Math.max(60, (options.staleReadyMinutes ?? 10) * 60);
	const staleHoldSec = Math.max(0, (options.staleHoldMinutes ?? 0) * 60);
	const liveIds = new Set(sessions.map((s) => s.id));
	const idleSessions = sessions.filter((s) => s.status === "idle");
	const byId = new Map(tasks.map((t) => [t.id, t]));

	// Analyze online worker nodes (`sessions.meta.node` schema === "node/v1")
	const onlineNodeEntries: Array<{ session: SessionRow; telemetry: NodeTelemetryV1; caps: string[] }> = [];
	for (const s of sessions) {
		if (s.status === "offline") continue;
		const tel = extractNodeTelemetry(s);
		if (!tel) continue;
		const caps = Array.isArray(s.capabilities)
			? s.capabilities
			: Array.isArray(s.meta?.capabilities)
				? (s.meta.capabilities as unknown[]).filter((c): c is string => typeof c === "string")
				: [];
		onlineNodeEntries.push({ session: s, telemetry: tel, caps });
	}
	const drainingNodes = onlineNodeEntries.filter((n) => n.telemetry.draining);
	const nonDrainingNodes = onlineNodeEntries.filter((n) => !n.telemetry.draining);
	const eligibleNodes = nonDrainingNodes.filter((n) => isNodeEligibleToClaim(n.telemetry));
	const saturated_nodes: SaturatedNodeItem[] = [];
	for (const { session, telemetry } of nonDrainingNodes) {
		if (isNodeEligibleToClaim(telemetry)) continue;
		const reasons: string[] = [];
		if (telemetry.slots_busy >= telemetry.slots_max) {
			reasons.push(`slots ${telemetry.slots_busy}/${telemetry.slots_max}`);
		}
		if (telemetry.load_ratio > telemetry.max_load_ratio) {
			reasons.push(`load ${telemetry.load_ratio.toFixed(2)} > ${telemetry.max_load_ratio.toFixed(2)}`);
		}
		if (telemetry.mem_free_mb < telemetry.min_free_mem_mb) {
			reasons.push(`free RAM ${telemetry.mem_free_mb}MB < ${telemetry.min_free_mem_mb}MB`);
		}
		saturated_nodes.push({
			node_id: session.id,
			name: session.name,
			host: session.host,
			slots_busy: telemetry.slots_busy,
			slots_max: telemetry.slots_max,
			load_ratio: telemetry.load_ratio,
			max_load_ratio: telemetry.max_load_ratio,
			mem_free_mb: telemetry.mem_free_mb,
			min_free_mem_mb: telemetry.min_free_mem_mb,
			reason: reasons.join(", ") || "ineligible",
		});
	}

	const decisions_needed: StalledTaskItem[] = [];
	const orphaned_claims: StalledTaskItem[] = [];
	const idle_ready: StalledTaskItem[] = [];
	const deadlocked_dependencies: StalledTaskItem[] = [];
	const unserviced_offloads: UnservicedOffloadItem[] = [];

	for (const task of tasks) {
		const eff = taskEffectiveState(task, byId, nowMs);
		const updatedMs = Date.parse(task.updated_at);
		const ageSec = Number.isFinite(updatedMs) ? Math.max(0, Math.floor((nowMs - updatedMs) / 1000)) : 0;

		if (eff === "waiting_human") {
			if (ageSec >= staleHoldSec) {
				const approval = extractTaskApproval(task.meta);
				decisions_needed.push({
					task_id: task.id,
					title: task.title,
					channel: task.channel,
					category: "decisions_needed",
					detail: approval?.prompt ?? "Awaiting human decision",
					age_seconds: ageSec,
					owner: task.claimed_by_name ?? task.claimed_by_id,
				});
			}
			continue;
		}

		if (task.status === "claimed") {
			const leaseAlive = isLeaseActive(task, nowMs);
			const ownerAlive = Boolean(task.claimed_by_id && liveIds.has(task.claimed_by_id));
			if (!leaseAlive) {
				orphaned_claims.push({
					task_id: task.id,
					title: task.title,
					channel: task.channel,
					category: "orphaned_claim",
					detail: `lease expired (${task.lease_expires_at ?? "unknown"}) — reclaimable immediately`,
					age_seconds: ageSec,
					owner: task.claimed_by_name ?? task.claimed_by_id,
				});
			} else if (!ownerAlive) {
				orphaned_claims.push({
					task_id: task.id,
					title: task.title,
					channel: task.channel,
					category: "orphaned_claim",
					detail: `owner ${task.claimed_by_name ?? task.claimed_by_id} is offline/gone while lease runs until ${task.lease_expires_at}`,
					age_seconds: ageSec,
					owner: task.claimed_by_name ?? task.claimed_by_id,
				});
			}
			continue;
		}

		if (eff === "ready") {
			const offloadSpec = extractOffloadSpec(task);
			if (offloadSpec) {
				const matchingNode = nonDrainingNodes.find(({ session, telemetry, caps }) => {
					if (!telemetry.allow_modes.includes(offloadSpec.mode)) return false;
					if (
						offloadSpec.mode === "agent" &&
						(!offloadSpec.harness || !telemetry.allow_agents.includes(offloadSpec.harness))
					) {
						return false;
					}
					return matchesPlacementConstraints(offloadSpec, telemetry, caps, session.host).ok;
				});
				if (!matchingNode) {
					const reqs = [
						offloadSpec.require_host ? `host=${offloadSpec.require_host}` : null,
						offloadSpec.require_os ? `os=${offloadSpec.require_os}` : null,
						offloadSpec.require_arch ? `arch=${offloadSpec.require_arch}` : null,
						offloadSpec.require_caps?.length ? `caps=${offloadSpec.require_caps.join(",")}` : null,
						offloadSpec.mode === "agent" && offloadSpec.harness ? `agent=${offloadSpec.harness}` : null,
						typeof offloadSpec.min_free_mem_mb === "number" ? `mem>=${offloadSpec.min_free_mem_mb}MB` : null,
					].filter(Boolean);
					unserviced_offloads.push({
						task_id: task.id,
						title: task.title,
						channel: task.channel,
						mode: offloadSpec.mode,
						detail:
							nonDrainingNodes.length === 0
								? "0 online non-draining worker nodes available"
								: `no online non-draining node matches [${reqs.join(", ") || offloadSpec.mode}]`,
						age_seconds: ageSec,
					});
				}
			} else if (ageSec >= staleReadySec && idleSessions.length > 0) {
				idle_ready.push({
					task_id: task.id,
					title: task.title,
					channel: task.channel,
					category: "idle_ready",
					detail: `ready unclaimed for ${Math.round(ageSec / 60)}m while ${idleSessions.length} idle peer(s) available`,
					age_seconds: ageSec,
					owner: null,
				});
			}
			continue;
		}

		if (eff === "blocked") {
			const terminalBad = task.needs
				.map((depId) => byId.get(depId))
				.filter((d): d is TaskRow => Boolean(d && (d.status === "failed" || d.status === "cancelled")));
			if (terminalBad.length > 0) {
				deadlocked_dependencies.push({
					task_id: task.id,
					title: task.title,
					channel: task.channel,
					category: "deadlocked_dependency",
					detail: `blocked on terminal prereq(s): ${terminalBad.map((d) => `#${d.id} (${d.status})`).join(", ")}`,
					age_seconds: ageSec,
					owner: null,
				});
			}
		}
	}

	decisions_needed.sort((a, b) => b.age_seconds - a.age_seconds);
	orphaned_claims.sort((a, b) => b.age_seconds - a.age_seconds);
	idle_ready.sort((a, b) => b.age_seconds - a.age_seconds);
	unserviced_offloads.sort((a, b) => b.age_seconds - a.age_seconds);

	return {
		generated_at: new Date(nowMs).toISOString(),
		live_sessions: sessions.length,
		idle_sessions: idleSessions.length,
		decisions_needed,
		orphaned_claims,
		idle_ready,
		deadlocked_dependencies,
		nodes: {
			online_nodes: onlineNodeEntries.length,
			eligible_nodes: eligibleNodes.length,
			draining_nodes: drainingNodes.length,
			saturated: nonDrainingNodes.length > 0 && eligibleNodes.length === 0,
			saturated_nodes,
			unserviced_offloads,
		},
	};
}

export function formatWatchdogReport(report: SwarmWatchdogReport): string {
	const nodesSummary = report.nodes;
	const nodeAlerts =
		nodesSummary.unserviced_offloads.length + (nodesSummary.saturated ? nodesSummary.saturated_nodes.length : 0);
	const total =
		report.decisions_needed.length +
		report.orphaned_claims.length +
		report.idle_ready.length +
		report.deadlocked_dependencies.length +
		nodeAlerts;
	const nodeMeta =
		nodesSummary.online_nodes > 0
			? `, ${nodesSummary.eligible_nodes}/${nodesSummary.online_nodes} node(s) eligible`
			: "";
	if (total === 0) {
		return `peer-bus watchdog: healthy (${report.live_sessions} live, ${report.idle_sessions} idle${nodeMeta}; 0 stalled tasks)`;
	}
	const lines = [
		`peer-bus watchdog (${report.live_sessions} live, ${report.idle_sessions} idle${nodeMeta} — ${total} item(s) need attention):`,
	];
	const pushGroup = (heading: string, items: StalledTaskItem[]) => {
		if (items.length === 0) return;
		lines.push(`\n${heading} (${items.length}):`);
		for (const item of items) {
			const ch = item.channel ? ` [#${item.channel}]` : "";
			lines.push(`  #${item.task_id}${ch} ${item.title} — ${item.detail}`);
		}
	};
	pushGroup("DECISIONS NEEDED (waiting_human)", report.decisions_needed);
	pushGroup("ORPHANED CLAIMS (owner offline or lease expired)", report.orphaned_claims);
	pushGroup("DEADLOCKED DEPENDENCIES (failed/cancelled prereq)", report.deadlocked_dependencies);
	pushGroup("IDLE UNCLAIMED READY TASKS", report.idle_ready);
	if (nodesSummary.unserviced_offloads.length > 0) {
		lines.push(`\nUNSERVICED OFFLOAD TASKS (${nodesSummary.unserviced_offloads.length}):`);
		for (const item of nodesSummary.unserviced_offloads) {
			const ch = item.channel ? ` [#${item.channel}]` : "";
			lines.push(`  #${item.task_id}${ch} [${item.mode}] ${item.title} — ${item.detail}`);
		}
	}
	if (nodesSummary.saturated_nodes.length > 0) {
		lines.push(
			`\nSATURATED WORKER NODES (${nodesSummary.saturated_nodes.length}${nodesSummary.saturated ? " — ALL ELIGIBLE NODES FULL" : ""}):`,
		);
		for (const n of nodesSummary.saturated_nodes) {
			lines.push(`  ${n.host} (${n.name}) — ${n.reason}`);
		}
	}
	return lines.join("\n");
}
