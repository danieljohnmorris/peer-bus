---
artifact: prd
version: "1.1"
created: 2026-12-07
updated: 2026-12-07
status: reviewed-and-revised
project: peer-bus
target_release: v2.0.0
---

# PRD: Board-Inspired Coordination Primitives for `peer-bus`

## Overview

### Problem Statement
`peer-bus` v1.3.0 gives `omp`, Antigravity (`agy`), and MCP-compatible coding agents live session presence (`working`/`idle`) and automatic push wakeups across SQLite, Markdown, and Postgres/Neon. However, when running 2–5 parallel `omp` and `agy` sessions across real coding workflows, five concrete friction points recur:

1. **Work collisions & orphaned tasks:** Sessions have no atomic way to claim work, hold a timed lease, fence stale writers on timeout/crash, or chain dependent steps (`needs`).
2. **Noisy flat broadcasts & fragmented threads:** All broadcasts hit `all` with no channel scoping, no key-value labels, and only single-hop `reply_to` pointers rather than navigable multi-agent threads.
3. **No deferred triggers:** Agents cannot schedule a future follow-up reminder (e.g., "re-check CI in 5 minutes") without keeping a turn or shell command blocked.
4. **Terminal-only observability:** Tracking 4+ live sessions, multiple threads, and claimed tasks via `peer-bus tail` becomes hard to scan for the human operator.
5. **Reply-loop chatter & awkward artifact handoffs:** Agents wake idle peers just to send `"Got it, thanks!"` acks, and sharing screenshots, diffs, or logs requires pasting raw blobs into `text`.

### Solution Summary
Add five vetted, zero-dependency coordination primitives inspired by Vercel Board (`@vercel/board`) directly into `peer-bus` across **six small vertical slices** — preserving `peer-bus`'s core advantages (native `omp` Unix-socket push, `agy` hooks/sidecar wakeups, zero runtime npm dependencies, Node 22.13+ & Bun parity, DM privacy isolation, and SQLite/Markdown/Postgres backend parity):

1. **Claimable Task Queue** with atomic TTL leases, monotonic fencing epochs (`claim_lost`), and dependency gating (`needs`) — **P0 (Slice 1)**.
2. **Channels, Full Threads & Key-Value Labels** with non-breaking per-session channel subscriptions and channel-aware reply routing — **P1 (Slice 2)**.
3. **Scheduled / Deferred Messages** stored outside monotonic cursors and atomically materialized when due — **P1 (Slice 3)**.
4. **Zero-Dep Local Web Inspector (`peer-bus ui`)** served over loopback `node:http` + SSE with DNS-rebinding & strict CSP defenses — **P1 (Slice 4)**.
5. **Non-Waking Reactions** (`peer_react` / `peer-bus react`) to eliminate reply-loop token burn — **P2 (Slice 5)**.
6. **Bounded Message Attachments** (`--attach` / `peer-bus attach` / safe UI preview) with symlink-safe secret guardrails — **P2 (Slice 6)**.

See [vetting-board-ideas.md](./vetting-board-ideas.md) for the ICE/MoSCoW scoring and DUFV/PESTEL risk scan that selected these capabilities and cut four cloud/SaaS features.

### Target Users
- **Primary:** Solo developer operating parallel `omp` and `agy` sessions (plus optional Claude Code / Codex / Cursor / OpenCode sessions) locally or across personal machines via Postgres/Neon.
- **Secondary:** Open-source `peer-bus` users running multi-agent local workflows via npm/Bun with zero cloud lock-in.

---

## Goals & Success Metrics

### Goals
1. Eliminate duplicate edits and orphaned work across concurrent `omp` and `agy` sessions via atomic task leasing and epoch fencing.
2. Reduce broadcast noise and turn-wake waste through scoped channels, full thread retrieval, and non-waking reactions.
3. Enable asynchronous delayed follow-ups across `omp` and `agy` without holding agent turns open or losing messages behind read cursors.
4. Provide live, zero-dependency human observability over sessions, threads, tasks, and scheduled queues.
5. Preserve 100% backward compatibility with v1.3.0 stores, DM privacy isolation, CLI commands, MCP tool signatures, and zero runtime dependencies.

### Success Metrics (Target Release: v2.0.0)

| Metric | Current Baseline (v1.3.0) | Target (v2.0.0) | Target Timeline | Verification Method |
|---|---|---|---|---|
| Runtime npm dependencies | `0` (`package.json`) | `0` (strict invariant) | Every slice (Slices 1–6) | Automated check on `package.json` + standalone `dist/` run |
| Storage backend parity | 3/3 (SQLite, Markdown, Postgres) | 3/3 across all 6 slices | Every slice (Slices 1–6) | `HOME=/tmp bun run test` (Node) & `HOME=/tmp bun --bun run test` (Bun) |
| Duplicate task claim rate under concurrency | N/A | `0` double-claims across 10 concurrent claimers; 100% `claim_lost` rejection on stale epoch | Slice 1 (P0) | Concurrency & fencing tests on SQLite + Markdown + Postgres mock |
| MCP tool schema budget | 5 tools | `<= 8` tools total (`+peer_tasks`, `+peer_schedule`, `+peer_react`) | Slices 1, 3, 5 | `test/mcp.test.ts` exact `tools/list` count assertion |
| Scheduled message cursor-skip rate | N/A | `0` skipped messages when newer immediate messages arrive first | Slice 3 (P1) | Cursor-skip & concurrency regression tests in `test/store.test.ts` |
| DM isolation regressions | 0 (`test/mcp.test.ts`) | `0` leaks across `thread_id`, `peer_react`, `peer_schedule`, and `#channel` replies | Slices 2, 3, 5 | Negative access-control tests in `test/mcp.test.ts` |
| v1.3.0 store upgrade compatibility | Baseline | 100% v1.3.0 SQLite & Markdown fixtures migrate and read cleanly | Slice 2 (P1) | Upgrade fixture tests in `test/store.test.ts` |
| Web Inspector security & responsiveness | N/A | `127.0.0.1` default, `Host`-header `403` defense, `script-src 'self'` CSP, 0 XSS, 0 console errors, 0 horizontal overflow at 375px & 1280px | Slice 4 (P1) | `test/ui.test.ts` + headless viewport verification |
| Automated test coverage | 37 tests across 4 files | All 37 baseline tests pass + explicit tests covering FR-1 through FR-27 | Every slice (Slices 1–6) | Vitest under Node & Bun + `dist/bus.js` / `dist/mcp.js` smoke tests |

### Non-Goals
- **No schema-validated payload registry (`--schema`):** Avoids shipping a custom zero-dep JSON Schema engine; `labels` + `meta` JSON covers structured metadata.
- **No two-way Slack, GitHub, or Linear sync:** Violates local-first, zero-secrets, no-cloud-dependency design; users needing team SaaS sync should use Vercel Board or dedicated MCPs.
- **No outbound serverless HTTP watchers/webhooks:** `peer-bus` wakes local `omp`/`agy` sessions, not remote HTTP routes.
- **No multi-user OIDC auth, RBAC, or per-session cryptographic grants:** `peer-bus` remains explicitly a single-user trusted-peer bus.
- **No write mutations in `peer-bus ui` v2.0:** The local web inspector is read-only (`GET`/`HEAD` only).
- **No task-level attachments in v2.0:** Attachments are scoped cleanly to messages (`messages.meta.attachments`) in v2.0.
- **No secrets, credentials, personal data, or environment-specific hosts/URLs** committed to code, tests, docs, or fixtures.

---

## User Stories

