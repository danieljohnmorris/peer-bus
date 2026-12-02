/**
 * Roster and message rendering, shared by the CLI and the extension so the
 * human sees the same thing in both.
 */
import type { MessageRow, SessionRow } from "./store/types.ts";

export function formatAge(seconds: number): string {
	if (!Number.isFinite(seconds)) return "?";
	if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86400)}d`;
}

/** Fixed-width roster. `meId` marks the calling session. */
export function formatRoster(rows: SessionRow[], meId?: string): string {
	if (rows.length === 0) return "peer-bus: no sessions registered yet";
	const header = ["name", "harness", "host", "model", "state", "seen", "doing"];
	const table = rows.map((row) => [
		row.id === meId ? `${row.name} *` : row.name,
		row.agent ?? "-",
		row.host,
		row.model ?? "-",
		row.status,
		formatAge(row.age_seconds),
		(row.label ?? row.activity ?? "").replace(/\s+/g, " "),
	]);
	const widths = header.map((heading, column) =>
		Math.max(heading.length, ...table.map((row) => row[column]!.length)),
	);
	const line = (cells: string[]) =>
		cells.map((cell, column) => cell.slice(0, widths[column]!).padEnd(widths[column]!)).join("  ");
	return [line(header), ...table.map(line)].join("\n");
}

const wrapIndent = (text: string, indent = "  ", width = 100): string =>
	text
		.split("\n")
		.map((line) => (line.length > width ? line.match(new RegExp(`.{1,${width}}`, "g"))!.join(`\n${indent}`) : line))
		.join(`\n${indent}`);

export function formatMessage(row: MessageRow, meId?: string): string {
	const when = new Date(row.ts).toISOString().replace("T", " ").slice(0, 19);
	const direction = `${row.from_id === meId ? "me" : row.from_name} -> ${
		row.to_id === null ? "all" : row.to_id === meId ? "me" : row.to_id
	}`;
	const reply = row.reply_to ? ` (reply to #${row.reply_to})` : "";
	return `#${row.id} ${when} ${row.kind} ${direction}${reply}\n${wrapIndent(row.text)}`;
}
