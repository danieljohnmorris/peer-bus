# Slice 1: CLI Parser Upgrade & Claimable Task Queue (Leases, Epochs & Dependencies)

**Priority:** P0
**Repo / area:** `peer-bus` — `schema.sql`, `src/store/{types,sqlite,md,postgres,index}.ts`, `src/format.ts`, `src/protocol.ts`, `src/daemon.ts`, `src/index.ts`, `src/agy.ts`, `src/setup.ts`, `src/mcp.ts`, `bin/bus.ts`, `test/tasks.test.ts`, `test/mcp.test.ts`, `test/setup.test.ts`, `test/agy.test.ts`
**Context:** Parallel `omp` and `agy` sessions have no atomic work queue today, leading to duplicate edits and orphaned work when a session crashes or times out. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-1..FR-7, US-001).

## Goal
Upgrade `bin/bus.ts` `parseArgs` for repeatable/boolean/`--`/`key=value` flags and deliver an atomic, cross-backend claimable task queue with timed leases, monotonic fencing epochs (`claim_lost`), `needs` dependency gating, CLI `tasks run` auto-renewal, consolidated `peer_tasks` MCP/`omp` tool, and `/tasks` in `omp`.

## Key Contracts

### 1. CLI Parser Foundation (`bin/bus.ts`, `src/mcp.ts`)
- Upgrade `parseArgs` in `bin/bus.ts` (export for unit testing):
  - `multiFlags: Record<string, string[]>` so repeatable flags (`--label`, `--attach`) accumulate instead of overwriting.
  - `afterDash: string[]` storing tokens strictly after `--` separately from `positional` (needed by `tasks run [<id>] ... -- <cmd...>`).
  - Split inline `--name=value` at the **first** `indexOf("=")` only (so `--label=kind=bug` yields `"kind=bug"`). Fix the same `split("=", 2)` bug in `src/mcp.ts` `parseFlags`.
  - Keep `BOOLEAN_FLAGS` updated as new boolean flags are added in Slices 1–6.

### 2. Data Model & Helpers (`src/store/types.ts`)
- `TaskStatus = "open" | "claimed" | "completed" | "failed" | "cancelled"`
- `TaskFilterStatus = TaskStatus | "ready" | "blocked" | "all"`
- `TaskRow`: `id`, `ts`, `updated_at`, `title`, `body`, `channel` (`string | null`), `labels` (`Record<string, string>`), `status`, `created_by_id`, `created_by_name`, `claimed_by_id`, `claimed_by_name`, `lease_expires_at` (canonical UTC ISO-8601 `string | null`), `epoch` (starts `0`, `+1` per claim), `needs` (`number[]`), `result` (`string | null`), `meta` (`Record<string, unknown>`).
- Shared normalizers & helpers:
  - `normalizeChannel(raw)`: lowercase `^[a-z0-9][a-z0-9/_-]{0,63}$`.
  - `normalizeLabels(raw)`: max 16 pairs, keys `^[a-z0-9_.-]{1,32}$`, values trimmed `<= 64` chars.
  - `parseDurationSeconds(raw)`: parses `30s`, `5m`, `1h30m`, `1d`, or plain integer seconds.
  - `canonicalIso(ms)`: `new Date(ms).toISOString()`.
  - `detectDependencyCycle(edges, startId, newNeeds)`: cycle detector unit-tested on direct & transitive cycles (`A -> B -> A`).
  - `BusError(code, message)` with structured codes: `"claim_lost"`, `"task_not_found"`, `"task_not_ready"`, `"task_already_claimed"`, `"invalid_dependency"`, `"validation_error"`.
- Backward-compatible store extensions:
  - Keep `prune(days?: number): Promise<number>` returning deleted message count AND add `pruneAll(days?: number): Promise<PruneReport>` (`{ messages, tasks, scheduled, reactions, blobs }`).
  - Extend `BusStats` with optional `tasks?: number; open_tasks?: number; claimed_tasks?: number; pending_scheduled?: number`.
  - Never prune any terminal task whose `id` is still referenced in `needs` by any surviving task.

### 3. Storage Backends & Atomic Concurrency
- **SQLite (`src/store/sqlite.ts`):** `PRAGMA foreign_keys = ON`; `CREATE TABLE IF NOT EXISTS tasks (...)` with indexes `(status, lease_expires_at)` and `(channel, id)`. `claimTask` MUST execute **100% synchronously** inside `BEGIN IMMEDIATE` ... `COMMIT`/`ROLLBACK` (zero `await` inside transaction; retry on `SQLITE_BUSY` for cross-process contention).
- **Postgres (`schema.sql`, `src/store/postgres.ts`):** `CREATE TABLE IF NOT EXISTS bus.tasks (...)` with `labels jsonb not null default '{}'::jsonb`, `needs jsonb not null default '[]'::jsonb`, `meta jsonb not null default '{}'::jsonb`. Add optional `client?: DbClient` parameter to `PostgresBusStore` constructor for deterministic unit testing, wrap `begin()` with `DB_QUERY_MS` timeout protection, use `FOR UPDATE SKIP LOCKED` in `claimTask`, and ensure `daemon.ts` / `bin/bus.ts` / `doctor` call `migrate()` or report a clean `"schema outdated — run peer-bus migrate"` message.
- **Markdown (`src/store/md.ts`):** Co-located `tasks.md` (or `<stem>.tasks.md`, `0600` perms), all mutations under `withFileLock` + atomic rename.

