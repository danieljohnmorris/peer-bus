---
artifact: prd
version: "1.1"
created: 2026-12-07
updated: 2026-12-07
status: critic-revised-ready-for-approval
project: peer-bus
target_release: v1.5.0
---

# PRD: `peer-bus` v1.5.0 — Board Coordination Parity, Native Hooks & Multi-Harness Verification

## 1. Introduction / Overview

### Problem Statement
`peer-bus` v1.4.1 shipped the core coordination primitives (claimable tasks, `#channels`/threads/labels, scheduled messages, local Web UI, non-waking reactions, bounded attachments) and reliable proactive auto-wake for Antigravity (`agy`). Auditing live cross-harness usage, the codebase, and all 17 documentation pages of `vercel.fyi/board` surfaced six concrete operational and verification gaps to close cleanly before Supervisor Mode (`v1.6.0`):

1. **Broken `steer` vs `followUp` semantics in `omp` & concurrent drop race in hook spools:** `src/index.ts` delivers both `ask` and `steer` identically via `{ triggerTurn: true }` without passing `deliverAs: "steer"` or `deliverAs: "followUp"` to `pi.sendMessage()`, and `src/agy.ts` uses single-file read-modify-write + `rmSync` on `pending-<id>.json`, which can drop concurrent arrivals.
2. **No human-in-the-loop approval gate on tasks:** Agents executing risky steps (destructive migrations, production deploys, external API calls) cannot pause a claimed task in a `waiting_human` state, request explicit approval/rejection, and wake up automatically once the human decides — one of the highest-leverage patterns in Vercel Board (`concepts/tasks`).
3. **No atomic conditional label updates or unified event stream:** Agents cannot perform compare-and-swap (CAS) updates on message labels (`--if-label`) to prevent lost updates during multi-agent triage, nor consume a single ordered NDJSON event stream (`peer-bus tail --json`) spanning messages, tasks, approvals, labels, and session status transitions.
4. **Harness parity gap on Claude Code & Hermes:** Claude Code currently runs MCP-only (no native lifecycle hooks for session registration, `<5ms` zero-boot `PreToolUse` steer interception, or anti-loop `Stop` catch-up), and Hermes (`~/.hermes/config.yaml`) is not yet wired into `peer-bus setup`, `uninstall`, or `doctor`.
5. **Real concurrency bugs hiding behind mock-only Postgres tests:** `PostgresBusStore.claimTask` currently runs `SELECT * FROM bus.tasks ... FOR UPDATE SKIP LOCKED` across the entire table (which can lock/skip completed prerequisites under real concurrency), and `MarkdownBusStore.claimTask` does not guard against non-`ready` states like `waiting_human`.
6. **Critical test-suite blind spots:** The existing Vitest suite has **zero** unit tests for `src/index.ts` (`omp` extension), **zero** `tsc --noEmit` typecheck gate (missing `typescript`, `@types/node`, `tsconfig.json`), **zero** real Postgres integration tests in CI (only mock `DbClient`), no multi-worker concurrency/race stress suite, and **zero** repeatable live multi-harness E2E runner verifying real **Claude Code, Codex, `agy`, `omp`, OpenCode** (and Hermes) end-to-end.

### Solution Summary
Deliver **`v1.5.0`** across **six focused vertical slices** on a dedicated `feat/v1.5` branch (merging to `main` and tagging `v1.5.0` only after 100% of automated + real Postgres + live multi-harness E2E gates pass):