### US-001: Atomic Claimable Task Queue with Leases & Dependencies — P0 (Slice 1)
**Description:** As an operator running parallel `omp` and `agy` sessions, I want agents to create, claim, renew, complete, fail, or release shared tasks with timed leases, fencing epochs, and `needs` dependencies so two sessions never duplicate work and crashed sessions automatically release stale work.

**Acceptance Criteria:**
- [ ] Given 10 concurrent callers invoking `claimTask` on the same open task (or next ready task), exactly one succeeds (`epoch` incremented to `1`) and the remaining nine receive `null` (pool claim) or `task_already_claimed` (targeted claim) across SQLite and Markdown, and Postgres SQL uses `FOR UPDATE SKIP LOCKED` verified via injectable mock `DbClient`.
- [ ] Given a claimed task whose `lease_expires_at <= now`, a second caller can reclaim it (`epoch` increments to `2`), and any subsequent `renewTask`/`completeTask`/`failTask`/`releaseTask` call from the first caller with `epoch: 1` fails without mutation carrying `BusError.code === "claim_lost"`.
- [ ] Given task B with `needs: [A]`, task B is excluded from `listTasks({ status: "ready" })` and `claimTask()` while task A is `open`, `claimed`, `failed`, or `cancelled`, and becomes claimable immediately after task A transitions to `completed`.
- [ ] `createTask` rejects nonexistent, non-positive, or duplicate `needs` IDs deterministically before write; a shared `detectDependencyCycle()` helper is unit-tested against direct and transitive cycles (`A -> B -> A`).
- [ ] `listTasks` status buckets `ready`, `blocked`, and `claimed` (active lease `lease_expires_at > now` only) are strictly disjoint; `cancelTask` refuses already-terminal (`completed`/`failed`) tasks; `prune()` never deletes a terminal task still referenced in `needs` by any surviving task.
- [ ] `peer-bus tasks run [<id>] ... -- <cmd...>` claims a task, auto-renews the lease (with `PEER_BUS_TASK_RENEW_MS` test override), kills the child (`SIGTERM` -> `SIGKILL`) and exits non-zero if `renewTask` returns `claim_lost`, releases on `SIGINT`/`SIGTERM`, marks `completed` on exit 0, or marks `failed` on non-zero exit.
- [ ] `bin/bus.ts` `parseArgs` cleanly supports repeatable `--label`, `--` command separation (`afterDash`), and `--label=k=v` (`indexOf("=")`).
- [ ] Exposed via CLI (`peer-bus tasks ...`), MCP (`peer_tasks`, 6 tools total after Slice 1), and `omp` (`peer_tasks` + `/tasks` + daemon wire protocol with `DaemonReply.errorCode`), with startup instructions updated in `src/mcp.ts`, `src/setup.ts`, `src/agy.ts`, and `src/index.ts`.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

### US-002: Scoped Channels, Multi-Hop Threads & Key-Value Labels — P1 (Slice 2)
**Description:** As a developer coordinating multiple workstreams, I want messages to support optional channels (`#backend`), automatic root `thread_id` propagation, `key=value` labels, and channel subscriptions so agents can filter relevant discussions without losing unread DMs or leaking private conversations.

**Acceptance Criteria:**
- [ ] Sending with `channel: "auth/api"` or `to: "#auth/api"` / `to: "channel:auth/api"` stores `to_id: null, channel: "auth/api"` and rejects malformed slugs.
- [ ] Replying to message `#10` sets `thread_id: 10`; replying to `#11` propagates `thread_id: 10`; replying to a broadcast (`original.to_id === null`) in `mcp.ts`, `index.ts`, or `bin/bus.ts` preserves broadcast/channel delivery (does NOT silently turn `#auth/api` replies into private DMs!).
- [ ] `getThread(10)` or `getThread(12)` returns `[#10, #11, #12]` in ascending `id` order; in MCP/`omp`, every row is filtered through `canAccessMessage` so private DMs or private replies never leak to bystanders.
- [ ] `peer_receive` rejects `unread_only: true` combined with ad-hoc query filters (`channel`, `thread_id`, `labels`, `search`) so persistent `cursors.last_id` never skips unread direct messages.
- [ ] Channel subscriptions (`channels: string[] | null` on `SessionRow`, updated via `peer_label` in BOTH MCP and `omp`, preserving `label` when only `channels` is passed and vice versa, and preserved across `MarkdownBusStore.heartbeat()`) filter both `send()` broadcast `recipients` (including `daemon.ts` instant push) and `poll()` by exact or slash-prefix match (`auth` matches `auth` and `auth/api`), while always delivering direct DMs and unchannelled `all` broadcasts.
- [ ] Legacy v1.3.0 SQLite DBs and Markdown logs migrate cleanly (strict SQLite order: tables -> `PRAGMA table_info` + `ALTER TABLE` -> indexes on new columns; Postgres `thread_id` is plain indexed `bigint` without `ON DELETE SET NULL`).
- [ ] Zero new MCP tools added in Slice 2 (still 6 tools total); startup instructions updated for channels/threads.

### US-003: Scheduled / Deferred Messages Without Cursor Skips — P1 (Slice 3)
**Description:** As an agent or developer, I want to schedule a message for future delivery (`--in 5m` or ISO `deliver_at`) so an `omp` or `agy` session wakes up later to check CI or perform a handoff without holding a process open or getting skipped by read cursors.

