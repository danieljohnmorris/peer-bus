/**
 * Roster, channel, task, schedule, and message rendering, shared by the CLI,
 * MCP server, and omp extension.
 */
import { extractAttachmentsFromMeta, formatAttachmentSummary } from "./attachments.ts";
import { extractNodeTelemetry } from "./node-spec.ts";
import { extractTaskReservation } from "./reservations.ts";
import { isHandoffV1Data, renderHandoffV1Compact } from "./swarm.ts";
import {
	extractTaskApproval,
	extractTaskProvenance,
	taskEffectiveState,
	type ChannelSummary,
	type MessageRow,
	type ReactionRow,
	type ScheduledMessageRow,
	type SessionRow,
	type TaskRow,
} from "./store/types.ts";

export function formatAge(seconds: number): string {
	if (!Number.isFinite(seconds)) return "?";
	if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86400)}d`;
}

function formatTable(header: string[], table: string[][]): string {
	const widths = header.map((heading, column) =>
		Math.max(heading.length, ...table.map((row) => row[column]!.length)),
	);
	const line = (cells: string[]) =>
		cells.map((cell, column) => cell.slice(0, widths[column]!).padEnd(widths[column]!)).join("  ");
	return [line(header), ...table.map(line)].join("\n");
}

export interface FormatRosterOptions {
	reservationsBySession?: Record<string, string[]>;
}

/** Fixed-width roster. `meId` marks the calling session. */
export function formatRoster(rows: SessionRow[], meId?: string, options?: FormatRosterOptions): string {
	if (rows.length === 0) return "peer-bus: no sessions registered yet";
	const header = ["name", "harness", "host", "model", "state", "seen", "doing"];
	const table = rows.map((row) => {
		const tags: string[] = [];
		const nodeTel = extractNodeTelemetry(row);
		if (nodeTel) {
			const ramFreeGb = Math.round(nodeTel.mem_free_mb / 1024);
			const ramTotGb = Math.max(1, Math.round(nodeTel.mem_total_mb / 1024));
			tags.push(`slots:${nodeTel.slots_busy}/${nodeTel.slots_max}`);
			tags.push(`load:${nodeTel.load_ratio.toFixed(2)}`);
			tags.push(`ram:${ramFreeGb}/${ramTotGb}G`);
			if (nodeTel.draining) tags.push("draining");
		} else if (row.role) {
			tags.push(`role:${row.role}`);
		}
		if (row.seat) tags.push(`seat:${row.seat}`);
		if (row.capabilities && row.capabilities.length > 0) tags.push(`caps:${row.capabilities.join(",")}`);
		if (row.repo) tags.push(row.branch ? `${row.repo}@${row.branch}` : row.repo);
		const locks = options?.reservationsBySession?.[row.id];
		if (locks && locks.length > 0) tags.push(`locks:${locks.join(",")}`);
		const doingBase = (row.label ?? row.activity ?? "").replace(/\s+/g, " ").trim();
		const doing =
			tags.length > 0
				? doingBase
					? `[${tags.join(" ")}] ${doingBase}`
					: `[${tags.join(" ")}]`
				: doingBase;
		return [
			row.id === meId ? `${row.name} *` : row.name,
			row.agent ?? "-",
			row.host,
			row.model ?? "-",
			row.status,
			formatAge(row.age_seconds),
			doing,
		];
	});
	return formatTable(header, table);
}

const wrapIndent = (text: string, indent = "  ", width = 100): string =>
	text
		.split("\n")
		.map((line) => (line.length > width ? line.match(new RegExp(`.{1,${width}}`, "g"))!.join(`\n${indent}`) : line))
		.join(`\n${indent}`);

export interface FormatMessageOptions {
	reactions?: ReactionRow[];
}

export function formatMessage(row: MessageRow, meId?: string, options?: FormatMessageOptions): string {
	const when = new Date(row.ts).toISOString().replace("T", " ").slice(0, 19);
	const dest =
		row.to_id === null
			? row.channel
				? `#${row.channel}`
				: "all"
			: row.to_id === meId
				? "me"
				: row.to_id;
	const direction = `${row.from_id === meId ? "me" : row.from_name} -> ${dest}`;
	const chTag = row.to_id !== null && row.channel ? ` [#${row.channel}]` : "";
	const reply = row.reply_to ? ` (reply to #${row.reply_to})` : "";
	const thread = row.thread_id && row.thread_id !== row.reply_to ? ` (thread #${row.thread_id})` : "";
	const labelEntries = Object.entries(row.labels ?? {});
	const labelTag = labelEntries.length > 0 ? ` [${labelEntries.map(([k, v]) => `${k}=${v}`).join(", ")}]` : "";
	let out = `#${row.id} ${when} ${row.kind} ${direction}${chTag}${reply}${thread}${labelTag}\n${wrapIndent(row.text)}`;
	const attachments = extractAttachmentsFromMeta(row.meta);
	if (attachments.length > 0) {
		out += `\n  ${formatAttachmentSummary(attachments)}`;
	}
	if (row.meta && typeof row.meta.data === "object" && row.meta.data !== null && !Array.isArray(row.meta.data)) {
		if (isHandoffV1Data(row.meta.data)) {
			out += `\n${renderHandoffV1Compact(row.meta.data)}`;
		} else {
			const rawData = JSON.stringify(row.meta.data);
			const clipped = rawData.length > 240 ? `${rawData.slice(0, 239)}…` : rawData;
			out += `\n  [data: ${clipped}]`;
		}
	}
	const loopGuard = row.meta?.loop_guard as { tripped?: boolean; hint?: string } | undefined;
	if (loopGuard?.tripped && loopGuard.hint) {
		out += `\n  [loop-guard: ${loopGuard.hint}]`;
	}
	const reactions = options?.reactions;
	if (reactions && reactions.length > 0) {
		const counts = new Map<string, number>();
		for (const r of reactions) {
			counts.set(r.reaction, (counts.get(r.reaction) ?? 0) + 1);
		}
		const summary = [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
			.map(([sym, n]) => `${sym}(${n})`)
			.join(", ");
		out += `\n  [reactions: ${summary}]`;
	}
	return out;
}