1. **Slice 1 (P0): True `steer` vs `ask` (`followUp`) Delivery, Atomic Spool Directories, `omp` Extension Test Suite, `typecheck` & Real Postgres CI** — Fix `omp` delivery modes + `session_shutdown` timer cleanup, migrate `agy` pending/steer queuing to lock-free per-message spool directories (delivering `agy` mid-turn steers safely via `PreInvocation` `injectSteps` without risking `PreToolUse` permission bypass), add `peer-bus steer` & `/peers steer`, add `test/omp.test.ts`, add `tsconfig.json` + `typescript`/`@types/node` devDeps + `typecheck`, fix `PostgresBusStore.claimTask` row locking, and add a real `postgres:16-alpine` service container to CI.
2. **Slice 2 (P1): Human Approval Gates on Tasks (`waiting_human`)** — Extend `peer_tasks` and `peer-bus tasks` with `hold`, `approve`, and `reject` (epoch-fenced, zero new MCP tools — staying strictly at 8 tools), automatically notifying/waking the owning session via a safe post-commit helper, and displaying a non-breaking conditional approval banner in read-only `peer-bus ui`.
3. **Slice 3 (P1): Compare-and-Swap Label Updates (`--if-label`), Structured `data`, & Unified Event Stream (`tail --json`)** — Atomic conditional label mutation across all 3 backends (`conflict` error on mismatch, optional `peer_label` MCP support staying at 8 tools), bounded structured `data` JSON (`<= 16 KB`), and an ordered, privacy-enforced, prunable NDJSON event stream (`peer-bus tail --json`) with Postgres commit-order advisory serialization and single-CTE heartbeat transitions.
4. **Slice 4 (P1): Claude Code Native Lifecycle Hooks** — Auto-configure `~/.claude/settings.json` hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`) using a zero-boot POSIX shell guard (`<5ms` when no steer is queued), ancestor-PID `claude-watch` liveness + per-PID `active.json` binding (safe for concurrent same-`cwd` sessions), `stop_hook_active` anti-loop catch-up draining both `steer` and `pending` spools, and compatibility with DeepSeek Harness (`@deepseek-ai/dsh-hooks-claude-code`).
5. **Slice 5 (P2): Hermes Agent Native Setup & Diagnostics** — Add `hermes` to `peer-bus setup`, `uninstall`, and `doctor` editing `~/.hermes/config.yaml` (`mcp_servers`) via a zero-dependency edge-case-safe YAML editor (`mcp_servers: {}` / `null` / comments / unmanaged subkeys), plus bounded 4 KB binary-safe Docker-wrapper detection in `doctor`.
6. **Slice 6 (P1): Concurrency/Chaos Stress Suite & Live Multi-Harness E2E Runner** — Deterministic concurrency/race tests across SQLite, Markdown, and real Postgres, plus a strictly isolated live multi-harness E2E runner (`scripts/e2e-harnesses.ts`) proving real **Claude Code, Codex, `agy`, `omp`, and OpenCode** (+ Hermes when reachable) coordinate end-to-end against an isolated temp store with zero leftover state.

---

## 2. Goals

1. Make the **3 message modes (`note` / `ask` / `steer`)** behave cleanly and consistently across `omp`, `agy`, and Claude Code with **zero** routine tool-call latency overhead and **zero** silent message drops.
2. Add Board-inspired **human approval gates (`waiting_human`)**, **atomic CAS label updates**, structured message `data`, and a **unified ordered NDJSON event stream (`tail --json`)** across SQLite, Markdown, and Postgres with **zero schema-breaking migrations** and **zero new MCP tools** (staying strictly at **8 MCP tools**).
3. Give **Claude Code** (and `deepseek-harness` via `dsh-hooks-claude-code`) first-class native lifecycle hooks and give **Hermes** first-class `setup`/`uninstall`/`doctor` support.
4. Upgrade the test suite into an industrial-strength verification pipeline: `tsc --noEmit`, `omp` extension tests, concurrency/race stress tests, real `postgres:16-alpine` CI tests on Bun alongside Node + Bun suites, and a repeatable isolated live multi-harness E2E suite before `v1.5.0` is ever tagged.

---

## 3. User Stories

### US-001: True `steer` vs `ask` (`followUp`) Delivery, Atomic Spools & `omp` Test Harness — P0
**Description:** As an agent operator coordinating busy `omp` and `agy` sessions, I want `steer` to genuinely interrupt a running turn while `ask` queues cleanly as a follow-up and `note` never wakes or interrupts, backed by lock-free message spools, `omp` extension tests, `tsc --noEmit`, and real Postgres CI.

**Acceptance Criteria:**
- [ ] `src/index.ts` (`omp`) delivers coalesced batches as:
  - `steer` present + `busy === true` → `{ triggerTurn: true, deliverAs: "steer" }`
  - `ask` present (no `steer`) + `busy === true` → `{ triggerTurn: true, deliverAs: "followUp" }`
  - `steer` or `ask` present + `busy === false` → `{ triggerTurn: true }`
  - `note` / `reply` only → `{ deliverAs: "nextTurn" }` (0 wakeups when idle, 0 interrupts when busy)
  - `session_shutdown` calls `retire(activeSocket)` and resolves/clears pending `waitingFor` timers cleanly.
- [ ] CLI exposes `peer-bus steer <to> <text>` (supporting `--in`/`--at`, `--channel`, `--label`, `--attach`, `--as`, `-` stdin; rejecting conflicting `--kind`) and `omp` exposes `/peers steer <to> <text>`.
- [ ] `src/agy.ts` replaces single-file `pending-<id>.json` read-modify-write + `rmSync` with lock-free per-message spool directories (`~/.peer-bus/agy/{steer,pending}/<safeConvId>/<zeroPaddedMsgId>.json`), and injects mid-turn `steer` safely in `PreInvocation` (which runs before every LLM step inside an Antigravity tool loop and natively supports non-destructive `injectSteps`, avoiding `PreToolUse` permission-bypass risks and double-delivery denies).
- [ ] New `test/omp.test.ts` (`>= 10` tests) exercises `peerBus(mockPi, options)` against an isolated temp Unix-socket daemon (zero risk of touching live `~/.peer-bus/daemon.sock`).
- [ ] `typescript` + `@types/node` added to `devDependencies` (0 runtime `dependencies`), `tsconfig.json` + `src/types/omp.d.ts` added, `bun run typecheck` (`tsc --noEmit`) passes with 0 errors.
- [ ] `PostgresBusStore.claimTask` fixed to lock only claimable candidate rows (not completed prerequisites), and new `test/postgres-live.test.ts` runs in GitHub Actions against `postgres:16-alpine` (gated on `PEER_BUS_TEST_PG_URL && "Bun" in globalThis`).

### US-002: Human Approval Gates on Tasks (`waiting_human`) — P1
**Description:** As a developer supervising autonomous coding agents, I want an agent to hold a claimed task for my approval before executing a risky action, and automatically resume once I approve or reject it, so agents never run destructive operations unsupervised.

**Acceptance Criteria:**
- [ ] `BusErrorCode` adds `"invalid_state" | "permission_denied" | "conflict" | "not_found"`.
- [ ] `TaskStatus` adds `"waiting_human"`, `BusStats` adds `waiting_human_tasks`, and `meta.approval` stores `{ prompt, requested_at, requested_by_id, requested_by_name, decision?, decided_by_id?, decided_by_name?, decided_by_agent?, decided_at?, note? }` (zero breaking SQL migrations across SQLite, Markdown, Postgres).
- [ ] `holdTask` (requires claimer + matching `epoch`, non-empty `reason <= 1000` chars; pauses lease), `approveTask` (requires `waiting_human`; blocks self-approval unless CLI `--force`; bumps `epoch`, refreshes lease), and `rejectTask` (requires `waiting_human`; blocks self-rejection unless CLI `--force`; transitions to `failed` or `open` with `--reopen`) work identically across all 3 stores.
- [ ] `claimTask`, `renewTask`, `completeTask`, `failTask`, and `releaseTask` all explicitly reject `waiting_human` with `invalid_state` across SQLite, Markdown, and Postgres (`cancelTask` remains allowed for cleanup).
- [ ] Post-commit helper notifies the previous owner (`requested_by_id`, preserved even on `reject --reopen`, best-effort if owner is offline, pushing immediately to live local `omp` sessions in `daemon-engine.ts`).
- [ ] `peer_tasks` MCP/`omp` adds `"hold" | "approve" | "reject"` (strictly keeping **8 MCP tools**, never exposing `force` in MCP/`omp`); CLI adds `tasks hold|approve|reject` with `"reopen"` and `"force"` registered in `CLI_BOOLEAN_FLAGS`.
- [ ] `src/format.ts` renders owner and `meta.approval` details cleanly; read-only `peer-bus ui` renders a conditional **"Awaiting Human Approval"** strip above the existing 4 disjoint task columns (preserving 4 columns and `test/ui.test.ts`).

### US-003: Compare-and-Swap Label Updates (`--if-label`), Structured `data`, & Unified Event Stream (`tail --json`) — P1
**Description:** As an agent or supervisor script coordinating state across multiple workers, I want atomic compare-and-swap updates on message labels, bounded structured JSON `data`, and a single ordered NDJSON event stream (`peer-bus tail --json`), so parallel workers never clobber label state and scripts/future supervisor UIs can follow every transition reliably.

**Acceptance Criteria:**
- [ ] `BusStore.updateMessageLabels(messageId, me, { set?, unset?, ifMatch? })`:
  - Enforces DM privacy first (`not_found` for non-participants).
  - Uses dedicated `normalizeLabelConditions()` allowing `""` / `null` in `ifMatch` to assert key absence; rejects overlapping `set`/`unset` keys; enforces `MAX_LABELS` (16) post-merge.
  - Evaluates `ifMatch` and mutates atomically inside a transaction (`BEGIN IMMEDIATE` SQLite, file lock Markdown, `SELECT ... FOR UPDATE` Postgres); throws `BusError("conflict")` on mismatch.
  - Exposed on CLI (`peer-bus label-msg <id> [k=v] [--unset k] [--if-label k=v]`, with `"unset"` and `"if-label"` in `CLI_MULTI_FLAGS`) and on existing `peer_label` MCP/`omp` tool (optional `message_id`, `set`, `unset`, `if_match` — keeping **8 MCP tools**).
- [ ] Messages accept optional structured `data` (plain JSON object, `<= 16 KB` UTF-8), stored in `meta.data`, propagated through `send`, `scheduleMessage`, `WireMessage`, and `formatMessage()`; `src/ui.ts` SSE revision hash includes message `labels` so label updates refresh live.
- [ ] Additive `events` log across SQLite (`events` table), Markdown (`events.jsonl` / `${stem}.events.jsonl` with leaf lock + `events.seq` O(1) append + jittered `withFileLock` backoff), and Postgres (`bus.events` table with `pg_advisory_xact_lock(hashtext('bus.events'))` for strict commit-order `seq`, single-CTE `session.status_changed` on actual transitions only, `mapPgError` updated).
- [ ] Event rows store `(seq, ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload)`, strip `data_base64` from attachment metadata, enforce DM privacy via `visibleToId`, and are pruned by `pruneAll(days)` (`PruneReport.events`).
- [ ] `peer-bus tail --json [--since <seq>] [--channel <c>] [--types message,task,session] [--once] [--interval 0.25] [--as <me>]` emits pure NDJSON to stdout (no banner on stdout; omitting `--since` starts at current max `seq`; `--since 0` replays all).

### US-004: Claude Code Native Lifecycle Hooks — P1
**Description:** As a Claude Code (or DeepSeek Harness `dsh-hooks-claude-code`) user, I want `peer-bus setup` to wire native Claude Code hooks so sessions register automatically, receive urgent `steer` messages mid-turn with near-zero overhead, and catch up on unread DMs at `Stop` without looping.

**Acceptance Criteria:**
- [ ] New `src/claude.ts` implements `peer-bus hook claude` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`) + `peer-bus claude-watch` using lock-free per-message spool directories under `~/.peer-bus/claude/{steer,pending}/<safeSessionId>/`.
- [ ] `PreToolUse` zero-boot fast-path: Unix command in `~/.claude/settings.json` uses a POSIX guard (`[ -d "$HOME/.peer-bus/claude/steer" ] && [ -n "$(ls -A "$HOME/.peer-bus/claude/steer" 2>/dev/null)" ] && exec ... || printf '{}\n'`) running in `<5ms` with **0 JS boot / 0 DB calls** when idle; `bin/bus.ts` also routes `hook` before `maybeReexecUnderBun` for local-only `PreToolUse`.
- [ ] When a pending `steer` exists during `PreToolUse`, Claude Code hook drains it atomically and blocks non-`peer-bus` tools (`permissionDecision: "deny"`, `permissionDecisionReason: "[peer-bus STEER] ..."`) so destructive tool calls are genuinely halted mid-turn (allowing `peer_*` / `mcp__peer-bus__*` tools through with `additionalContext`).
- [ ] `Stop` and `UserPromptSubmit` drain **both** `steer` and `pending` spools; `Stop` exits `{}` immediately when `payload.stop_hook_active === true` (zero infinite loops) and returns `{ decision: "block", reason }` when urgent unread/pending `ask`/`steer` exist.
- [ ] `claude-watch` walks ancestor PIDs on Unix (`ps -o ppid=,comm=`) to track the real `claude` parent process (never the ephemeral `sh -c` hook shell), falling back to session idle TTL if no ancestor is found.
- [ ] `~/.peer-bus/claude/active.json` is keyed primarily by `claudePid` (with `cwd` secondary fallback for single-session setups) so concurrent Claude Code sessions in the same repo never hijack each other's identity; `src/mcp.ts` cleans up any temporary fallback `beatTimer` once hook identity binds.
- [ ] `peer-bus setup --only claude-code` non-destructively merges hooks (`matcher: ".*"` — valid regex in both Claude Code and `dsh-hooks-claude-code`) into `~/.claude/settings.json` and adds `--hook-managed` to Claude Code MCP args; `uninstall` removes only `peer-bus` hooks even if `~/.claude.json` was already removed; `doctor` verifies hook + MCP health.