**Acceptance Criteria:**
- [ ] `scheduleMessage()` stores pending rows in a dedicated `scheduled_messages` store (NOT `messages`), canonicalizes `deliver_at` to UTC millisecond ISO-8601 (`new Date(ms).toISOString()`), resolves direct targets (`last`, session name/id) at creation time (failing fast on invalid/ambiguous targets), enforces `canAccessMessage` on `reply_to`, and rejects simultaneous `deliver_in_seconds` + `deliver_at` or out-of-range delays (`< 1s` or `> 30d`).
- [ ] Cursor-skip regression test: schedule S1 at `t=0` for `t+2s`, send immediate M1 at `t=0.5s` and poll (advancing `cursors.last_id` past M1); at `t+2.5s`, calling `poll()` materializes S1 into `messages` with a fresh `id > M1.id` and delivers S1 cleanly.
- [ ] Concurrency test: 10 parallel `materializeDue()` calls on 1 due scheduled row deliver it **exactly once** (1 row in `messages`, 1 `delivered` schedule); SQLite transaction is 100% synchronous; Markdown invokes `materializeDue()` before acquiring `cursorsFile` lock using lock order `scheduledFile -> messagesFile`.
- [ ] `daemon.ts` (when `attached.size > 0`) and `agy-sidecar` call `materializeDue()` ONCE per poll tick (passing `{ materialize: false }` to inner per-session `poll()` calls) to avoid N+1 transactions on Neon.
- [ ] MCP `peer_schedule` (`create`/`list`/`cancel`, scoped to caller's own schedules; 7 MCP tools total after Slice 3) + `peer_send` shorthand (`deliver_in_seconds`/`deliver_at`) + CLI `schedule`/`send --in`/`scheduled list|cancel` + `omp` `peer_schedule` all pass tests; cancelled rows never materialize.

### US-004: Zero-Dependency Local Web Inspector (`peer-bus ui`) — P1 (Slice 4)
**Description:** As the human operator, I want a local browser inspector (`peer-bus ui`) showing the live session roster, channels/threads, claimable task board with lease countdowns, and scheduled queue so I can monitor parallel `omp` and `agy` sessions at a glance.

**Acceptance Criteria:**
- [ ] `peer-bus ui [--port 4173] [--host 127.0.0.1] [--allow-remote] [--open]` runs purely on `node:http`, bundles cleanly into `dist/bus.js`, and loads zero external CDN assets.
- [ ] Security: defaults strictly to `127.0.0.1`; refuses non-loopback `--host` without `--allow-remote`; returns `403` when `Host` header is non-loopback (unless `--allow-remote`); returns `405` for non-`GET`/`HEAD` requests; sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and strict CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'` (serving `/app.js` and `/app.css` from `src/ui.ts`); renders all store data with DOM `textContent` (zero XSS).
- [ ] Live updates without filter clobbering or Neon waste: `GET /api/events` runs `materializeDue()` + lightweight revision check every 1.5s **only while `sseClients.size > 0`** (0 store calls when 0 clients connected) and emits `event: changed` (`{ rev }`), prompting the browser to re-fetch `GET /api/snapshot?<active-filters>`.
- [ ] **UI checks (verifiable headlessly):**
  - **Route + state:** `GET /` against a seeded SQLite store containing 2 live sessions (`omp` working + `agy` idle), 2 channels (`dev`, `auth/api`), a 3-message thread with labels + literal `<script>window.__xss=1</script>` text, 4 tasks (`ready`, `claimed` with active lease countdown, `blocked` by `needs`, `completed`), and 1 pending schedule.
  - **Observable result:** Roster renders both sessions with harness/status badges; Messages tab filters by channel, label, and search without losing active filters on SSE refresh, and expands the 3-message thread; Tasks tab shows all 4 disjoint status groups with live ticking lease countdown and epoch badge; Scheduled tab displays the pending schedule; `<script>` renders as plain escaped text and `window.__xss` stays `undefined`.
  - **Viewports:** Verified at desktop (`1280x800`) and mobile (`375x812`).
  - **No regressions:** Zero console errors, zero uncaught page errors, zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`) at both 1280px and 375px.
  - **Evidence:** Automated `test/ui.test.ts` passes + headless Chromium/Playwright check (if installed; any screenshots saved outside git in `/tmp/`).

### US-005: Non-Waking Reactions (`peer_react`) — P2 (Slice 5)
**Description:** As an agent or developer, I want lightweight non-waking reactions (`ack`, `eyes`, `done`, `blocked`) to confirm receipt of messages without triggering idle-session wakeups or reply-loop token burn.

**Acceptance Criteria:**
- [ ] `addReaction` is idempotent on `(message_id, session_id, reaction)`, validates `<= 24` chars with no control/newline characters, checks `canAccessMessage` in MCP/`omp` (so private DM IDs cannot be probed or reacted to by bystanders), and supports `removeReaction`.
- [ ] Non-waking proof: adding/removing a reaction never inserts into `messages`, emits **0** `PeerPush` frames on the `omp` Unix socket, and triggers **0** `agentapi` / `agy --resume` wakeups (explicitly verified in `test/agy.test.ts` and daemon test).
- [ ] Reactions render in `formatMessage(row, meId, { reactions })` (`[reactions: ack(2), eyes(1)]`), `peer_receive`, `peer-bus inbox`, `peer-bus thread`, and `peer-bus ui` (`/api/snapshot` + `/api/thread/:id`).
- [ ] Exposed via CLI (`peer-bus react <msg-id> <reaction> [--remove]`), MCP (`peer_react`, bringing final MCP tool count to **8**), and `omp` (`peer_react` + `ReactRequest` daemon frame).

### US-006: Bounded Message Attachments & Final v2.0 Docs — P2 (Slice 6)
**Description:** As an agent or developer, I want bounded file and text-artifact attachments (`--attach`) with secret-file guardrails so screenshots, diffs, and logs can be shared safely across harnesses without pasting raw blobs into message text or leaking `.env`/keys.

**Acceptance Criteria:**
- [ ] Attaching regular files (`<= 256 KB` default via `PEER_BUS_MAX_ATTACH_BYTES`, hard ceiling `1 MB`, max `4` per message) or inline UTF-8 text artifacts via MCP stores `{ name, mime, size, sha256, inline: true, ... }` in `messages.meta.attachments` across SQLite, Postgres (verified via mock `DbClient`), and Markdown (raw bytes stored in `<md-dir>/attachments/<sha256>` with `0600` perms so `messages.md` stays human-readable).
- [ ] Guardrails: evaluates sensitive-file denylist (`.env`, `.env.*`, `.envrc`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `postgres.env`, `credentials.json`, `.aws/credentials`, `.npmrc`, `.netrc`, `secrets.*`) against **both** input path and `realpathSync()` target; MCP rejects symlinks outright and never allows overriding the denylist; CLI `--allow-sensitive` overrides denylist only; enforces `stat.size <= maxBytes` before reading and rechecks `buf.length <= maxBytes` after reading; rejects non-regular files.
- [ ] Safe display & extraction: `formatMessage` renders compact metadata `[attachments: #0 diff.patch (4.2 KB, text/x-diff)]` (never dumps base64 into context); `peer-bus attach <msg-id> <idx> --out <dest>` extracts bytes and verifies SHA-256; MCP `peer_receive({ id, attachment_index })` returns bounded UTF-8 text preview (or metadata for binaries) gated by `canAccessMessage`.
- [ ] Web Inspector `GET /api/attachment/:msgId/:idx` serves ONLY inline `data_base64` or content-addressed `<md-dir>/attachments/<sha256>` (validated `/^[0-9a-f]{64}$/`, never arbitrary filesystem `path`), renders raster images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) inline, and forces `Content-Disposition: attachment; filename="<sanitized>"` for all other types including `image/svg+xml` and `text/html`.
- [ ] `pruneAll(days)` sweeps unreferenced Markdown attachment blobs; `README.md` and `server.json` are updated for all 6 slices with zero runtime dependencies.

---

## Scope

### In Scope
- **Slice 1 (P0):** CLI `parseArgs` upgrade + Claimable Task Queue (`tasks` store API across SQLite/Markdown/Postgres, atomic leases & epoch fencing, `needs` readiness, `tasks run`, MCP/`omp` `peer_tasks` + `/tasks`, `DaemonReply.errorCode`, `prune`/`BusStats` compatibility, startup-instruction update).
- **Slice 2 (P1):** Channels, root `thread_id` propagation, `labels`, channel-aware reply routing, DM isolation on `getThread`, `unread_only` cursor safety, unified `peer_label` channel subscriptions across MCP/`omp` + `send()`/`daemon.ts` filtering, v1.3.0 upgrade fixtures.
- **Slice 3 (P1):** `scheduled_messages` store, UTC-canonical `deliver_at`, eager direct-target resolution, atomic synchronous/locked `materializeDue()` (once per daemon/sidecar tick), CLI `schedule`/`send --in`/`scheduled`, MCP/`omp` `peer_schedule`.
- **Slice 4 (P1):** Loopback `node:http` + SSE read-only Web Inspector (`peer-bus ui`) with `Host`-header DNS-rebinding protection, `script-src 'self'` CSP, zero-client SSE pause, `event: changed` filter-safe refresh, responsive 1280px/375px layout.
- **Slice 5 (P2):** Non-waking `reactions` across all 3 backends + `canAccessMessage` gating + `peer_react` (tool #8) + `peer-bus react` + UI display.
- **Slice 6 (P2):** Bounded message `attachments` (`src/attachments.ts`, symlink-safe secret denylist, Markdown sidecar blob dir + blob GC in prune, CLI `--attach`/`attach`, MCP `peer_send`/`peer_receive` text preview, safe UI `/api/attachment` endpoint) + final `README.md` & docs refresh.

### Out of Scope
- Schema-validated payloads (`--schema`).
- Two-way SaaS sync (Slack, GitHub, Linear).
- Outbound serverless HTTP watchers/webhooks.
- Multi-user OIDC auth, RBAC, or per-session ACLs.
- Write/mutation endpoints in `peer-bus ui`.
- Task-level file attachments.
- Recurring cron expressions on `peer_schedule`.
- Any runtime npm dependency in `package.json`.

### Future Considerations
- **Opt-in authenticated local UI mutations** (one-time per-launch CSRF token) — deferred until read-only UI proves daily utility.
- **Per-channel push wake overrides in `agy`** (e.g., wake idle `agy` only on `#urgent`) — deferred to v2.1.
- **SQLite FTS5 / Postgres `tsvector` full-text search** — deferred; substring search is sufficient at personal log volumes.

---

## Solution Design

### Functional Requirements

#### Slice 1 — CLI Parser Foundation & Claimable Task Queue (P0)
- **FR-1:** `bin/bus.ts` `parseArgs` must support repeatable flags (`--label`, `--attach`), separate post-`--` tokens (`afterDash`), first-`=` splitting (`--label=kind=bug` -> `"kind=bug"`; also fixed in `src/mcp.ts`), and explicit `BOOLEAN_FLAGS` registration for every new boolean flag.
- **FR-2:** `BusStore` ([`src/store/types.ts`](../src/store/types.ts)) must expose `createTask`, `getTask`, `listTasks`, `claimTask`, `renewTask`, `completeTask`, `failTask`, `releaseTask`, and `cancelTask` across SQLite, Markdown (`tasks.md`), and Postgres (`bus.tasks` with `needs jsonb not null default '[]'::jsonb`, injectable optional `DbClient` constructor parameter for unit testing).
- **FR-3:** `createTask` must validate non-empty `title` (`<= 200` chars), normalize optional `channel` (`^[a-z0-9][a-z0-9/_-]{0,63}$`) and `labels` (max 16 pairs, key `^[a-z0-9_.-]{1,32}$`, value `<= 64` chars), reject nonexistent/non-positive/duplicate `needs` IDs, and ship a shared `detectDependencyCycle()` helper.
- **FR-4:** `claimTask` must atomically transition a task that is `open` (or `claimed` with `lease_expires_at <= now`) and whose `needs` are all `completed` to `status = 'claimed'`, set canonical UTC ISO-8601 `lease_expires_at` (default `900s`, clamped `30..86400`), and increment `epoch` by `1`. SQLite transactions must be 100% synchronous (zero `await` between `BEGIN IMMEDIATE` and `COMMIT`/`ROLLBACK`); Postgres uses `FOR UPDATE SKIP LOCKED`; Markdown uses `withFileLock`.
- **FR-5:** `renewTask`, `completeTask`, `failTask`, and `releaseTask` must verify `status === 'claimed' && claimed_by_id === me.id && epoch === expectedEpoch && lease_expires_at > now` and fail without mutation throwing `BusError("claim_lost", ...)` on any mismatch. `cancelTask` must refuse already-`completed`/`failed` tasks with `validation_error`.
- **FR-6:** `listTasks` must filter by `status` (`open | claimed | ready | blocked | completed | failed | cancelled | all`), `channel` (prefix-aware), and `labels`, with `ready`, `blocked`, and `claimed` (active lease only) strictly disjoint. `prune(days)` must remain backward-compatible (returning deleted message count) alongside `pruneAll(days)` returning detailed counts, and must NEVER delete any terminal task still referenced in `needs` by any remaining task.
- **FR-7:** CLI must implement `peer-bus tasks <create|list|get|claim|renew|complete|fail|release|cancel|run>` where `tasks run` auto-renews (supporting `PEER_BUS_TASK_RENEW_MS` test override), kills the child (`SIGTERM` -> `SIGKILL`) and exits non-zero on `claim_lost`, releases on `SIGINT`/`SIGTERM`, and marks `completed`/`failed` on child exit. MCP, daemon (`DaemonReply.errorCode`), and `omp` must expose consolidated `peer_tasks` + `/tasks` in `omp`, extend `BusStats` with optional task counts, and update startup instructions in `src/mcp.ts`, `src/setup.ts`, `src/agy.ts`, and `src/index.ts`.

#### Slice 2 — Channels, Full Threads & Labels (P1)
- **FR-8:** Messages across all 3 backends must support optional `channel`, `thread_id` (plain indexed `INTEGER`/`bigint`, NO `ON DELETE SET NULL` FK on Postgres so pruning roots never severs threads), and `labels`. SQLite migrations must run in strict order: `CREATE TABLE IF NOT EXISTS` -> `PRAGMA table_info` + `ALTER TABLE` -> `CREATE INDEX IF NOT EXISTS`.
- **FR-9:** Replying (`replyTo` set) must propagate `thread_id = parent.thread_id ?? parent.id` and inherit `parent.channel` when omitted. In `src/mcp.ts`, `src/index.ts`, and `bin/bus.ts` (`reply`), replying to a broadcast (`original.to_id === null`) must preserve broadcast/channel routing (`#<channel>` or `all`) unless the caller explicitly targets a direct peer; only direct-message replies auto-route to `original.from_id`.
- **FR-10:** `send()` must accept `#<channel>` and `channel:<channel>` as recipient syntax (`to_id = null, channel = normalized`), and `BusStore` must expose `listChannels()` and `getThread(messageId)` (resilient to pruned roots). Every row returned by `getThread()` in MCP and `omp` daemon must be filtered through `canAccessMessage` (plus `resolveLocalAgySessionById` for `agy`).
- **FR-11:** `SessionRow` must expose `channels: string[] | null` (persisted in `sessions.meta.channels` on SQLite/Postgres and `StoredSession.channels` on Markdown, preserved across `heartbeat()`), updated via `setSessionChannels(sessionId, channels)` and exposed uniformly on `peer_label` in **both** MCP and `omp` (updating `channels` preserves `label` and vice versa). `send()` broadcast `recipients` (including `daemon.ts` instant push) and `poll()` must filter channel broadcasts by exact or slash-prefix match while always delivering direct DMs and unchannelled `all` broadcasts.
- **FR-12:** `peer_receive` must support optional `channel`, `thread_id`, `labels`, and `search` with **0 new MCP tools** in Slice 2, and must reject `unread_only: true` combined with ad-hoc query filters so `cursors.last_id` never skips unread DMs. CLI must expose `send #ch`/`--channel`/`--label`, `inbox`/`tail` filters, `channels`, `thread <id>`, and `subscribe`; `agy.ts` must include `[#channel]` in injected lines; startup instructions updated.

#### Slice 3 — Scheduled / Deferred Messages (P1)
- **FR-13:** All 3 backends must add `scheduled_messages` (`bus.scheduled_messages` / `scheduled_messages` / `scheduled.md` with `0600` perms) exposing `scheduleMessage`, `listScheduled`, `cancelScheduled`, and `materializeDue`.
- **FR-14:** `scheduleMessage()` must canonicalize `deliver_at` via `new Date(ms).toISOString()`, enforce delay bounds `[1s, 30d]`, reject simultaneous `deliver_in_seconds` + `deliver_at`, eagerly resolve direct targets (`last`, session name/id) at creation time (failing fast on invalid/ambiguous targets), and enforce `canAccessMessage` on `reply_to`.
- **FR-15:** `materializeDue(nowMs?)` must atomically promote due `pending` rows into `messages` with a fresh monotonic `id` (100% synchronous `BEGIN IMMEDIATE` in SQLite; `FOR UPDATE SKIP LOCKED` in Postgres; `withFileLock` in Markdown with strict lock hierarchy `scheduledFile -> messagesFile`, invoked BEFORE `cursorsFile` lock in `poll()`), guaranteeing exactly-once delivery and never skipping messages behind `cursors.last_id`.
- **FR-16:** `daemon.ts` (strictly when `attached.size > 0`) and `agy-sidecar` must invoke `materializeDue()` ONCE per poll tick and pass `{ materialize: false }` to inner per-session `poll()` calls (default `materialize: true` for standalone callers).
- **FR-17:** CLI (`schedule`, `send --in|--at`, `scheduled [list|cancel]`), MCP (`peer_schedule` scoped to caller's own schedules + `peer_send` shorthand; 7 MCP tools total), and `omp` (`ScheduleRequest` + `peer_schedule`) must expose scheduling; `pruneAll(days)` cleans old `delivered`/`cancelled`/`failed` rows (never `pending`); startup instructions updated.

#### Slice 4 — Zero-Dep Local Web Inspector (P1)
- **FR-18:** `peer-bus ui [--port 4173] [--host 127.0.0.1] [--allow-remote] [--open]` (plus testable `startUiServer(store, opts)`) must serve an embedded SPA from `node:http` bundled inside `dist/bus.js` with zero runtime dependencies and zero external CDN URLs.
- **FR-19:** `peer-bus ui` must enforce loopback-only binding by default (exit 1 on non-loopback `--host` without `--allow-remote`), return `403` on non-loopback `Host` headers (unless `--allow-remote`), return `405` on non-`GET`/`HEAD`, emit `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'` (serving `/app.js` and `/app.css` from `src/ui.ts`), and render all store text via DOM `textContent`.
- **FR-20:** `peer-bus ui` must expose `GET /api/snapshot` (filtered by `channel`, `label`, `search`, `task_status`, `limit`), `GET /api/thread/:id`, and `GET /api/events` (SSE). When `sseClients.size > 0`, the 1.5s poll loop calls `materializeDue()` + revision check and emits `event: changed` (`{ rev }`) so clients re-fetch `/api/snapshot?<active-filters>` without losing filters; when `sseClients.size === 0`, the server executes zero store queries.
- **FR-21:** The UI must render Roster, Channels/Messages/Threads, Task Board (disjoint `Ready`, `Claimed` with 1s live lease countdown + epoch, `Blocked`, `Completed/Failed/Cancelled`), and Scheduled Queue cleanly at `1280x800` desktop and `375x812` mobile with 0 console errors and 0 horizontal overflow.

#### Slice 5 — Non-Waking Reactions (P2)
- **FR-22:** All 3 backends must implement idempotent `addReaction`, `removeReaction`, and `listReactions` (`reactions` table with `ON DELETE CASCADE` + `PRAGMA foreign_keys = ON` in SQLite; `bus.reactions` in Postgres; `reactions.md` in Markdown) keyed by `(message_id, session_id, reaction)` with reaction validation (`<= 24` chars, no control chars).
- **FR-23:** Reactions must be strictly **non-waking** (zero `messages` inserts, zero `PeerPush` frames, zero `agentapi`/`agy --resume` wakeups), enforce `canAccessMessage` in MCP/`omp`, render via `formatMessage(row, meId, { reactions })` (`[reactions: ack(2), eyes(1)]`) + `peer_receive` + `inbox` + `thread` + `peer-bus ui`, and expose `peer_react` (tool #8, final cap) + `ReactRequest` in `omp` + `peer-bus react` CLI; startup instructions updated.

#### Slice 6 — Bounded Message Attachments & Final v2.0 Docs (P2)
- **FR-24:** Shared `src/attachments.ts` must validate bounded message attachments (max 4 per message, default inline cap `262144` bytes via `PEER_BUS_MAX_ATTACH_BYTES`, hard ceiling `1048576` bytes, regular files only, `stat.size <= maxBytes` before read AND `buf.length <= maxBytes` after read, sanitized basename without path separators/control chars/quotes) with SHA-256 checksums, stored in `messages.meta.attachments` (SQLite/Postgres) and `<md-dir>/attachments/<sha256>` (`0600` perms, keeping `messages.md` clean) for Markdown.
- **FR-25:** Sensitive-file denylist (`.env`, `.env.*`, `.envrc`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `postgres.env`, `credentials.json`, `.aws/credentials`, `.npmrc`, `.netrc`, `secrets.*`) must be checked against **both** input path and `realpathSync()` target; MCP must reject symlinks outright and never allow overriding the denylist; CLI `--allow-sensitive` overrides denylist only.
- **FR-26:** `formatMessage` must render concise metadata `[attachments: #0 name (size, mime)]` (never raw base64); CLI must expose `send --attach` and `peer-bus attach <msg-id> <idx> --out <dest>` (verifying SHA-256); MCP (`peer_send` attachments + `peer_receive({ id, attachment_index })` bounded UTF-8 text preview gated by `canAccessMessage`) and `omp` (`SendRequest.attachments`) must support attachments without adding any new MCP tool; `pruneAll(days)` sweeps unreferenced Markdown attachment blobs.
- **FR-27:** `GET /api/attachment/:msgId/:idx` in `peer-bus ui` must serve ONLY inline `data_base64` or content-addressed `<md-dir>/attachments/<sha256>` (validated `/^[0-9a-f]{64}$/`, never arbitrary local `path`), render raster images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) inline, and force `Content-Disposition: attachment; filename="<sanitized>"` for all other MIME types (explicitly including `image/svg+xml` and `text/html`). `README.md`, `server.json`, and `src/setup.ts` must document all v2.0 capabilities cleanly.

### User Experience
- **Agent flow (`omp` & `agy`):** On session start, both harnesses see a concise 1-line summary of the 8 tools (`peer_sessions`, `peer_send`, `peer_ask`, `peer_receive`, `peer_label`, `peer_tasks`, `peer_schedule`, `peer_react`). Agents claim work via `peer_tasks`, coordinate inside `#channel` threads without waking unrelated sessions, acknowledge broadcasts silently via `peer_react`, schedule delayed CI checks via `peer_schedule` (or `peer_send` with `deliver_in_seconds`), and attach diffs/logs cleanly without overflowing context windows.
- **Human CLI flow:** `peer-bus roster`, `peer-bus tasks list`, `peer-bus channels`, `peer-bus thread <id>`, `peer-bus scheduled`, and `peer-bus tail --channel <ch>` share crisp fixed-width formatting in [`src/format.ts`](../src/format.ts); `peer-bus tasks run -- <cmd>` integrates directly with shell scripts/CI loops.
- **Human browser flow (`peer-bus ui`):** Single command opens a calm dark/light local dashboard on `127.0.0.1:4173` showing live sessions, filterable channel threads, task board with ticking lease timers, pending schedules, reactions, and safe image/file attachment downloads.

### Edge Cases

| Scenario | Expected Behavior |
|---|---|
| Existing v1.3.0 SQLite DB or Markdown dir opened by v2.0.0 | `migrate()` runs tables -> `PRAGMA table_info`/`ALTER TABLE` -> new indexes; missing `.md` files default to empty; legacy rows default to `channel: null, thread_id: null, labels: {}`. |
| Postgres store not yet migrated when `daemon.ts` / CLI / `doctor` starts | `migrate()` (or clean error instructing `peer-bus migrate`) avoids raw SQL crashes; `peer-bus doctor` reports schema readiness clearly. |
| Task claimed by A, lease expires at `T`, B claims (`epoch=2`), A calls `complete(epoch=1)` | Fails with `BusError("claim_lost")`; B's claim untouched; `DaemonReply.errorCode === "claim_lost"` preserved over `omp` socket. |
| `peer-bus tasks run` loses lease mid-command (`claim_lost` on renew) | Sends `SIGTERM` (then `SIGKILL` after 2s grace) to child process and exits non-zero. |
| `prune(days)` runs while open Task B still has `needs: [A]` (completed 40 days ago) | Task A is preserved because Task B still references it in `needs`. |
| Alice posts `#10` to `#auth/api`; Bob replies via MCP `peer_send({ to: "#auth/api", reply_to: 10 })` | Preserves `to_id: null, channel: "auth/api", thread_id: 10` (does NOT convert to private DM to Alice). |
| Bystander Charlie calls `peer_receive({ thread_id })`, `peer_react`, or `peer_schedule(cancel)` on Alice↔Bob DM | Rejected / not-found via `canAccessMessage` / ownership check; zero metadata leak. |
| Agent calls `peer_receive({ unread_only: true, channel: "auth" })` | Rejected with actionable validation error instructing to drop `unread_only` for ad-hoc filtered reads or set persistent `channels` via `peer_label`, preventing cursor skip of unread DMs. |
| Scheduled message S1 (`T+2s`), immediate message M1 sent & polled at `T+0.5s` | `cursors.last_id` advances to `M1.id`; at `T+2.5s`, `materializeDue()` inserts S1 with `id > M1.id`; next `poll()` delivers S1. |
| `--at "2026-12-07T08:00:00-05:00"` supplied on SQLite | Canonicalized to `"2026-12-07T13:00:00.000Z"` before storage so lexical SQLite comparisons are exact. |
| Malicious tab sends `Host: evil.example:4173` to `peer-bus ui` | Rejected with HTTP `403 Forbidden`. |
| Symlink `safe.txt -> ~/.config/peer-bus/postgres.env` passed to `--attach` or MCP | Rejected via `realpathSync()` denylist check (and symlinks rejected outright in MCP). |
| Agent attaches `evil.svg` or `page.html` and user opens it in `peer-bus ui` | Served with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff` (never rendered inline). |

---

## Technical Considerations

### Constraints
- **Zero runtime dependencies:** `package.json` must have no `dependencies` block (only `vitest` in `devDependencies`). Only Node built-ins (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:path`, `node:child_process`, `node:net`, `node:os`, `node:url`) and Bun built-ins (`bun:sqlite`, `Bun.SQL`).
- **Dual runtime compatibility:** Must build cleanly via `bun run build` (`scripts/build.ts`) into `dist/bus.js`, `dist/mcp.js`, `dist/daemon.js`, and pass Vitest under **both** Node 22.13+ (`HOME=/tmp bun run test`) and Bun (`HOME=/tmp bun --bun run test`).
- **File permissions:** Every file created on disk (`tasks.md`, `scheduled.md`, `reactions.md`, `attachments/*`, lockfiles, SQLite DB) must use `0600` file mode and `0700` directory mode.
- **MCP tool budget:** Strict cap of **8 tools total** (`peer_sessions`, `peer_send`, `peer_ask`, `peer_receive`, `peer_label`, `peer_tasks`, `peer_schedule`, `peer_react`).

### Integration Points
- **Storage layer:** [`schema.sql`](../schema.sql), [`src/store/types.ts`](../src/store/types.ts), [`src/store/sqlite.ts`](../src/store/sqlite.ts), [`src/store/md.ts`](../src/store/md.ts), [`src/store/postgres.ts`](../src/store/postgres.ts), [`src/store/index.ts`](../src/store/index.ts).
- **Wire protocol & `omp` extension:** [`src/protocol.ts`](../src/protocol.ts), [`src/daemon.ts`](../src/daemon.ts), [`src/index.ts`](../src/index.ts).
- **Antigravity (`agy`) bridge:** [`src/agy.ts`](../src/agy.ts), [`src/setup.ts`](../src/setup.ts).
- **MCP, CLI, formatting, UI, attachments:** [`src/mcp.ts`](../src/mcp.ts), [`bin/bus.ts`](../bin/bus.ts), [`src/format.ts`](../src/format.ts), new `src/ui.ts`, new `src/attachments.ts`.
- **Docs & metadata:** [`README.md`](../README.md), [`server.json`](../server.json), [`package.json`](../package.json).

### Data Requirements
- SQLite `migrate()` executes in exact order: (1) `PRAGMA foreign_keys = ON` + `CREATE TABLE IF NOT EXISTS` for all tables, (2) `PRAGMA table_info(messages)` + `ALTER TABLE messages ADD COLUMN ...`, (3) `CREATE INDEX IF NOT EXISTS` on newly added columns.
- Postgres `schema.sql` uses `CREATE TABLE IF NOT EXISTS` and `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` inside schema `bus`, with plain indexed `thread_id bigint` (no `ON DELETE SET NULL`) and `needs jsonb not null default '[]'::jsonb`.
- Markdown backend keeps sibling files (`tasks.md`, `scheduled.md`, `reactions.md`, `attachments/`) co-located with `messages.md` (or `<stem>.tasks.md`, `<stem>.scheduled.md`, `<stem>.reactions.md`, `<stem>.attachments/` when pointed at a specific `.md` file path), all under `withFileLock` + atomic rename.

---

## Agent Execution Contract

### Authoritative Sources (Conflict Precedence Order)

When two sources disagree, higher priority wins:
**1. Existing v1.3.0 backward-compatibility contracts > 2. This PRD > 3. Slice Tickets > 4. Vetting Doc.**

| Priority | Source | Path | Definitive For |
|---|---|---|---|
| 1 | Existing v1.3.0 Store, Wire & MCP Contracts | [`src/store/types.ts`](../src/store/types.ts), [`test/store.test.ts`](../test/store.test.ts), [`test/mcp.test.ts`](../test/mcp.test.ts), [`test/agy.test.ts`](../test/agy.test.ts) | Backward compatibility for v1.3.0 behavior, DM isolation, existing 37 tests |
| 2 | This PRD | [`tasks/prd-board-primitives.md`](./prd-board-primitives.md) | Product requirements (FR-1..FR-27), scope boundaries, security invariants, tool budget |
| 3 | Slice Tickets | [`tasks/board-primitives/`](./board-primitives/) | Per-slice implementation scope, file targets, and slice-level acceptance checks |
| 4 | Vetting & Risk Register | [`tasks/vetting-board-ideas.md`](./vetting-board-ideas.md) | Rationale for cuts and risk mitigations |

### Do Not Touch

| Path or System | Reason It Is Off Limits |
|---|---|
| `~/.config/peer-bus/postgres.env` and live Neon production DB | Contains user credentials and live state; never read, print, commit, or run tests/migrations against live Neon. Use temp SQLite/Markdown dirs and injectable mock `DbClient` for Postgres unit tests. |
| `~/.gemini/config/*` and `~/.omp/agent/*` | Live local harness config outside the repo; tests must operate strictly on temp dirs (`mkdtempSync`). |
| `package.json` `"dependencies"` | Must remain absent/empty — zero runtime npm dependencies is a hard invariant. |
| `git push`, `git tag`, `npm publish`, version bump | Release/publishing actions require explicit Repo Maintainer approval. |
| Any UI screenshots captured during verification | Save strictly to `/tmp/` (outside git tree) so binary screenshots are never committed. |

### Requirement Verification Map (1 Row per FR)

| Requirement | How It Is Verified | Who Verifies |
|---|---|---|
| FR-1 | Unit tests for `bin/bus.ts` `parseArgs` + `src/mcp.ts` `parseFlags`: repeatable `--label`/`--attach`, `afterDash` (`--`), `--label=kind=bug`, all new `BOOLEAN_FLAGS` | Automated (Vitest Node + Bun) |
| FR-2 | Shared store test suite (`test/tasks.test.ts`) exercising `createTask`/`getTask`/`listTasks`/`claimTask`/`renewTask`/`completeTask`/`failTask`/`releaseTask`/`cancelTask` on SQLite, Markdown (`tasks.md`), and Postgres mock `DbClient` | Automated (Vitest Node + Bun) |
| FR-3 | Unit/store tests verifying title/channel/label validation, rejection of nonexistent/non-positive/duplicate `needs` IDs, and `detectDependencyCycle()` against direct & transitive cycles | Automated (Vitest Node + Bun) |
| FR-4 | 10-way concurrent `Promise.all(claimTask)` test (1 winner, 9 losers, zero `SQLITE_ERROR` transaction nesting) + expired-lease reclaim test + Postgres `FOR UPDATE SKIP LOCKED` SQL assertion | Automated (Vitest Node + Bun) |
| FR-5 | Fencing tests proving stale `epoch` / wrong claimer / expired lease throws `BusError("claim_lost")` on `renew`/`complete`/`fail`/`release` with zero state mutation, and `cancelTask` rejects `completed`/`failed` tasks | Automated (Vitest Node + Bun) |
| FR-6 | Disjoint `ready`/`blocked`/`claimed` status-bucket tests, channel prefix + label filter tests, `prune(days)` numeric backward-compat + `pruneAll(days)` tests, and `needs`-referenced terminal task preservation test | Automated (Vitest Node + Bun) |
| FR-7 | Built `dist/bus.js tasks ...` + `tasks run` tests (lease renewal via `PEER_BUS_TASK_RENEW_MS`, `claim_lost` child kill, exit 0/1 handling, `SIGINT` release); `test/mcp.test.ts` `peer_tasks` + 6-tool assertion; daemon `DaemonReply.errorCode` + `omp` `/tasks` & tool tests; `setup.test.ts` + `agy.test.ts` startup-instruction assertions | Automated (Vitest Node + Bun) |
| FR-8 | Store tests for `channel`, `thread_id`, `labels` across SQLite/Markdown/Postgres mock + v1.3.0 upgrade fixture tests (SQLite table->alter->index order & Markdown legacy parsing) + Postgres `schema.sql` assertion that `thread_id` has no `ON DELETE SET NULL` | Automated (Vitest Node + Bun) |
| FR-9 | Multi-hop reply tests (`#10 -> #11 -> #12` all sharing `thread_id: 10`, inheriting `channel`) + `test/mcp.test.ts` / `omp` / CLI tests proving `#channel` and `all` replies preserve broadcast delivery while DM replies auto-route to sender | Automated (Vitest Node + Bun) |
| FR-10 | Store tests for `#ch`/`channel:ch` addressing, `listChannels()`, `getThread()` (including pruned root case), plus negative DM-isolation tests in `test/mcp.test.ts` & daemon proving bystanders cannot read private DM threads | Automated (Vitest Node + Bun) |
| FR-11 | Store + `daemon.ts` + `mcp.test.ts` + `omp` tests verifying `peer_label` updates `channels` without wiping `label` (and vice versa), `md.ts` `heartbeat()` preserves `channels`, and `send()` broadcast recipients + `daemon.ts` instant push + `poll()` filter by exact/prefix channel match while always delivering DMs & unchannelled `all` | Automated (Vitest Node + Bun) |
| FR-12 | `test/mcp.test.ts` verifying 0 new MCP tools in Slice 2 + rejection of `unread_only: true` with ad-hoc filters; CLI tests for `channels`, `thread`, `inbox`/`tail` filters; `agy.test.ts` verifying `[#channel]` injection formatting + updated `MessageRow` fixture | Automated (Vitest Node + Bun) |
| FR-13 | Store suite tests (`test/schedule.test.ts`) verifying `scheduleMessage`/`listScheduled`/`cancelScheduled`/`materializeDue` across SQLite, Markdown (`scheduled.md` mode `0600`), and Postgres mock `DbClient` | Automated (Vitest Node + Bun) |
| FR-14 | Tests verifying UTC ISO-8601 canonicalization of offset timestamps (`-05:00`), delay bounds `[1s, 30d]`, rejection of simultaneous `deliver_in_seconds`+`deliver_at`, eager resolution of `last`/session targets + fail-fast on bad target, and `canAccessMessage` on `reply_to` | Automated (Vitest Node + Bun) |
| FR-15 | Mandatory cursor-skip regression test (S1 scheduled -> M1 sent & polled -> S1 materializes with `id > M1.id` and delivers) + 10-way concurrent `materializeDue()` exactly-once test + Markdown lock-order test | Automated (Vitest Node + Bun) |
| FR-16 | Spy/counter tests on `daemon.ts` and `agy-sidecar` proving `materializeDue()` runs once per poll tick (0 times when `attached.size === 0`) with `{ materialize: false }` on inner per-session `poll()`, plus due-schedule wakeup test in `test/agy.test.ts` | Automated (Vitest Node + Bun) |
| FR-17 | CLI tests (`schedule`, `send --in`, `scheduled list|cancel`), `test/mcp.test.ts` (`peer_schedule` ownership scoping + `peer_send` shorthand + 7-tool count assertion), `omp` `ScheduleRequest` test, and `pruneAll(days)` leaving `pending` schedules intact | Automated (Vitest Node + Bun) |
| FR-18 | `test/ui.test.ts` launching `startUiServer` on port `0` + built `dist/bus.js ui` smoke test under Node 22.13+ verifying 200 HTML, `/app.js`, `/app.css`, and 0 external CDN URLs | Automated (Vitest Node + Bun) |
| FR-19 | `test/ui.test.ts` verifying non-loopback `--host` refusal without `--allow-remote`, `Host: evil.example:4173` -> `403`, `POST /api/snapshot` -> `405`, all required security headers + `script-src 'self'` CSP, and DOM `textContent`-only rendering (static assertion + XSS payload test) | Automated (Vitest Node + Bun) |
| FR-20 | `test/ui.test.ts` verifying `/api/snapshot` filters, `/api/thread/:id` (`200`/`400`/`404`), SSE `event: changed` firing on write + due-schedule `materializeDue()`, and store-call counter proving 0 queries when 0 SSE clients are connected | Automated (Vitest Node + Bun) |
| FR-21 | Seeded UI verification at `1280x800` and `375x812`: Roster, filtered Messages + 3-msg Thread, disjoint 4-state Task Board + lease timer, Scheduled Queue, escaped `<script>`, 0 console errors, 0 horizontal overflow (Playwright if available, else HTTP/SSE/DOM harness + explicit note) | Automated + Repo Maintainer visual spot-check |
| FR-22 | Store suite tests (`test/reactions.test.ts`) verifying idempotent `addReaction`, `removeReaction`, `listReactions`, validation (`<= 24` chars, no control chars), non-existent message rejection, SQLite `PRAGMA foreign_keys = ON` cascade, and Markdown `pruneAll` orphan cleanup | Automated (Vitest Node + Bun) |
| FR-23 | `test/agy.test.ts` + daemon test asserting **0** `PeerPush` frames and **0** `agentapi` wakeups on react; `test/mcp.test.ts` verifying `canAccessMessage` on `peer_react` + exact 8-tool final count; `formatMessage` + `inbox` + `thread` + `ui` rendering tests; `omp` `ReactRequest` + CLI `react` tests | Automated (Vitest Node + Bun) |
| FR-24 | `test/attachments.test.ts` verifying 4-file cap, `256 KB` default / `1 MB` ceiling, pre-stat & post-read size checks, non-regular file rejection, basename sanitization, SHA-256 round-trip across SQLite, Postgres mock, and Markdown (`attachments/<sha256>` mode `0600`, no raw base64 in `messages.md`) | Automated (Vitest Node + Bun) |
| FR-25 | Security tests proving denylist blocks `.env`, `.env.local`, `.envrc`, `postgres.env`, `*.pem`, `*.key`, `*.p8`, `id_rsa`, `.aws/credentials`, `credentials.json`, `.npmrc`, `.netrc`, AND symlinks pointing to denylisted targets; MCP rejects symlinks & never overrides; CLI `--allow-sensitive` overrides denylist only | Automated (Vitest Node + Bun) |
| FR-26 | Tests verifying `formatMessage` compact attachment summary (never raw base64), CLI `send --attach` + `attach --out` SHA-256 check, MCP `peer_send` + `peer_receive({ id, attachment_index })` bounded UTF-8 text preview with `canAccessMessage` (still 8 MCP tools), `omp` `SendRequest.attachments`, and `pruneAll(days)` Markdown blob GC | Automated (Vitest Node + Bun) |
| FR-27 | `test/ui.test.ts` verifying `GET /api/attachment/:msgId/:idx` serves PNG/JPEG/WebP/GIF inline, forces `Content-Disposition: attachment` for `image/svg+xml`, `text/html`, and generic files, rejects invalid/non-hex blob refs (never reads arbitrary `path`), plus `README.md` / `server.json` / `src/setup.ts` check | Automated (Vitest Node + Bun) |

### Stop and Escalate

| Condition | Escalate To |
|---|---|
| Any requirement appears to need a third-party runtime npm dependency | Repo Maintainer |
| A schema migration cannot be made backward-compatible with v1.3.0 SQLite/Markdown/Postgres stores | Repo Maintainer |
| Live Postgres/Neon schema migration needs to be applied to production Neon DB | Repo Maintainer |
| `node:sqlite` (Node 22.13+) and `bun:sqlite` diverge on a SQL construct that cannot be unified cleanly | Repo Maintainer |
| Version bump, git tag, `git push`, or `npm publish` | Repo Maintainer |

---

## Dependencies & Risks

### Dependencies

| Dependency | Owner | Status | Impact if Delayed |
|---|---|---|---|
| Node `>=22.13.0` (`node:sqlite`) & Bun (`bun:sqlite`, `Bun.SQL`, `Bun.build`) | Dev Environment / CI | Available | Required for dual-runtime verification |
| Existing Vitest suite (`test/*.test.ts`, 37 tests) | Repo Maintainer | Passing (`HOME=/tmp bun run test`) | Regression safety net for every slice |

### Risks

| Risk | Likelihood | Impact | Owner | Mitigation |
|---|---|---|---|---|
| Concurrent task claims or schedule materialization crash SQLite (`cannot start a transaction within a transaction`) | M | H | Slice 1 / 3 Executor | Enforce 100% synchronous SQLite `BEGIN IMMEDIATE` blocks (0 `await`s inside); verify with 10-way `Promise.all` concurrency tests |
| DM privacy leaks or broken `#channel` replies across MCP / `omp` | M | H | Slice 2 / 3 / 5 Executor | Enforce `canAccessMessage` on threads/reactions/schedules; fix `reply_to` broadcast routing in `mcp.ts` & `index.ts` |
| Filtered `poll()` skips unread DMs or `daemon.ts` pushes past channel subscriptions | M | H | Slice 2 Executor | Reject `unread_only: true` + ad-hoc filters; filter `send()` recipients and `daemon.ts` local pushes by `SessionRow.channels` |
| `peer-bus ui` DNS rebinding, XSS, or Neon compute drain | M | H | Slice 4 Executor | `127.0.0.1` default + `Host`-header `403` + `script-src 'self'` CSP + `textContent` rendering + zero queries when `sseClients.size === 0` |
| Sensitive credential files attached via symlink or path | M | H | Slice 6 Executor | Check denylist on both input path and `realpathSync()`; reject symlinks in MCP; never serve raw `path` in `/api/attachment` |
| Existing `omp` or `agy` setups break on upgrade | L | H | Repo Maintainer / All Slice Executors | Strict SQLite migration order, v1.3.0 upgrade fixture tests, incremental instruction updates, full baseline regression run every slice |

---

## Slices & Delivery Milestones

Exactly one **P0** slice anchors the release. Each slice fits one focused agent session / commit and must leave `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` 100% green before starting the next slice.

| # | Slice | Stories | Priority | Depends On | Ticket |
|---|---|---|---|---|---|
| 1 | CLI Parser Upgrade & Claimable Task Queue (leases, epochs, `needs`, `tasks run`, `peer_tasks`) | US-001 | **P0** | — | [`01-claimable-tasks.md`](./board-primitives/01-claimable-tasks.md) |
| 2 | Channels, Full Threads, Key-Value Labels & Subscriptions | US-002 | P1 | 1 | [`02-channels-threads-labels.md`](./board-primitives/02-channels-threads-labels.md) |
| 3 | Scheduled / Deferred Messages (`scheduled_messages` + `materializeDue`) | US-003 | P1 | 2 | [`03-scheduled-messages.md`](./board-primitives/03-scheduled-messages.md) |
| 4 | Zero-Dep Local Web Inspector (`peer-bus ui` + SSE) | US-004 | P1 | 1, 2, 3 | [`04-local-web-inspector.md`](./board-primitives/04-local-web-inspector.md) |
| 5 | Non-Waking Reactions (`peer_react` / `peer-bus react`) | US-005 | P2 | 2, 4 | [`05-non-waking-reactions.md`](./board-primitives/05-non-waking-reactions.md) |
| 6 | Bounded Message Attachments & Final v2.0 Docs | US-006 | P2 | 2, 4 | [`06-bounded-attachments.md`](./board-primitives/06-bounded-attachments.md) |

---

## Open Questions (Non-Blocking for P0)

- [ ] **Q1 (Slice 1/2/3/5):** Confirm whether `peer-bus setup --only agy` should automatically refresh `~/.gemini/config/rules/peer-bus.md` when run by the user after v2.0 ships. **Default decision:** Yes — update `AGY_RULE_CONTENT` in `src/setup.ts` incrementally per slice. Owner: Repo Maintainer.
- [ ] **Q2 (Slice 6):** Confirm whether `peer-bus prune --days N` should automatically garbage-collect unreferenced files in `<md-dir>/attachments/`. **Default decision:** Yes — sweep attachment blobs whose SHA-256 is no longer referenced by any remaining message. Owner: Repo Maintainer.

---

## Appendix

### Related Documents
- Vetting & Risk Register: [`vetting-board-ideas.md`](./vetting-board-ideas.md)
- Slice Tickets: [`board-primitives/`](./board-primitives/)
- Repo Docs & Schema: [`README.md`](../README.md), [`schema.sql`](../schema.sql)

### Revision History

| Version | Date | Author | Changes |
|---|---|---|---|
| 1.0 | 2026-12-07 | Antigravity PM/Spec Pass | Initial PRD drafted from vetted Vercel Board analysis |
| 1.1 | 2026-12-07 | Antigravity PM/Spec Pass | Addressed all 18 `pm-critic` findings (6 P0, 6 P1, 4 P2, 2 P3): aligned 8-tool budget & conflict precedence, fixed DM isolation & `#channel` reply routing, locked cursor/subscription/daemon invariants, added `parseArgs` foundation, fixed SQLite sync tx & `prune` dependency safety, added DNS rebinding + `script-src 'self'` CSP + symlink denylist defenses, expanded Verification Map to 27 rows, split Slice 5 into Reactions (5) & Attachments (6), normalized repo-relative paths |