export function formatChannels(rows: ChannelSummary[]): string {
	if (rows.length === 0) return "peer-bus: no channels yet";
	return formatTable(
		["channel", "messages", "last_id", "last_ts"],
		rows.map((r) => [
			`#${r.channel}`,
			String(r.count),
			`#${r.last_id}`,
			new Date(r.last_ts).toISOString().replace("T", " ").slice(0, 19),
		]),
	);
}

export function formatScheduled(rows: ScheduledMessageRow[]): string {
	if (rows.length === 0) return "peer-bus: no scheduled messages";
	return formatTable(
		["id", "status", "deliver_at", "from", "to", "kind", "text"],
		rows.map((r) => [
			`#${r.id}`,
			r.status,
			new Date(r.deliver_at).toISOString().replace("T", " ").slice(0, 19),
			r.from_name,
			r.to_ref,
			r.kind,
			r.text.replace(/\s+/g, " ").slice(0, 60),
		]),
	);
}

function formatLeaseRemaining(task: TaskRow, nowMs = Date.now()): string {
	if (task.status !== "claimed" || !task.lease_expires_at) return "-";
	const remSec = Math.floor((Date.parse(task.lease_expires_at) - nowMs) / 1000);
	if (remSec <= 0) return "expired";
	return `${formatAge(remSec)} left`;
}