### 4. Exact Status, Claim & Fencing Rules
- Disjoint status buckets in `listTasks`:
  - `claimed`: `status === "claimed" && lease_expires_at !== null && Date.parse(lease_expires_at) > nowMs` (active lease ONLY).
  - `ready`: `(status === "open" || expired claim)` AND all `needs` have `status === "completed"`.
  - `blocked`: `(status === "open" || expired claim)` AND at least one `needs` does NOT have `status === "completed"`.
- Targeted `claimTask(id)` errors: `task_not_found`, `validation_error` (already `completed`/`failed`/`cancelled`), `task_already_claimed` (active lease held), `task_not_ready` (`needs` incomplete). Pool `claimTask()` returns `null` when no ready task matches.
- Strict fencing on `renewTask`, `completeTask`, `failTask`, `releaseTask`: requires `status === 'claimed' && claimed_by_id === me.id && epoch === expectedEpoch && Date.parse(lease_expires_at) > nowMs`, else throws `BusError("claim_lost", ...)` without mutating state.
- `cancelTask`: refuses `completed` or `failed` tasks with `validation_error` (idempotent on already-`cancelled`).

### 5. CLI, MCP, `omp` & Startup Instructions
- **CLI (`bin/bus.ts`):** `tasks create|list|get|claim|renew|complete|fail|release|cancel|run`.
  - `tasks run [<id>] [--channel <ch>] [--label k=v]... [--lease 15m] [--as <session>] -- <command...>`: claims task, auto-renews every `Number(process.env.PEER_BUS_TASK_RENEW_MS) || Math.max(5000, Math.floor(leaseSec / 3) * 1000)` ms; if `renewTask` throws `claim_lost`, immediately kills child (`SIGTERM` -> `SIGKILL` after 2s) and exits non-zero; on `SIGINT`/`SIGTERM`, terminates child and releases lease best-effort; completes on exit 0 with stdout/stderr tail `<= 4000` chars or fails on non-zero exit.
- **MCP (`src/mcp.ts`):** Consolidated `peer_tasks` tool (bringing MCP tool count to **6**).
- **`omp` (`src/protocol.ts`, `src/daemon.ts`, `src/index.ts`):** Add `TasksRequest`, extend `DaemonReply` with `errorCode?: string`, `task?: TaskRow`, `tasks?: TaskRow[]`, expose `peer_tasks` native tool + `/tasks` slash command (`/tasks` lists open/claimed tasks; supports `/tasks all`, `/tasks claim [<id>]`, `/tasks create <title>`).
- **Incremental discovery updates:** Add `peer_tasks` mention to `SERVER_INSTRUCTIONS` (`src/mcp.ts`), `AGY_RULE_CONTENT` (`src/setup.ts`), `SessionStart` (`src/agy.ts`), and `session_start` (`src/index.ts`).

## Acceptance Criteria
- [ ] `parseArgs` unit tests verify repeatable `--label`, `afterDash` (`--`), `--label=kind=bug`, and `BOOLEAN_FLAGS`.
- [ ] `test/tasks.test.ts` passes on SQLite, Markdown, and Postgres mock `DbClient`: CRUD, nonexistent/non-positive/duplicate `needs` rejection, `detectDependencyCycle()`, disjoint `ready`/`blocked`/`claimed` buckets, `cancelTask` terminal guard, and `needs`-preserving `prune`/`pruneAll`.
- [ ] 10-way concurrent `Promise.all(claimTask)` succeeds for exactly 1 caller (`epoch === 1`) with zero `SQLITE_ERROR` transaction nesting crashes.
- [ ] Expired-lease reclaim (`epoch === 2`) + `claim_lost` fencing verified for `renew`/`complete`/`fail`/`release` (including `DaemonReply.errorCode === "claim_lost"` over `omp` protocol).
- [ ] Built `dist/bus.js tasks run` passes fast tests (using `PEER_BUS_TASK_RENEW_MS`) covering live renewal, `claim_lost` child termination, exit 0 completion, exit 1 failure, and `SIGINT` release.
- [ ] `test/mcp.test.ts` confirms 6 tools total (`+peer_tasks`), round-trips all `peer_tasks` actions, and verifies `claim_lost` error response.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No message channels/threads (Slice 2), scheduled messages (Slice 3), web UI (Slice 4), reactions (Slice 5), or attachments (Slice 6).
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on a local feature branch (no `git push` without maintainer approval); all Slice 1 tests and all 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; zero runtime dependencies in `package.json`.