### US-005: Hermes Agent Native Setup & Diagnostics — P2
**Description:** As a Hermes Agent user, I want `peer-bus setup`, `uninstall`, and `doctor` to configure and verify `peer-bus` inside `~/.hermes/config.yaml` automatically without mangling existing YAML settings.

**Acceptance Criteria:**
- [ ] `"hermes"` added to `HarnessId`, `ALL_HARNESSES`, `parseHarnessList`, `runSetup`, `runUninstall`, and `runDoctor` (`inspectHarnessHealth` handles YAML before JSON fallback).
- [ ] Detection respects `env.homeDir` (`join(env.homeDir, ".hermes")` and `join(env.homeDir, ".local", "bin", "hermes")`).
- [ ] Zero-dependency line-preserving YAML editor (`upsertHermesMcpYaml` / `removeHermesMcpYaml`) cleanly handles: fresh file creation, `mcp_servers: {}`, `mcp_servers: null` / `~`, commented `# mcp_servers:`, quoted `"peer-bus":`, sibling stdio/SSE entries, unmanaged subkeys under `peer-bus:` (`env:`, `timeout:`, `tools:`), `clearStoreEnv` when switching backends, and emitting `mcp_servers: {}` (never bare `mcp_servers:` -> Python `None`) when removing the last server.
- [ ] `doctor` inspects up to the first 4 KB of the resolved `hermes` binary (binary-safe, never slurping large executables) and prints a clear actionable hint when it wraps `docker exec` (e.g. `hermes-serve`).