export function formatTasks(rows: TaskRow[], allTasks?: TaskRow[], nowMs = Date.now()): string {
	if (rows.length === 0) return "peer-bus: no tasks";
	const byId = new Map((allTasks ?? rows).map((t) => [t.id, t]));
	return formatTable(
		["id", "state", "ep", "owner", "lease", "channel", "needs", "title"],
		rows.map((t) => {
			const eff = taskEffectiveState(t, byId, nowMs);
			const prov = extractTaskProvenance(t.meta);
			let owner = "-";
			if (eff === "claimed" || eff === "waiting_human") {
				owner = t.claimed_by_name ?? t.claimed_by_id ?? "-";
			} else if (prov?.for) {
				owner = `for:${prov.for}`;
			} else if (prov?.released_by && prov.released_by.id !== t.created_by_id) {
				owner = `pool←${prov.released_by.name}`;
			}
			const needsCell = t.needs.length
				? `${t.needs.map((n) => `#${n}`).join(",")}${prov?.needs_by && prov.needs_by.id !== t.created_by_id ? ` (by ${prov.needs_by.name})` : ""}`
				: "-";
			return [
				`#${t.id}`,
				eff,
				String(t.epoch),
				owner,
				eff === "claimed" ? formatLeaseRemaining(t, nowMs) : eff === "waiting_human" ? "paused" : "-",
				t.channel ? `#${t.channel}` : "-",
				needsCell,
				t.title,
			];
		}),
	);
}

export function formatTaskDetail(task: TaskRow, allTasks?: TaskRow[], nowMs = Date.now()): string {
	const byId = new Map((allTasks ?? [task]).map((t) => [t.id, t]));
	const eff = taskEffectiveState(task, byId, nowMs);
	const lines = [
		`#${task.id} [${eff}] ${task.title}`,
		`  created: ${task.ts} by ${task.created_by_name} (${task.created_by_id})`,
		`  epoch: ${task.epoch}${task.channel ? `  channel: #${task.channel}` : ""}`,
	];
	const prov = extractTaskProvenance(task.meta);
	if (prov) {
		const targetDesc = prov.for ? prov.for : "open pool";
		const assignedByDesc = prov.assigned_by ? ` (assigned_by: ${prov.assigned_by.name} [${prov.assigned_by.trust}])` : "";
		lines.push(`  for: ${targetDesc}${assignedByDesc}`);
		if (prov.released_by) {
			lines.push(`  released_by: ${prov.released_by.name} (${prov.released_by.id}, ${prov.released_by.trust}) at ${prov.released_by.at}`);
		}
		if (prov.needs_by) {
			lines.push(`  needs_by: ${prov.needs_by.name} (${prov.needs_by.id}, ${prov.needs_by.trust})`);
		}
	}
	const labelEntries = Object.entries(task.labels);
	if (labelEntries.length > 0) {
		lines.push(`  labels: ${labelEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
	}
	if (task.needs.length > 0) {
		lines.push(`  needs: ${task.needs.map((n) => `#${n}`).join(", ")}`);
	}
	if (task.claimed_by_id) {
		const leaseLabel = eff === "waiting_human" ? "paused — waiting_human" : formatLeaseRemaining(task, nowMs);
		lines.push(`  claimed_by: ${task.claimed_by_name ?? task.claimed_by_id} (${leaseLabel})`);
	}
	const reservation = extractTaskReservation(task.meta);
	if (reservation) {
		lines.push(
			`  reservation: ${reservation.exclusive ? "exclusive" : "shared"} [${reservation.repo}] ${reservation.paths.join(", ")}`,
		);
	}
	const approval = extractTaskApproval(task.meta);
	if (approval) {
		lines.push(`  approval_prompt: ${approval.prompt}`);
		if (approval.decision) {
			const by = approval.decided_by_name ?? approval.decided_by_id ?? "unknown";
			const noteSuffix = approval.note ? ` — ${approval.note}` : "";
			lines.push(`  approval_decision: ${approval.decision} by ${by}${noteSuffix}`);
		}
	}
	if (task.body) {
		lines.push(`  body:\n${wrapIndent(task.body, "    ")}`);
	}
	if (task.result) {
		lines.push(`  result:\n${wrapIndent(task.result, "    ")}`);
	}
	return lines.join("\n");
}
