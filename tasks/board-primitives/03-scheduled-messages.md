# Slice 3: Scheduled / Deferred Messages (Without Cursor Skips)

**Priority:** P1
**Repo / area:** `peer-bus` — `schema.sql`, `src/store/{types,sqlite,md,postgres}.ts`, `src/protocol.ts`, `src/daemon.ts`, `src/index.ts`, `src/agy.ts`, `src/setup.ts`, `src/mcp.ts`, `bin/bus.ts`, `test/schedule.test.ts`, `test/mcp.test.ts`, `test/agy.test.ts`
**Context:** Agents need deferred self-reminders and handoffs ("ping me in 5m to re-check CI") without holding turns open or losing messages behind monotonic `cursors.last_id`. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-13..FR-17, US-003). Depends on Slice 2.

## Goal
Add a dedicated `scheduled_messages` store with UTC-canonical timestamps, eager target validation, atomic exactly-once `materializeDue()` promotion into `messages` (called once per daemon/sidecar tick), CLI `schedule`/`send --in`/`scheduled`, and MCP/`omp` `peer_schedule`.

## Key Contracts

### 1. Data Model & Validation (`src/store/types.ts`)
- `ScheduledStatus = "pending" | "delivered" | "cancelled" | "failed"`
- `ScheduledMessageRow`: `id`, `created_at`, `deliver_at` (canonical UTC millisecond ISO-8601), `from_id`, `from_name`, `to_ref` (canonical resolved target: direct `session_id`, `host:<h>`, `all`, or `#<channel>`), `kind`, `text`, `reply_to`, `channel`, `labels`, `meta`, `status`, `delivered_message_id` (`number | null`), `error` (`string | null`).
- Validation on `scheduleMessage`:
  - Reject simultaneous `deliver_in_seconds` and `deliver_at`.
  - Canonicalize `deliver_at` via `new Date(ms).toISOString()` before storage (fixes SQLite lexical comparison on timezone offsets like `-05:00`).
  - Enforce delay bounds `>= 1s` and `<= 30d` (relative to `nowMs`, injectable for fast deterministic tests).
  - **Eager target resolution:** Resolve `last` and session name/id references at creation time (failing fast on nonexistent or ambiguous targets), storing the resolved direct `session_id` so subsequent traffic does not hijack `"last"` and temporary offline periods do not drop delivery; preserve `all`, `#<channel>`, and `host:<h>` explicitly.
  - Enforce `canAccessMessage` on `reply_to` in MCP/`omp`.

### 2. Storage & Atomic Exactly-Once `materializeDue(nowMs?)`
- **SQLite (`src/store/sqlite.ts`):** `CREATE TABLE IF NOT EXISTS scheduled_messages (...)` indexed on `(status, deliver_at)`. `materializeDue()` runs **100% synchronously** inside `BEGIN IMMEDIATE` ... `COMMIT`/`ROLLBACK` (zero `await` inside transaction): selects due `pending` rows, inserts into `messages` (fresh monotonic `id`), and marks `delivered` + `delivered_message_id` (or `failed` + `error`).
- **Postgres (`schema.sql`, `src/store/postgres.ts`):** `CREATE TABLE IF NOT EXISTS bus.scheduled_messages (...)` indexed on `(status, deliver_at)`. `materializeDue()` runs in `tx` using `SELECT ... FROM bus.scheduled_messages WHERE status = 'pending' AND deliver_at <= $1 FOR UPDATE SKIP LOCKED`.
- **Markdown (`src/store/md.ts`):** Co-located `scheduled.md` (or `<stem>.scheduled.md`, `0600` perms). Enforce strict lock hierarchy: `poll()` calls `materializeDue()` **BEFORE** acquiring `cursorsFile` lock; `materializeDue()` acquires `scheduledFile` then `messagesFile` (never nested with `cursorsFile`).
- **Direct offline delivery:** When materializing a resolved direct `session_id` that is currently offline, insert directly with `to_id = resolvedId` so it waits for that session's resume/wakeup instead of failing.
- **Prune:** `pruneAll(days)` deletes `delivered`, `cancelled`, and `failed` schedules older than `days`, and NEVER deletes `pending` future schedules.