### US-006: Concurrency/Chaos Stress Suite & Live Multi-Harness E2E Runner — P1
**Description:** As the maintainer cutting `v1.5.0`, I want an automated concurrency/chaos test suite and a repeatable, strictly isolated live multi-harness E2E verification script covering **Claude Code, Codex, `agy`, `omp`, OpenCode** (and Hermes) so I have hard proof every harness works together before tagging.

**Acceptance Criteria:**
- [ ] New `test/concurrency.test.ts` runs against SQLite, Markdown, and real Postgres (`PEER_BUS_TEST_PG_URL` using a dedicated ephemeral test database — never touching production `bus.*` tables):
  - 10 concurrent `claimTask` calls → strictly 1 winner, 9 `null`, 0 lock/serialization crashes (using independent client connections on Postgres so pool `max: 2` doesn't mask contention).
  - 10 concurrent `updateMessageLabels` CAS calls → strictly 1 winner, 9 `conflict` errors.
  - Concurrent `holdTask` vs `completeTask`/`renewTask` and 2-way `approveTask` races → strictly epoch-fenced.
  - 50-op concurrent spool-directory write/drain stress → 0 dropped messages, 0 torn JSON.
- [ ] New `scripts/e2e-harnesses.ts` defaults to an isolated temporary SQLite store (`/tmp/peer-bus-e2e-<ts>/bus.sqlite`) and uses explicit per-harness config isolation (preserving user OAuth credentials while overriding MCP/hook configs cleanly: `claude --mcp-config <tmp> --settings <tmp>`, `codex -c ...`, `OPENCODE_CONFIG`, `omp` env with isolated `PEER_BUS_SOCKET`, `agy` isolated workspace `.agents/hooks.json` / `--settings`), aborting immediately if any store resolves to Postgres unless `--allow-postgres` is explicitly passed against a test DB.
- [ ] Verifies live across discovered local binaries (`PATH` / `$HOME/.local/bin`): **Claude Code, Codex, `agy`, `omp`, OpenCode** (+ Hermes check with explicit PASS/SKIP), exercising MCP tool count (`8`), roster, cross-harness `ask`→`reply`, wakeup/`steer`, `hold`→`approve`→`complete`, CAS `--if-label`, `tail --json`, and strict `finally` teardown with 0 orphan PIDs/conversations/files.

---

## 4. Functional Requirements

- **FR-1:** `src/index.ts` (`omp`) MUST accept an optional test-isolation config parameter `peerBus(pi, options?)`, track `busy` via `agent_start`/`agent_end`, deliver `steer` while `busy` with `{ triggerTurn: true, deliverAs: "steer" }`, `ask` while `busy` with `{ triggerTurn: true, deliverAs: "followUp" }`, idle `ask`/`steer` with `{ triggerTurn: true }`, and `note`/`reply` with `{ deliverAs: "nextTurn" }`, and clean up timers/waiters in `session_shutdown`.
- **FR-2:** CLI MUST support `peer-bus steer <to> <text>` (including `--in`/`--at` scheduling, `--channel`, `--label`, `--attach`, `--as`, `-` stdin; rejecting conflicting `--kind`) and `omp` MUST support `/peers steer <to> <text>`.
- **FR-3:** `agy` and Claude Code MUST store queued messages in lock-free per-message spool directories (`~/.peer-bus/<harness>/{steer,pending}/<safeId>/<zeroPaddedMsgId>.json`). `agy` MUST inject mid-turn steers via `PreInvocation` `injectSteps` (never `decision: "allow"` on `PreToolUse`).
- **FR-4:** `BusErrorCode` MUST include `"invalid_state" | "permission_denied" | "conflict" | "not_found"`. `TaskStatus` MUST include `"waiting_human"`, `BusStats` MUST include `waiting_human_tasks`, and `holdTask` / `approveTask` / `rejectTask` MUST enforce epoch fencing, pause leases while held, prevent self-approval/self-rejection unless CLI `--force`, and reject `claimTask`/`renewTask`/`completeTask`/`failTask`/`releaseTask` on `waiting_human` with `invalid_state`.
- **FR-5:** Approval/rejection owner notification MUST run post-commit using preserved `requested_by_id`, treat offline/unresolvable owners as non-fatal warnings, and push immediately to connected local `omp` sessions in `daemon-engine.ts`.
- **FR-6:** `peer_tasks` MCP tool schema MUST remain part of the **8** existing MCP tools (`hold`/`approve`/`reject` actions; `--force` MUST NOT be exposed in MCP/`omp`). Total MCP tool count MUST remain strictly **8**.
- **FR-7:** `updateMessageLabels(id, me, { set?, unset?, ifMatch? })` MUST enforce DM visibility (`not_found`), support absence assertions (`""`/`null`) via `normalizeLabelConditions()`, reject overlapping `set`/`unset`, enforce `MAX_LABELS` post-merge, and throw `BusError("conflict")` atomically on mismatch across SQLite, Markdown, and Postgres.
- **FR-8:** Messages MUST accept optional `data` (plain JSON object, `<= 16_384` UTF-8 bytes) stored in `meta.data`, propagated across `send`, `scheduleMessage`, `WireMessage`, and `formatMessage()`; `src/ui.ts` SSE revision hash MUST include message `labels`.
- **FR-9:** Additive `events` store MUST store `(seq, ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload)`, strip `data_base64`, enforce DM privacy via `visibleToId`, prune aged rows in `pruneAll(days)`, serialize Postgres `seq` commit order via `pg_advisory_xact_lock`, use a single CTE for Postgres `heartbeat`/`setStatus` transition detection, and use a leaf-locked O(1) `events.seq` append log in Markdown (supporting single-file `${stem}.events.jsonl`).
- **FR-10:** `peer-bus tail --json` MUST stream pure NDJSON (`--since`, `--channel`, `--types`, `--once`, `--interval >= 0.1s`, `--as`) with zero stdout banner noise and clean `SIGINT`/`SIGTERM` shutdown.
- **FR-11:** `peer-bus setup --only claude-code` MUST merge `SessionStart`, `UserPromptSubmit`, `PreToolUse` (POSIX zero-boot fast-path guard + `matcher: ".*"`), and `Stop` hooks into `~/.claude/settings.json` and wire `--hook-managed` MCP args. `peer-bus hook claude` MUST respect `stop_hook_active === true`, use `{ hookSpecificOutput: { hookEventName, additionalContext } }` / `{ permissionDecision: "deny", permissionDecisionReason }`, and bind `active.json` primarily by ancestor `claudePid`.
- **FR-12:** `peer-bus setup --only hermes` MUST edit `~/.hermes/config.yaml` cleanly across all YAML edge cases (`{}`, `null`, comments, unmanaged subkeys, `clearStoreEnv`, last-entry removal -> `mcp_servers: {}`) and detect Docker-wrapped `hermes` via bounded 4 KB read in `doctor`.
- **FR-13:** `package.json` MUST keep **0 runtime `dependencies`**, add `typescript` + `@types/node` to `devDependencies` and `"typecheck": "tsc --noEmit"`, and `.github/workflows/ci.yml` MUST run `typecheck`, `build`, Node tests, Bun tests, and real `postgres:16-alpine` tests (Bun-only step).

---

## 5. Non-Goals (Out of Scope for `v1.5.0`)

- **No Supervisor Mode features in `v1.5.0`:** Per-session live `todos` checklists, auto-capturing `TodoWrite`/`update_steps`, interactive Web UI write buttons (Approve/Steer buttons), and opt-in bearer-token remote bind on `peer-bus ui` are explicitly deferred to **`v1.6.0` (Supervisor Mode)**. `peer-bus ui` stays strictly read-only loopback in `v1.5.0` (displaying a read-only `Awaiting Human Approval` strip when `waiting_human` tasks exist).
- **No 4th message kind (`tell`):** Strictly keep `note` / `ask` / `steer` (+ `reply`).
- **No external SaaS connectors:** No Slack, GitHub, or Linear sync.
- **No channel RBAC/ACL grants.**
- **No Rust rewrite:** Reserved for `v2.0.0`.
- **No custom Docker host-bridge hacks** for containerized Hermes inside core `peer-bus`.
- **No secrets, credentials, personal paths, or hostnames** committed anywhere in code, docs, PRD, or tests.

---

## 6. Architectural Decisions (Resolved from Adversarial Critic Review)

1. **`agy` mid-turn steering uses `PreInvocation`, NOT `PreToolUse`:** Antigravity's `PreToolUse` schema requires `decision` and lacks `injectSteps` (emitting `decision: "allow"` on `*` would silently bypass tool permission prompts). `PreInvocation` fires before *every* LLM step inside an Antigravity tool loop and natively supports non-destructive `injectSteps`, giving safe, zero-bypass mid-turn steering.
2. **Claude Code `PreToolUse` uses a POSIX zero-boot shell guard + `deny` on non-`peer-bus` tools:** `dist/bus.js` cold-starts in ~73–218ms, so invoking JS on every tool call would add unacceptable drag. Guarding `PreToolUse` in `settings.json` with a POSIX spool-directory check keeps idle overhead at ~2ms (0 JS boot, 0 DB calls). When an urgent `steer` IS queued, denying non-`peer-bus` tools with `permissionDecisionReason: "[peer-bus STEER] ..."` genuinely halts risky commands before execution while allowing `peer_*` tools through.
3. **Lock-free per-message spool directories (`{steer,pending}/<safeId>/<zeroPaddedMsgId>.json`):** Eliminates the single-file read-modify-write + `rmSync` race where concurrent arrivals between hook read and file delete were permanently lost.
4. **Self-approval guard & MCP policy:** The session that called `hold` cannot self-approve or self-reject its own `waiting_human` task (`permission_denied`). `--force` exists only on the CLI (never in MCP/`omp`). `decided_by_agent` is recorded in `meta.approval` for full auditability.
5. **Additive `events` table with commit-order serialization:** `bus.events` (SQLite/Postgres) + leaf-locked `events.jsonl` (Markdown) directly powers `tail --json` in `v1.5.0` and Supervisor SSE in `v1.6.0`, strips `data_base64`, enforces DM privacy via `vis_from_id`/`vis_to_id`, prunes in `pruneAll()`, and uses `pg_advisory_xact_lock` in Postgres so concurrent transactions never expose out-of-order `seq` gaps.
6. **Dedicated ephemeral database for real Postgres tests:** Since `schema.sql` and `PostgresBusStore` target schema `bus`, real Postgres tests run against a dedicated CI database (`postgres:16-alpine`) or ephemeral local test database — never against a shared production database.

---

## 7. Test Architecture & Release Gates (Zero-Rushing Standard)

`v1.5.0` MUST NOT be merged to `main` or tagged until **ALL 6 gates** are 100% green:

| Gate | Command / Mechanism | Requirement |
|---|---|---|
| **G1. Static Types & Bundle** | `bun run typecheck && bun run build` | 0 TS errors; clean `dist/bus.js`, `dist/mcp.js`, `dist/daemon.js`; 0 runtime `dependencies` in `package.json` |
| **G2. Full Node Suite** | `HOME=/tmp bun run test` | 100% pass across all test files (including new `omp`, `claude`, `hermes`, `events`, `concurrency`, `approvals` suites) |
| **G3. Full Bun Suite** | `HOME=/tmp bun --bun run test` | 100% pass with identical test count |
| **G4. Real Postgres Integration** | `PEER_BUS_TEST_PG_URL=... bun --bun run test test/postgres-live.test.ts test/concurrency.test.ts` (+ GitHub Actions `postgres:16-alpine`) | Full store contract + concurrency + CAS + approval + event-stream tests pass against **real Postgres** |
| **G5. Local UI Visual Check** | Local maintainer Playwright check on `peer-bus ui` (1280×800 & 375×812; kept outside Vitest CI) | Conditional `waiting_human` approval banner renders cleanly above the 4 task columns; 0 console errors; 0 overflow |
| **G6. Live Multi-Harness E2E** | `bun scripts/e2e-harnesses.ts` on isolated temp SQLite store | Real local **Claude Code, Codex, `agy`, `omp`, OpenCode** (+ Hermes status) pass roster, `ask`→`reply`, wakeup/`steer`, task `hold`→`approve`→`complete`, CAS `--if-label`, `tail --json`, and strict 0-orphan teardown |

---

## 8. Success Metrics

| Metric | Baseline (`v1.4.1`) | Target (`v1.5.0`) | Verification |
|---|---|---|---|
| Runtime npm dependencies | `0` | `0` | `package.json` check |
| MCP tool count | `8` | `8` (zero tool bloat) | `test/mcp.test.ts` exact assertion |
| TypeScript static check | None (`304` raw errors) | `0` errors (`tsc --noEmit`) | `bun run typecheck` in CI |
| `omp` extension coverage | `0` tests | `>= 10` tests covering delivery modes & lifecycle | `test/omp.test.ts` |
| Real Postgres CI tests | `0` (mock only) | Full store + concurrency suite on `postgres:16-alpine` | `.github/workflows/ci.yml` |
| Claude `PreToolUse` idle overhead (Unix) | N/A | `< 15ms` end-to-end (~2ms POSIX fast-path), 0 DB calls | `test/claude.test.ts` |
| Concurrency race violations (10 parallel workers) | Untested | `0` double-claims, `0` CAS lost updates, `0` spool drops | `test/concurrency.test.ts` |
| Live multi-harness E2E pass rate | 1 harness (`agy`) | 5/5 local CLIs (`claude`, `codex`, `agy`, `omp`, `opencode`) + Hermes check | `scripts/e2e-harnesses.ts` |

---

## 9. Resolved Sign-Off Decisions

1. **Configurable MCP `approve` / `reject` policy (`approvalPolicy`):** Default `"any_peer"` (CLI + MCP/`omp` allowed, self-approval always blocked, `decided_by_agent` logged). Controllable via `PEER_BUS_APPROVAL_POLICY=human_only` or `"approvalPolicy": "human_only"` in `~/.config/peer-bus/config.json` to lock `approve`/`reject` strictly to CLI/human (`permission_denied` over MCP/`omp`).
2. **Claude Code `PreToolUse` steer mode:** Denies non-`peer-bus` tools once (`permissionDecision: "deny"`, `permissionDecisionReason: "[peer-bus STEER] ..."`) and drains the spool so risky commands halt immediately while `peer_*` tools pass with `additionalContext`.

---

## 10. Ordered Slices

| # | Slice | Stories | Priority | Depends on | Ticket |
|---|---|---|---|---|---|
| 1 | True `steer`/`followUp` delivery, atomic spools, `omp` tests, `typecheck` & real Postgres CI | US-001 | **P0** | — | [01-true-steer-and-omp-tests.md](./v1.5-coordination-parity/01-true-steer-and-omp-tests.md) |
| 2 | Human approval gates on tasks (`waiting_human`: `hold`/`approve`/`reject`) | US-002 | P1 | 1 | [02-human-approval-gates.md](./v1.5-coordination-parity/02-human-approval-gates.md) |
| 3 | CAS label updates (`--if-label`), structured `data`, & unified event stream (`tail --json`) | US-003 | P1 | 2 | [03-cas-labels-and-event-stream.md](./v1.5-coordination-parity/03-cas-labels-and-event-stream.md) |
| 4 | Claude Code native lifecycle hooks (`dsh-hooks-claude-code` compatible) | US-004 | P1 | 1 | [04-claude-code-hooks.md](./v1.5-coordination-parity/04-claude-code-hooks.md) |
| 5 | Hermes Agent native `~/.hermes/config.yaml` setup & diagnostics | US-005 | P2 | — | [05-hermes-setup-and-parity.md](./v1.5-coordination-parity/05-hermes-setup-and-parity.md) |
| 6 | Concurrency/chaos stress suite, live multi-harness E2E runner & release sync | US-006 | P1 | 1, 2, 3, 4, 5 | [06-multi-harness-e2e-and-chaos-suite.md](./v1.5-coordination-parity/06-multi-harness-e2e-and-chaos-suite.md) |
