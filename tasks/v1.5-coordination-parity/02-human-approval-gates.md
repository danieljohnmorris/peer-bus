# Slice 2: Human Approval Gates on Tasks (`waiting_human`)

**Priority:** P1 (depends on Slice 1)
**Repo / area:** `src/store/types.ts`, `src/store/sqlite.ts`, `src/store/md.ts`, `src/store/postgres.ts`, `src/format.ts`, `src/daemon-engine.ts`, `src/protocol.ts`, `src/mcp.ts`, `src/index.ts`, `src/ui.ts`, `src/cli-args.ts`, `bin/bus.ts`, `test/tasks.test.ts`, `test/mcp.test.ts`, `test/ui.test.ts`, `test/postgres-live.test.ts`
**Context:** Autonomous agents need a durable, epoch-fenced way to pause a claimed task before high-risk actions and resume once a human approves or rejects it — without adding new MCP tools or breaking existing schemas or UI tests. See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-002, FR-4..FR-6).

## Goal
Add `"waiting_human"` task state and `hold` / `approve` / `reject` transitions across SQLite, Markdown, Postgres, CLI, daemon, `omp`, MCP (staying strictly at 8 tools), and read-only `peer-bus ui`.

## Acceptance Criteria
- [ ] **Types, Error Codes & State Machine (`src/store/types.ts`):**
  - Extend `BusErrorCode` with `"invalid_state" | "permission_denied" | "conflict" | "not_found"`.
  - Add `"waiting_human"` to `TaskStatus`, `TASK_STATUSES`, `TASK_FILTER_STATUSES`; add `waiting_human_tasks?: number` to `BusStats`.
  - `taskEffectiveState()` returns `"waiting_human"` whenever `task.status === "waiting_human"` (lease never expires while held).
  - `holdTask(id, epoch, me, reason, nowMs?)`: validates non-empty trimmed `reason` (`<= 1000` chars); requires `status === "claimed"`, `claimed_by_id === me.id`, matching `epoch` (throws `claim_lost` otherwise); transitions `status → "waiting_human"`, sets `lease_expires_at = null`, increments `epoch`, persists `meta.approval = { prompt: reason, requested_at, requested_by_id: me.id, requested_by_name: me.name }`.
  - `approveTask(id, me, options?: { note?, leaseSeconds?, force?, nowMs? })`: requires `status === "waiting_human"` (`invalid_state` otherwise); blocks self-approval (`me.id === task.claimed_by_id && !options?.force` → `permission_denied`); transitions `status → "claimed"`, preserves owner, bumps `epoch`, sets fresh `lease_expires_at`, records `{ ...approval, decision: "approved", decided_by_id, decided_by_name, decided_by_agent, decided_at, note }` in `meta.approval`.
  - `rejectTask(id, me, options?: { note?, reopen?, force?, nowMs? })`: requires `status === "waiting_human"` (`invalid_state` otherwise); blocks self-rejection unless `force`; transitions to `"failed"` (default) or `"open"` (`reopen: true`, clearing claimer/lease), bumps `epoch`, preserves `requested_by_id` in `meta.approval` and records `{ decision: "rejected", ... }`.
  - **`claimTask`, `renewTask`, `completeTask`, `failTask`, and `releaseTask`** ALL explicitly reject `"waiting_human"` with `BusError("invalid_state", ...)` across SQLite, Markdown (`md.ts` targeted `claimTask` guarded!), and Postgres (`fencedTaskUpdate` checks `existing.status === "waiting_human"` → `invalid_state`). `cancelTask` remains permitted on `waiting_human`.
- [ ] **Safe Post-Commit Owner Notification:**
  - Shared post-commit helper `notifyTaskApprovalDecision(store, me, ownerId, task, decision, note)` reads `ownerId = task.meta.approval.requested_by_id ?? task.claimed_by_id` (works even after `reject --reopen`!), runs AFTER the task transaction commits (zero nested SQLite transactions or Markdown lock inversions), sends `kind: "steer"` with the new `epoch` + decision note, treats offline/unresolvable owners as a best-effort non-fatal warning, and calls local `push()` in `src/daemon-engine.ts` so attached `omp` sessions wake immediately.
- [ ] **CLI (`src/cli-args.ts`, `bin/bus.ts`), Daemon, `omp` & MCP:**
  - Add `"reopen"` and `"force"` to `CLI_BOOLEAN_FLAGS` in `src/cli-args.ts` (with parser unit tests).
  - CLI adds `tasks hold <id> --epoch <n> --reason "<text>"`, `tasks approve <id> [--note "<text>"] [--lease 15m] [--force]`, `tasks reject <id> [--note "<text>"] [--reopen] [--force]`, `tasks list --status waiting_human`.
  - `peer_tasks` in `src/mcp.ts` & `src/index.ts` adds `"hold" | "approve" | "reject"` (plus `reason`, `reopen`; **`force` strictly omitted from MCP/`omp`**). Configurable via `PEER_BUS_APPROVAL_POLICY=human_only` or `"approvalPolicy": "human_only"` in `~/.config/peer-bus/config.json` (default `"any_peer"`) — when `"human_only"`, MCP/`omp` `approve`/`reject` calls throw `BusError("permission_denied", ...)` while CLI remains allowed. **Total MCP tool count stays strictly `8`.**
- [ ] **Formatting & Read-Only UI (`src/format.ts`, `src/ui.ts`):**
  - `formatTasks` displays owner for `waiting_human` rows; `formatTaskDetail` prints `meta.approval` prompt/decision/note.
  - `peer-bus ui` keeps its 4 disjoint task columns (`ready`, `claimed`, `blocked`, `done` — keeping `test/ui.test.ts` 4-column assertions intact!) and renders a conditional **"Awaiting Human Approval"** amber strip above the board whenever `waiting_human` tasks exist (pure `textContent`, zero XSS).
  - **UI checks:** `/` → Tasks tab with seeded `waiting_human` + standard tasks at `1280×800` and `375×812` via local Playwright check (outside Vitest CI): approval strip + prompt visible, 4 columns intact, 0 console errors, 0 overflow.
- [ ] `bun run typecheck`, `bun run build`, Node tests, Bun tests, and real Postgres tests (`test/postgres-live.test.ts`) all pass 100%.

## Non-Goals
- No interactive approve/reject write buttons in `peer-bus ui` (deferred to `v1.6.0` Supervisor Mode).
- No multi-approver quorum workflows.

## Definition of Done
- Committed cleanly on `feat/v1.5`; all state transitions, fencing, offline-owner notification, UI, and real Postgres tests verified.