### 3. Single-Per-Tick Wakeup Integration (No N+1 Queries)
- `poll(..., options?: { all?: boolean; materialize?: boolean })` defaults to `materialize: true` for standalone callers.
- `src/daemon.ts` (`pump`) calls `await bus.materializeDue()` **ONCE** per poll tick strictly when `attached.size > 0` (preserving Neon idle auto-exit!) and passes `{ materialize: false }` to per-session `bus.poll()` calls.
- `src/agy.ts` (`runAgySidecar`) calls `await store.materializeDue()` **ONCE** per poll tick and passes `{ materialize: false }` to per-session `store.poll()` calls; `runAgyWatch` calls it naturally on its single-session poll.

### 4. CLI, MCP, `omp` & Startup Instructions
- **CLI (`bin/bus.ts`):**
  - `peer-bus schedule <to|#ch|all|last> <text|-> (--in <dur> | --at <iso>) [--kind note|ask|steer] [--channel <ch>] [--label k=v]... [--reply-to <id>] [--as <session>] [--json]`
  - `peer-bus send <to> <text|-> --in <dur>|--at <iso> ...` (delegates to `scheduleMessage`)
  - `peer-bus scheduled [list [--status pending|all]] [--json]`
  - `peer-bus scheduled cancel <id> [--as <session>]`
- **MCP (`src/mcp.ts`):**
  - New tool `peer_schedule` (`action: "create" | "list" | "cancel"`), bringing MCP tool count to **7**. Scope `list` to schedules where `from_id === me.id || to_ref === me.id`, and scope `cancel` strictly to `from_id === me.id`.
  - Add optional `deliver_in_seconds` / `deliver_at` shortcut fields on `peer_send`.
- **`omp` (`src/protocol.ts`, `src/daemon.ts`, `src/index.ts`):** Add `ScheduleRequest` wire frame, daemon handler, `peer_schedule` native tool (+ shortcut params on `peer_send`).
- **Incremental discovery updates:** Mention `peer_schedule` in `SERVER_INSTRUCTIONS`, `AGY_RULE_CONTENT`, `SessionStart`, and `omp` `session_start`.

## Acceptance Criteria
- [ ] **Cursor-skip regression test:** Schedule S1 (`T+2s`), send immediate M1 (`T+0.5s`) and poll advancing `cursors.last_id` past M1; at `T+2.5s`, `poll()` materializes S1 with `S1_msg.id > M1.id` and delivers S1 across SQLite and Markdown.
- [ ] **Exactly-once concurrency test:** 10 concurrent `Promise.all(materializeDue)` calls on 1 due row produce exactly 1 `messages` row and 1 `delivered` schedule with zero SQLite nesting errors or Markdown lock deadlocks.
- [ ] Offset timestamp (`-05:00`) canonicalizes to UTC `.sssZ`; `"last"` resolves eagerly at schedule time; cancelling prevents materialization; `pruneAll(days)` preserves `pending` schedules.
- [ ] Spy/counter test proves `daemon.ts` / `agy-sidecar` invoke `materializeDue()` once per tick (and 0 times when `attached.size === 0`), and `test/agy.test.ts` verifies a due scheduled message wakes the target `agy` session.
- [ ] `test/mcp.test.ts` verifies `peer_schedule` ownership scoping (bystander cannot inspect/cancel another session's private scheduled DM), `peer_send(deliver_in_seconds=...)`, and exact MCP tool count of **7**.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No recurring cron schedules (one-shot delayed delivery only).
- No standalone scheduler daemon kept alive when zero sessions are attached.
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on local branch (no `git push` without maintainer approval); all Slices 1–3 + 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; zero runtime dependencies.
