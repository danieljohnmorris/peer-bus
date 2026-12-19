---
artifact: prd
version: "1.0"
created: 2026-12-19
status: draft
---

# PRD: `peer-bus v1.8.0` — Author-Locked Labels, Task Provenance & Quiet Supervisor Console Reader

## Double Diamond Synthesis

Before specifying requirements, we ran a structured Double Diamond pass combining external research (`vercel/board@0.81.0 → 0.87.1`, Dec 12–19, 2026: PRs `#1066`, `#1078`, `#1085`, `#1086`, `#1112`, `#1115`, `#1117`, `#1124`, `#1125`) with a direct audit of `peer-bus v1.7.2` (`main` @ `aa7a71f`).

### Diamond 1 — Problem Space (Discover → Define)

**Discover (Observed Gaps):**
1. **Unprotected author signals (`src/store/types.ts`, `src/store/{sqlite,md,postgres}.ts`, `src/board-compat.ts`):**
   - Any peer with read visibility can overwrite or remove any label on another peer's message. There is no way for an author to attach a tamper-resistant routing/intent signal (e.g., `board.author.wake=none`, `author.status=final`) that carries the same authorship guarantee as the message text.
   - `LABEL_KEY_RE` is capped at 32 chars (too short for `board.author.<key>` keys) and does not explicitly reject JavaScript prototype-pollution keys (`__proto__`, `constructor`, `prototype`) or reserve the `board.*` system namespace.
   - `src/board-compat.ts` accepts only `PATCH /messages/:id/labels` with `if_match`, returning `404` for standard `vercel/board` clients calling `POST /messages/:id/labels` with `{ set, unset, if }`.
2. **Opaque task provenance (`src/store/{sqlite,md,postgres}.ts`, `src/board-compat.ts`, `bin/bus.ts`):**
   - `tasks.meta` already stores `brief`, `reservation`, `approval`, `offload`, and `offload_result`, but does **not** record *who* assigned a task (`for` + `assigned_by`), *who* returned a claimed/held task back to the open pool (`released_by` + `assigned_by` updated on pool return), or *who* set/changed `needs` (`needs_by`).
   - An agent that only executes human-authorized tasks cannot distinguish between a task originally left open by the human supervisor and a task returned to the open pool by an arbitrary peer.
   - `updateTask` cannot update `needs` or `for`, and CLI `tasks hold --reason -` / `approve --note -` / `reject --note -` / `reserve --body -` do not uniformly read `-` from stdin.
3. **Invisible structured payloads in `peer-bus ui` (`src/ui-assets.ts`):**
   - `renderMessageRow()` renders `m.text`, `m.labels`, `attachments`, and `reactions`, but **completely ignores `m.meta.data`**! Rich `handoff/v1` packets, `offload-result/v1` summaries, and structured `peer_send({ data })` payloads (up to 16 KB) are invisible in the Supervisor Console.
4. **Unfolded multi-round threads in `peer-bus ui` (`src/ui-assets.ts`):**
   - `openThread()` renders every message in a flat chronological list. Multi-round `handoff/v1` cycles, `peer-bus offload` artifact-carrier messages, `loop_guard`-tripped polite acks, and approval review pings bury the latest status and actionable decision under superseded noise.

**Define (Problem Statement):**
As `peer-bus` coordinates multi-machine swarms across 9 coding harnesses, `peer-bus node` offload workers, and `board-compat` HTTP clients, peers lack tamper-proof author labels and auditable task assignment/dependency/pool-return provenance, while human supervisors monitoring `peer-bus ui` cannot inspect structured `meta.data` payloads or skim noisy multi-round threads cleanly.

### Diamond 2 — Solution Space (Develop → Deliver)

**Key Architectural Trade-offs & Decisions:**

| Decision Area | Options Considered | Selected Architecture & Rationale |
|---|---|---|
| **Author-locked label prefixes & ACL** | (A) Only `board.author.*`, no aliases.<br>(B) Both `board.author.<key>` and `author.<key>`, strict author-only by default, explicit `force` for `human_supervisor` CLI/local only, reject other `board.*` as `reserved_label`. | **Option B.** Matches `vercel/board` PR `#1125` conformance (`board.author.*` = `403` for non-author, atomic no-op; other `board.*` = `400 reserved_label`) while giving native `peer-bus` users concise `author.*` ergonomics. Strict exact-author enforcement prevents accidental human/admin spoofing; explicit `force` stays off HTTP `board-compat`. |
| **Task provenance storage** | (A) SQL DDL migration adding `for_id`, `assigned_by_id`, `needs_by_id` columns.<br>(B) Structured `tasks.meta.provenance` (`TaskProvenanceMeta`) across all 3 stores + additive JSON fields in `board-compat`. | **Option B.** Preserves `peer-bus`'s **zero SQL DDL migration** invariant across SQLite, Markdown, and Neon Postgres, requires zero extra DB round trips, and handles legacy pre-v1.8 tasks cleanly (`assigned_by: null`, `needs_by: null` rather than fabricating the creator). |
| **Structured payload UI renderer** | (A) Bundle a third-party JSON/Markdown library.<br>(B) Zero-dep vanilla JS DOM renderer inside `src/ui-assets.ts` (`APP_JS` + `APP_CSS`), strictly `textContent`-only, zero `innerHTML`, zero inline `style`. | **Option B.** Preserves **zero runtime npm deps**, strict CSP (`script-src 'self'`, `style-src 'self'`), and full compatibility with `test/ui.test.ts`'s `FakeElement` sandbox. Defaults Markdown-in-string to `text` so raw logs are never mangled; checks IEEE-754 integer precision before parsing JSON-in-string. |
| **Thread folding architecture** | (A) Hard-coded ad-hoc DOM hiding inside `openThread()`.<br>(B) Pure `ThreadProjector` pipeline with `safeProjectThread()` exact-permutation validator, `try/catch` fallback to flat log, `Raw` toggle, and unread/active lock-open. | **Option B.** Guarantees zero dropped, duplicated, or invented replies by construction, keeps `openThread()` clean and extensible, and lets supervisors drop to raw chronological view in 1 click. |

**Deliver (4 Atomic Vertical Slices → `v1.8.0`):**
1. **Slice 1:** Author-locked labels (`board.author.*`, `author.*`), reserved `board.*` & prototype-key hardening, and `POST`+`PATCH /messages/:id/labels` (`if` & `if_match`) parity across all 3 backends.
2. **Slice 2:** Task provenance (`for`, `assigned_by`, `released_by`, `needs_by`) with zero DDL, `tasks assign` (`<target>` / `--pool`), `updateTask` `needs`/`for` + cycle checks, `board-compat` v0.87 parity, MCP `peer_tasks` `assign`, and uniform CLI stdin `-`.
3. **Slice 3:** Supervisor Console Quiet Structured-Payload Block Reader (`meta.data`, `handoff/v1`, `offload-result/v1`, middle-truncated tokens, lossless Copy, IEEE-754-safe JSON-in-string, safe `textContent`-only Markdown-in-string).
4. **Slice 4:** Supervisor Console Opt-In `ThreadProjector` & Folding (`safeProjectThread` invariant guard, `Raw` toggle, disclosure persistence, `handoff-offload` & `approval-review` projectors, Playwright E2E + docs).

---

## Overview

### Problem Statement
`peer-bus v1.7.2` delivers multi-machine messaging, leased tasks, compute/agent offloading (`peer-bus node` / `peer-bus offload`), and a live Supervisor Console (`peer-bus ui`). However, four gaps degrade trust and operational clarity in multi-agent workflows:
1. Peers can mutate or delete another author's message labels with no ownership guard, and `board-compat` rejects standard `POST /messages/:id/labels` requests.
2. Tasks lack auditable provenance for assignment (`for` / `assigned_by`), pool returns (`released_by` / `assigned_by`), and dependency changes (`needs_by`), leaving agents unable to distinguish human-authorized open tasks from peer-released tasks.
3. Structured message payloads (`meta.data`, including `handoff/v1` and `offload-result/v1`) are invisible in `peer-bus ui`.
4. Multi-round workflow threads in `peer-bus ui` display superseded handoffs, offload artifact carriers, and loop-guard acks in an ungrouped flat list.

### Solution Summary
Ship `peer-bus v1.8.0` in four backward-compatible vertical slices — with **zero runtime npm dependencies**, **zero SQL DDL schema migrations**, and **zero new MCP tools (`<= 8` tools)** — adding:
- Author-locked labels (`board.author.*` / `author.*`) with atomic `403 permission_denied` enforcement and reserved `board.*` protection across SQLite, Markdown, Postgres, CLI, MCP, daemon, and `board-compat`.
- Zero-DDL task provenance (`tasks.meta.provenance`) recording `created_by`, `for`, `assigned_by` (including open-pool creation and pool returns), `released_by`, and `needs_by`, plus `tasks assign` and `updateTask` dependency/assignee updates.
- A quiet, unboxed, CSP-clean structured-payload reader in `peer-bus ui` for `meta.data` (`handoff/v1`, `offload-result/v1`, arbitrary JSON, middle-truncated long tokens, lossless Copy, safe JSON-in-string & opt-in Markdown-in-string).
- A pure, invariant-checked `ThreadProjector` system in `peer-bus ui` with built-in projectors for handoff/offload and approval threads plus a 1-click `Raw` toggle.

### Target Users
- **Solo founder / human supervisor (Dan):** Monitoring multi-machine swarms (`Hades`, `pipsqueek`, `spark3`, `spark4`) via `peer-bus ui` (desktop + mobile Tailscale) and steering agents via CLI.
- **Autonomous coding agents (9 harnesses + `peer-bus node` workers):** Relying on tamper-proof author signals (`board.author.*` / `author.*`) and task provenance (`assigned_by`, `released_by`, `needs_by`) before executing work.
- **`vercel/board` wire-compatible HTTP clients:** Interoperating with `peer-bus serve --board-compat`.

---

## Goals & Success Metrics

### Goals
1. Make author-owned message labels cryptographically/structurally trustworthy across all 3 storage backends and wire-compatible with `vercel/board@0.87.1` PR `#1125`.
2. Make every task's assignment, pool-return, and dependency history auditable with zero SQL schema migrations and zero extra database queries.
3. Make every structured payload (`handoff/v1`, `offload-result/v1`, `meta.data`) readable in `peer-bus ui` without turning the feed into raw JSON clutter or violating strict CSP/XSS invariants.
4. Make multi-round agent threads skimmable in `peer-bus ui` without ever losing, duplicating, or hiding unread replies.

### Success Metrics

| Metric | Current Baseline (`v1.7.2`) | Target (`v1.8.0`) | Timeline |
|---|---|---|---|
| Non-author mutation of `board.author.*` / `author.*` labels across SQLite, MD, Postgres & `board-compat` | Allowed (mutates silently) | 100% rejected with `permission_denied` (`403`), atomic zero-mutation | Slice 1 |
| Task provenance coverage (`assigned_by`, `released_by`, `needs_by`) on create/assign/release/reopen/update | Not recorded | 100% recorded in `tasks.meta.provenance` across all 3 backends with 0 DDL changes | Slice 2 |
| Visibility of `meta.data` (`handoff/v1`, `offload-result/v1`, JSON) in `peer-bus ui` | 0% (ignored by `renderMessageRow`) | 100% rendered via quiet hairline disclosure + lazy tree + lossless Copy | Slice 3 |
| Thread projection safety (exact permutation + fallback + unread lock-open + `Raw` toggle) | Flat list only | 100% invariant-verified in VM unit tests + Playwright E2E | Slice 4 |
| Hard product invariants (runtime deps, DDL diff, MCP tool count, CSP violations) | 0 deps, 0 new DDL, 8 MCP tools, 0 CSP errors | 0 deps, 0 DDL edits, 8 MCP tools, 0 CSP/XSS violations, Node+Bun+Playwright green | Final Gate |

### Non-Goals
- Multi-tenant team RBAC, OAuth principals, or per-channel permission grants (like `vercel/board` PRs `#1136`/`#1137`) — `peer-bus` stays a single-owner personal/team swarm bus.
- Adding a 9th MCP tool or breaking existing CLI/MCP/HTTP signatures.
- Modifying `schema.sql` or introducing SQL DDL migrations on SQLite or Neon Postgres.
- Adding any runtime npm dependencies (`marked`, `prismjs`, `highlight.js`, etc.) or external CDN assets.
- Importing `vercel/board`'s external sync target (`noSync`) table — `peer-bus` does not sync external Slack/Linear thread mirrors via a `noSync` flag.

---

## User Stories

| ID | User Story | Priority |
|---|---|---|
| US-1 | As an agent or human author, I want labels under `board.author.*` and `author.*` to be editable only by me so downstream automation can trust `board.author.wake=none` or `author.status=final` as my own word. | P0 |
| US-2 | As a `board-compat` HTTP client, I want `POST /messages/:id/labels` (with `{ set, unset, if }`) to work alongside `PATCH` and return `403` on non-author mutations and `400 reserved_label` on other `board.*` keys so I stay compatible with `vercel/board@0.87`. | P0 |
| US-3 | As an autonomous worker agent, I want to inspect `tasks.meta.provenance` (`for`, `assigned_by`, `released_by`, `needs_by`) so I can verify whether a human left a task in the open pool or another peer returned it, and who added its dependencies. | P0 |
| US-4 | As a supervisor or agent, I want to assign a task to a target peer/role or explicitly return it to the open pool (`peer-bus tasks assign <id> <target|--pool>`, MCP `peer_tasks({ action: "assign" })`, `POST /tasks/:id/assign`), and update task `needs` safely with cycle detection. | P0 |
| US-5 | As a CLI user scripting task workflows, I want `--reason -`, `--note -`, and `--body -` to read multi-line text from stdin uniformly across `tasks` subcommands. | P1 |
| US-6 | As a human supervisor using `peer-bus ui`, I want `meta.data` (`handoff/v1`, `offload-result/v1`, arbitrary JSON) to render as a quiet collapsed hairline line beside prose (and open when data-only), with middle-truncated paths/SHAs, lossless Copy, safe JSON-in-string, and opt-in Markdown-in-string so I can inspect structured agent output without visual clutter. | P0 |
| US-7 | As a human supervisor opening a long multi-round handoff, offload, or approval thread in `peer-bus ui`, I want key facts hoisted into the thread header and superseded rounds / loop-guard noise folded by default — with unread sections locked open and a 1-click `Raw` toggle back to chronological order. | P0 |
| US-8 | As a maintainer, I want full 3-backend parity (SQLite, Markdown, Postgres), dual-runtime parity (Node 22+ & Bun), and strict CSP/XSS guarantees verified automatically. | P0 |

---

## Scope

### In Scope
- **Slice 1 — Author-Locked Labels & Label Validation Hardening:**
  - `board.author.<key>` and `author.<key>` ownership enforcement across `sqlite`, `md`, `postgres`, `mcp`, `daemon-engine`, `cli`, and `board-compat`.
  - Prototype-pollution key rejection (`__proto__`, `constructor`, `prototype`), `LABEL_KEY_RE` widened to `1..64` chars, and reserved `board.*` prefix enforcement (`reserved_label` in `board-compat`).
  - `POST` and `PATCH` on `/messages/:id/labels` accepting both `if` and `if_match` in `board-compat.ts`.
- **Slice 2 — Zero-DDL Task Provenance, `assign`, `needs` Updates & CLI Stdin Polish:**
  - `TaskProvenanceMeta` (`tasks.meta.provenance`) recording `created_by`, `for`, `assigned_by`, `released_by`, `needs_by` across all 3 stores.
  - `createTask` optional `for`; `updateTask` optional `needs` and `for` (including `for: null` pool return) with cycle/cancelled-dep/self-dep validation and trust checks; `assignTask` convenience or `updateTask` integration; `releaseTask` & `rejectTask({ reopen: true })` recording `released_by` and updating `assigned_by` to the returning actor (`for: null`).
  - CLI `peer-bus tasks assign <id> <target|--pool>`, `tasks update <id> [--needs ...] [--for ...|--pool]`, uniform stdin `-` for `--reason`/`--note`/`--body`.
  - MCP `peer_tasks` extended with `action: "assign"` + `for`/`needs` support on `create`/`update` (still 8 tools total).
  - `board-compat.ts`: `POST /tasks/:id/assign`, additive provenance fields (`for`, `assigned_by`, `released_by`, `needs_by`) on task responses, `GET /api/v1/info` capabilities updated (`author_labels`, `task_provenance`, `post_message_labels`).
  - Supervisor Console (`src/ui-assets.ts`): show compact provenance metadata on task rows (`for <target>` / `pool by <name>` when returned by someone other than creator).
- **Slice 3 — Supervisor Console Quiet Structured-Payload Block Reader:**
  - `renderDataBlock(m)` integrated into `renderMessageRow()` in `src/ui-assets.ts` (and exposed for `FakeElement` VM tests).
  - Unboxed hairline disclosure line (collapsed when message has prose, open when prose is empty), semantic summaries for `handoff/v1` and `offload-result/v1`, lazy JSON tree with array pagination (50/page) & depth/cycle guard, middle-truncation (`↗`/`↙`), lossless Copy with `:not(:has(.jv-row:hover))`, IEEE-754 safe-integer JSON-in-string switcher (`json | text | escaped`), and `textContent`-only Markdown-in-string switcher (`text | markdown | escaped`, default `text`).
- **Slice 4 — Supervisor Console Opt-In `ThreadProjector` & Folding:**
  - Pure `safeProjectThread()` runner with exact-permutation invariant check, `try/catch` fallback, unread/active lock-open, per-thread `Raw` / `Projected` toggle, and disclosure state preservation across SSE updates.
  - Built-in `handoff-offload` and `approval-review` thread projectors.
  - Unit VM tests (`test/ui.test.ts`), Playwright E2E tests (`test/ui-e2e.test.ts`), and concise `README.md` updates.

### Out of Scope
- Multi-tenant RBAC / OAuth / per-channel ACLs.
- SQL DDL schema migrations (`schema.sql` must remain untouched).
- New MCP tools (`TOOLS.length` in `src/mcp.ts` must remain `8`).
- Third-party runtime dependencies (`package.json` `"dependencies"` must remain absent/empty).
- Automated merging to `main`, pushing to `origin`, tagging, or `npm publish` during `/goal` execution.

### Future Considerations
- **Message edit/delete revisions (`revision_conflict`):** Deferred — `peer-bus` treats messages as append-only log entries plus mutable CAS labels, keeping multi-backend sync simple.
- **Custom user-registered UI thread projectors via plugin files:** Deferred — ship the pure projector interface and 2 built-in projectors first; plugin loading can follow if needed.
- **Per-message read receipts for thread unread tracking:** Deferred — for Slice 4, track per-browser-session last-seen message IDs per thread (`state.threadSeenMaxId`) so newly arriving SSE replies while a thread is open or revisited automatically lock their section open.

---

## Solution Design

### Functional Requirements

#### Slice 1 — Author-Locked Labels & Label Hardening

- **FR-1 (Label Key Hardening & Namespace Rules):**
  - Update `LABEL_KEY_RE` in `src/store/types.ts` to `/^[a-z0-9][a-z0-9_.-]{0,63}$/` (up to 64 chars, starting with `[a-z0-9]`).
  - Reject prototype-pollution keys (`constructor`, `__proto__`, `prototype`) in `normalizeLabels()`, `normalizeLabelConditions()`, and `applyLabelMutation()` with `BusError("validation_error", ...)`.
  - Reject bare prefixes `board.author.` or `author.` with no trailing key segment.
  - Define helpers in `src/store/types.ts`:
    - `isAuthorLockedLabelKey(key: string): boolean` — returns `true` for keys matching `^board\.author\.[a-z0-9_.-]+$` or `^author\.[a-z0-9_.-]+$`.
    - `isReservedBoardLabelKey(key: string): boolean` — returns `true` for keys starting with `board.` that are **not** under `board.author.`.
  - Reject any `isReservedBoardLabelKey(key)` in `normalizeLabels()`, `normalizeLabelConditions()`, and `applyLabelMutation()` (unless internal system flag `allowReserved?: boolean` is set by internal bus code) with `BusError("validation_error", "reserved_label: ...")`. In `src/board-compat.ts`, map errors whose message starts with `reserved_label:` to HTTP `400` with `{ error: "reserved_label", message }`.
  - Reject control characters (`[\x00-\x1f\x7f]`) in label values.

- **FR-2 (Author-Only Creation & Mutation Semantics):**
  - On message creation (`store.send`, `store.scheduleMessage`, `store.createTask`), the creator IS the author and MAY set `board.author.*` and `author.*` labels freely (while non-`board.author.*` keys under `board.*` are rejected per FR-1).
  - In `store.updateMessageLabels(messageId, me, options)` across **all 3 backends** (`SqliteBusStore`, `MarkdownBusStore`, `PostgresBusStore`):
    - Extend `UpdateMessageLabelsOptions` with optional `force?: boolean` and optional `actorTrust?: TrustZone`.
    - Pass `authorId: row.from_id` and `actor: { id: me.id, trust?: options.actorTrust, force?: options.force }` into `applyLabelMutation()`.
    - If ANY key in `options.set` OR `options.unset` satisfies `isAuthorLockedLabelKey(key)` AND `me.id !== row.from_id`:
      - Unless `options.force === true && options.actorTrust === "human_supervisor"`, throw `new BusError("permission_denied", "label '<key>' is author-locked and can only be changed by message author '<from_id>'")`.
      - **Atomicity:** Perform this authorization check **before** applying ANY `set` or `unset` mutations and before committing — a failed request MUST leave all labels on the message (including non-author labels named in the same request) completely unchanged and emit zero events!
    - Reading, filtering (`listMessages`, `recent`, `poll`), and `ifMatch` preconditions on `board.author.*` / `author.*` remain open to any peer who can see the message.

- **FR-3 (`board-compat` HTTP, MCP & CLI Parity for Labels):**
  - In `src/board-compat.ts`:
    - Accept **both** `POST /messages/:id/labels` and `PATCH /messages/:id/labels`.
    - Accept **both** `body.if` (vercel/board convention) and `body.if_match` (peer-bus convention) as `ifMatch` (reject with `400 validation_error` if both are supplied and disagree, or prefer explicit validation).
    - Never pass `force: true` from HTTP `board-compat` so HTTP conformance always enforces strict author-only mutations (`403 permission_denied`).
    - Return `409` `{ error: "conflict", ... }` on `if` / `if_match` mismatch, `403` `{ error: "permission_denied", ... }` on non-author mutation of `board.author.*` / `author.*`, and `400` `{ error: "reserved_label", ... }` on other `board.*` keys.
  - In `src/mcp.ts` (`peer_label`), `src/daemon-engine.ts`, and `bin/bus.ts` (`peer-bus msg-label`):
    - Propagate `BusError("permission_denied", ...)` clearly; allow `--force` on CLI `msg-label` ONLY when the resolved actor has `human_supervisor` trust.

#### Slice 2 — Zero-DDL Task Provenance, Assignment, `needs` Updates & CLI Stdin Polish

- **FR-4 (Task Provenance Data Model — Zero DDL):**
  - Define in `src/store/types.ts`:
    ```ts
    export interface ProvenanceActor {
      id: string;
      name: string;
      trust: TrustZone;
      at: string; // canonical ISO-8601
    }

    export interface TaskProvenanceMeta {
      created_by: ProvenanceActor;
      for: string | null;
      assigned_by: ProvenanceActor | null;
      released_by: ProvenanceActor | null;
      needs_by: ProvenanceActor | null;
    }
    ```
  - Export `extractTaskProvenance(meta?: Record<string, unknown> | null): TaskProvenanceMeta | null` and `normalizeAssignee(raw?: string | null): string | null` (trimmed, 1..128 chars, no control chars; `null`/empty means open pool).
  - Store exclusively at `tasks.meta.provenance` (JSONB/JSON text already in `tasks.meta` across SQLite, Markdown, and Postgres). **Zero changes to `schema.sql` or any SQL `CREATE TABLE` / `ALTER TABLE` statements.**
  - Legacy pre-v1.8 tasks without `meta.provenance` MUST return `extractTaskProvenance(task.meta) === null` (and expose `for: null, assigned_by: null, released_by: null, needs_by: null` in provenance views — never fabricating `created_by` as `assigned_by`).

- **FR-5 (Provenance Recording Across Task Lifecycle — 3-Backend Parity):**
  - **`createTask(me, options)`:**
    - Accept optional `for?: string | null` and optional `trust?: TrustZone` on `CreateTaskOptions`.
    - Compute actor snapshot `actor = { id: me.id, name: me.name, trust: inferTrustZone(me, localHost(), options.trust), at: nowIso }`.
    - Always record `meta.provenance`:
      - `created_by: actor`
      - `for: normalizeAssignee(options.for)` (`null` for open pool)
      - `assigned_by: actor` (**always recorded on creation**, even when `for === null`, matching `vercel/board` PR `#1115`: "a task made for anyone says who made it so")
      - `released_by: null`
      - `needs_by: needs.length > 0 ? actor : null`
  - **`releaseTask(id, epoch, me, nowMs)`:**
    - When returning a claimed task to `open`, update `meta.provenance`:
      - Preserve `created_by` and `needs_by`
      - Set `for = null`, `assigned_by = actor`, `released_by = actor`
    - Emit `task.released` event payload including `{ released_by: actor, assigned_by: actor, for: null }`.
  - **`rejectTask(id, me, options)`:**
    - When `restoreOpen === true` (`reopen: true` or pending brief edit restored to `open`), update `meta.provenance`:
      - Preserve `created_by` and `needs_by`
      - Set `for = null`, `assigned_by = actor`, `released_by = actor`
  - **`updateTask(id, me, options)`:**
    - Extend `UpdateTaskOptions` with optional `needs?: number[] | null` and optional `for?: string | null` (distinguishing `for === undefined` [unchanged] from `for === null` [explicitly return to open pool!]).
    - **Trust guard for `for` / `needs` mutations:** Reject `external_bridge` and `untrusted` actors attempting to modify `for` or `needs` with `BusError("permission_denied", ...)`.
    - **Dependency validation when `options.needs !== undefined`:**
      - Validate positive unique integers via `validateNeedsInput(options.needs)`.
      - Reject self-dependency (`depId === id`), missing dependency task (`invalid_dependency`), cancelled dependency task (`invalid_dependency`), and **dependency cycles** (DFS/BFS walk across all tasks verifying `id` is not reachable from any `depId` via `needs`, throwing `BusError("invalid_dependency", "dependency cycle detected ...")`).
    - **Unchanged-write preservation (critical!):**
      - Only update `provenance.for` and `provenance.assigned_by = actor` when `options.for !== undefined` AND normalized `nextFor !== prevFor` (or `prevAssignedBy === null` and caller explicitly sets `for` including `null`). Also if `nextFor === null` when `prevFor !== null`, set `released_by = actor`.
      - Only update `provenance.needs_by` when `options.needs !== undefined` AND the sorted/exact `needs` array actually changed: if `nextNeeds.length === 0`, set `needs_by = null`; if `nextNeeds.length > 0` and changed, set `needs_by = actor`.
      - If caller only edits `title` or `body`, `assigned_by`, `released_by`, and `needs_by` MUST remain byte-for-byte unchanged!
  - **`assignTask(id, me, options)` (or via `updateTask`):**
    - Support assigning/unassigning (`for: string | null`, `{ pool: true }`) an `open` or `claimed` task (reject terminal states `completed`/`failed`/`cancelled` and `waiting_human` with `invalid_state`).
    - When returning a **claimed** task to the pool via `assign --pool` (`for: null`), require either the current claim owner OR `human_supervisor` trust (otherwise `permission_denied`); if claimed and returned to pool by supervisor/owner, also release the claim (`status = 'open'`, `claimed_by_id = NULL`, `claimed_by_name = NULL`, `lease_expires_at = NULL`, `epoch = epoch + 1`) and record `for = null`, `assigned_by = actor`, `released_by = actor`!
  - **Claim targeting respect (`claimTask`):**
    - When `claimTask` picks from the open pool (`options.id == null`), skip tasks whose `provenance.for` is non-null AND does not match `me.id`, `me.name`, or an explicitly passed `options.for` / `me.role` (preserving open-pool tasks with `for === null` claimable by anyone). When `options.id` is explicitly specified, allow claiming by matching target or `human_supervisor`, or reject with `permission_denied` if assigned to a different specific peer (unless `force`).

- **FR-6 (CLI, MCP & `board-compat` Surface for Task Provenance & Stdin Polish):**
  - **CLI (`bin/bus.ts`):**
    - Add `peer-bus tasks create <title> ... [--for <target>]`
    - Add `peer-bus tasks update <id> [--title ...] [--body ...] [--needs 1,2|--clear-needs] [--for <target>|--pool]`
    - Add `peer-bus tasks assign <id> <target|--pool>`
    - Uniform stdin `-` support: resolve `-` via `readStdin()` (dropping trailing newline) for `tasks hold --reason -`, `tasks approve --note -`, `tasks reject --note -`, and `tasks reserve --body -` (in addition to existing `complete`/`fail`/`create`/`update`).
    - Render compact provenance summary in `formatTasks()` (`src/format.ts`) when `for`, `assigned_by`, `released_by`, or `needs_by` is present.
  - **MCP (`src/mcp.ts`):**
    - Keep `TOOLS.length === 8` (NO new tool!).
    - Extend `peer_tasks` input schema and switch handler with `action: "assign"` (`id`, `for` / `pool`), optional `for` on `create`/`update`, and optional `needs` on `update`.
  - **`board-compat` (`src/board-compat.ts`):**
    - Add `POST /tasks/:id/assign` accepting `{ for: string | null }` or `{ pool: true }`.
    - Accept `for` on `POST /tasks` and `for` / `needs` on `PATCH /tasks/:id`.
    - Enrich task JSON responses in `board-compat.ts` with top-level additive provenance view fields (`for`, `assigned_by`, `released_by`, `needs_by`) extracted from `task.meta.provenance` (leaving `task.meta.provenance` intact as well).
    - Add `"author_labels"`, `"post_message_labels"`, and `"task_provenance"` to `GET /api/v1/info` `capabilities`.
  - **Supervisor Console (`src/ui-assets.ts`):**
    - In `renderTaskRow(t)`, display a compact subtle chip when `t.meta?.provenance?.for` is set (`for <target>`) or when an open task was returned to pool by someone other than its creator (`pool ← <released_by.name>`).

#### Slice 3 — Supervisor Console Quiet Structured-Payload Block Reader (`peer-bus ui`)

- **FR-7 (Quiet Hairline Disclosure for `meta.data`):**
  - In `renderMessageRow()` (`src/ui-assets.ts`), whenever `m.meta && m.meta.data && typeof m.meta.data === "object" && !Array.isArray(m.meta.data) && Object.keys(m.meta.data).length > 0`, render a `.data-block` element directly below the message text.
  - **Default collapse state:**
    - If `m.text` has non-empty trimmed prose, `.data-block` starts **collapsed** (`aria-expanded="false"`).
    - If `m.text` is empty/whitespace-only (structured-only message), `.data-block` starts **open** (`aria-expanded="true"`).
    - Persist user toggle state per `m.id` in `state.expandedDataIds` (surviving SSE snapshot refreshes!).
  - **Quiet unboxed visual style:**
    - Render the toggle trigger as a single subtle hairline row (`.data-toggle`) — NO heavy card border, NO loud background fill — showing `▸`/`▾`, a quiet tag (`handoff/v1`, `offload-result/v1`, or `data`), and a concise inline key preview (e.g., `{ status, summary, files, checks }` truncated at 4 keys + `+N`).
    - Include a top-level lossless `Copy` button on the `.data-toggle` row that copies `JSON.stringify(data, null, 2)`.

- **FR-8 (Semantic Summaries for `handoff/v1` and `offload-result/v1`):**
  - When `data.schema === "handoff/v1"`:
    - Disclosure header displays: `handoff/v1 · <status> · <facts.length> facts · <files.length> files` (plus pass/fail check count if `checks` present).
    - Expanded view defaults to a clean **Summary** layout showing `summary`, `status`, `branch`/`commit`, `facts` (distinct styling for `retired` vs `active`), `files`, `checks`, `next_actions`, and `blockers`, with a quiet inline `Summary | JSON` mode toggle to inspect the raw interactive JSON tree.
  - When `data.schema === "offload-result/v1"` (or `m.meta.offload_result`):
    - Disclosure header displays: `offload-result · exit <exit_code> · <host> · <duration>` (plus `timed_out`/`cancelled` badge if true).
    - Expanded view shows key execution metrics + expandable redacted `stdout_tail` / `stderr_tail` + `Summary | JSON` toggle.

- **FR-9 (Interactive Lazy JSON Tree with Pagination & Safety Guards):**
  - Render nested objects and arrays lazily on click (do not pre-render deep collapsed subtrees into the DOM).
  - Compact inline preview for short flat objects/arrays (`<= 60` rendered chars and `<= 3` entries, all scalar values).
  - Paginate arrays with `> 50` items in chunks of `50`, rendering a `"Show 50 more (N remaining)"` button.
  - Enforce max recursion depth (`12`) and `WeakSet` cycle detection (rendering `[max depth]` / `[circular]` safely without throwing).

- **FR-10 (Middle-Truncation & Lossless Copy):**
  - For unbroken string values (`> 48` chars with no whitespace — file paths, URLs, git SHAs, UUIDs, session IDs):
    - Display middle-truncated text preserving the prefix and trailing segment (for `/`-delimited paths, preserve leading root + `/…/` + trailing `filename` or last 2 segments; for opaque tokens/SHAs/UUIDs, preserve first `18` chars + `…` + last `12` chars).
    - Render a stationary inline `↗` / `↙` toggle button (`.jv-trunc-btn`) to expand/collapse full text in place.
  - Every scalar/container row renders a lossless `.jv-copy` button copying the exact untruncated source value (raw string for strings; `JSON.stringify(val, null, 2)` for objects/arrays).
  - Use CSS `:hover:not(:has(.jv-row:hover))` scoping so only the deepest hovered row reveals/highlights its Copy button.

- **FR-11 (IEEE-754 Safe JSON-in-String & `textContent`-Only Markdown-in-String):**
  - **JSON-in-string:** When a string value trims to `{...}` or `[...]` (length `>= 2` and `<= 16384`):
    - First run an IEEE-754 safe-integer guard: if the raw JSON string contains an unquoted integer literal with `>= 16` digits (`/(?:^|[:,\[\s])-?\d{16,}(?=[,\]\}\s]|$)/` outside quotes, or compare `String(parsedInt)` against raw token), **do not auto-parse** (avoid silently corrupting 64-bit IDs); keep mode at `text` with a subtle `64-bit int` note.
    - When safe and `JSON.parse` succeeds to an object/array, offer inline pill switcher `json | text | escaped` (default `json`) where `json` renders the nested interactive tree, `text` renders the raw string, and `escaped` renders `JSON.stringify(str)`. Copy ALWAYS copies the original string!
  - **Multi-line Markdown-in-string:** When a string contains `\n` AND at least one Markdown cue (`/^#{1,6}\s/m`, `/^```/m`, `/^\s*[-*+]\s/m`, `/^\s*\d+\.\s/m`, `/\[[^\]]+\]\(https?:\/\/[^)]+\)/`, or `` /`[^`\n]+`/ ``):
    - Offer inline pill switcher `text | markdown | escaped` — **defaulting strictly to `text`** so raw logs, compiler output, and stack traces are never mangled automatically!
    - When the user clicks `markdown`, render using a deterministic, zero-dependency, **100% `textContent`-only DOM builder** supporting:
      - Headings (`#`–`####` → `<div class="md-h">`), paragraphs, unordered & ordered lists (`<ul>`/`<ol>`/`<li>`), fenced code blocks (`<pre class="md-code"><code>`), inline code (`<code class="md-inline">`), `**bold**` (`<strong>`), `*italic*` (`<em>`), and safe links `[label](url)` ONLY when `url` starts with `https://` or `http://` (rendered as `<a target="_blank" rel="noopener noreferrer">`).
      - **Strict XSS defense:** Reject/render-as-plain-text any `javascript:`, `data:`, `vbscript:`, `file:`, or raw HTML tags (`<script>`, `<img onerror=...>`, `<svg onload=...>`). NEVER call `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `setAttribute("style", ...)`.
    - Copy ALWAYS copies the original raw unrendered string!

#### Slice 4 — Supervisor Console Opt-In `ThreadProjector` & Folding (`peer-bus ui`)

- **FR-12 (Pure `ThreadProjector` Pipeline & Invariant Guard):**
  - Implement pure `safeProjectThread(input, projectors)` in `src/ui-assets.ts` (`APP_JS`):
    - `input`: `{ rootId, messages, reactions, unreadIds: Set<number>, focusedMessageId?: number | null }`.
    - Runs registered projectors in order; uses the first non-null `ThreadViewModel`.
    - **Exact-permutation validator (`validateThreadViewModel`):** Verifies that flattening `sections.flatMap(s => s.messageIds)` produces the exact same length as `input.messages` AND contains every `m.id` from `input.messages` **exactly once** (zero drops, zero duplicates, zero invented IDs).
    - Wraps every projector call in `try { ... } catch { return null; }`. On any exception or invariant failure, gracefully falls back to `null` (flat chronological log).
    - **Unread / focused lock-open:** Automatically overrides `section.defaultOpen = true` and `section.lockedOpen = true` whenever any `id` in `section.messageIds` is in `input.unreadIds` or equals `focusedMessageId`.

- **FR-13 (Built-In Projectors for `peer-bus` Workflows):**
  - **`handoff-offload` projector:**
    - Activates when `messages.length >= 3` and the thread contains at least one `handoff/v1` payload, `offload-result/v1` payload, `labels.kind === "offload"` / `meta.offload_carrier`, or `meta.loop_guard?.tripped === true`.
    - Hoists header facts (`headerFacts`): latest `handoff/v1` `status`, `branch`/`commit`, `checks` summary (`N pass / M fail`), or latest `offload_result` (`exit <code>`, `host`, `duration_ms`).
    - Partitions ALL message IDs cleanly into non-empty sections (preserving chronological order within each section):
      1. `Primary` (`defaultOpen: true`): thread root message + latest non-noise terminal/handoff/result reply (plus any `steer` / `ask` messages).
      2. `Earlier Rounds` (`defaultOpen: false`): superseded earlier `handoff/v1` or intermediate worker updates.
      3. `Internal & Noise` (`defaultOpen: false`, `kind: "noise"`): offload artifact-carrier messages (`meta.offload_carrier` / `labels.kind === "offload_carrier"`), `meta.loop_guard?.tripped` polite acks, and pure short ack notes (`"ack"`, `"ok"`, `"thanks"`, `"got it"`, `"roger"` with no `meta.data` and no attachments).
    - Only activates if it actually folds at least 1 message into a collapsed/noise section OR hoists at least 1 header fact (otherwise returns `null` so simple 3-message chats stay flat!).
  - **`approval-review` projector:**
    - Activates when `messages.length >= 3` and thread carries approval-related messages (`labels.kind === "approval"` or `meta.approval` or `task_approval` metadata) with at least 1 intermediate ping/noise reply.
    - Hoists decision status (`approved` / `rejected` / `waiting_human`) and decider into `headerFacts`; keeps root + decision open and folds intermediate wait/ping noise.

- **FR-14 (Thread Drawer UX, `Raw` Toggle & Disclosure Persistence):**
  - In `#thread-drawer` header (`src/ui-assets.ts`), when a projector produces a `ThreadViewModel`:
    - Show a compact projector badge (e.g., `Projected · 2 folded`) and a 1-click **`Raw` / `Projected` toggle button** (`#thread-raw-toggle`).
    - Render hoisted `headerFacts` as a quiet single-line hairline fact strip (`.thread-facts`) above `#thread-messages`.
    - Render collapsible sections (`.thread-sec` with `.thread-sec-head` button showing section title + message count + `▸`/`▾`). Clicking toggles open/closed and persists in `state.threadSectionState.get(rootId)` across SSE live refreshes.
    - Track `state.threadSeenMaxId.get(rootId)` on open/refresh so any newly arrived message ID `> prevMax` is passed in `unreadIds`, automatically locking its section open with a quiet `new` dot.
    - Clicking `Raw` switches `#thread-messages` immediately to the unmodified chronological list of all `data.messages` (with zero header folding); clicking `Projected` restores the projected view.

### User Experience
- **Aesthetic consistency:** Match `peer-bus ui`'s existing minimalist editorial monochrome + warm accent palette (`--ink`, `--ink-2`, `--ink-3`, `--line`, `--line-soft`, `--mono`, `--accent`). Structured data disclosures use hairline separators and muted typography — never bulky colored JSON boxes.
- **Mobile & narrow drawer:** `.thread-drawer` (`340px` desktop, stacked `100%` below `1040px`) must handle long paths/SHAs cleanly via middle-truncation without horizontal page overflow.
- **Accessibility:** All disclosure toggles, mode switches, and `Raw` toggles use native `<button type="button">` with `aria-expanded` / `aria-pressed` attributes and keyboard focus visibility.

### Edge Cases

| Scenario | Expected Behavior |
|---|---|
| Peer calls `updateMessageLabels` with `{ set: { "status": "triaged", "board.author.wake": "none" } }` on someone else's message | Entire request fails with `403 permission_denied`; **neither** `status` nor `board.author.wake` is modified; zero `message.labels_updated` events emitted. |
| Peer tries to `unset: ["author.status"]` on someone else's message | Rejected with `403 permission_denied`; label untouched. |
| Author sets `board.author.wake=none` on `send`, then later updates it to `board.author.wake=mention` or unsets it | Allowed; succeeds atomically across SQLite, MD, and Postgres. |
| Caller sets `board.task=open` or `__proto__=polluted` | Rejected with `400` (`reserved_label` / `validation_error`) on `send`, `createTask`, `scheduleMessage`, and `updateMessageLabels`. |
| Task created before `v1.8.0` (no `meta.provenance`) is read after upgrade | `extractTaskProvenance(task.meta)` returns `null`; `board-compat` returns `for: null, assigned_by: null, released_by: null, needs_by: null` (never invents creator). |
| Peer edits only `title` on a task that has `needs: [1]` set by Dan | `needs_by` stays Dan; `assigned_by` stays unchanged. |
| Peer B releases task #5 back to pool (which Dan created with `for: "fixer"`) | `for` becomes `null`, `assigned_by` becomes Peer B, `released_by` becomes Peer B — an agent checking `assigned_by.trust === "human_supervisor"` immediately sees Peer B (not Dan) returned it to the pool! |
| Caller calls `updateTask(2, me, { needs: [3] })` when task #3 already depends on #2 | Rejected with `400 invalid_dependency` (`dependency cycle detected`). |
| `meta.data` contains a string `'{"snowflake_id": 9007199254740993}'` | IEEE-754 safe-integer guard detects `>= 16`-digit integer literal and keeps mode as `text` (no silent rounding to `9007199254740992`). |
| `meta.data` string contains `[click](javascript:alert(1))` and `<img src=x onerror=alert(1)>` and user toggles Markdown mode | Rendered via `textContent`-only DOM nodes; `javascript:` link rendered as inert plain text, raw HTML rendered literally as text; zero XSS and zero `innerHTML`/`style` calls. |
| A buggy or custom `ThreadProjector` drops a message, duplicates an ID, invents an ID, or throws an Error | `safeProjectThread` catches/detects violation and falls back cleanly to chronological flat log with zero UI crash. |
| New message arrives via SSE into an already-open projected thread inside a collapsed/noise section | New ID is flagged in `unreadIds`, forcing that section open automatically so the supervisor never misses a live reply. |

---

## Technical Considerations

### Constraints
1. **Zero runtime npm dependencies:** `package.json` `"dependencies"` MUST remain absent/empty. Use only Node 22.13+ / Bun stdlib and vanilla browser JS/CSS in `src/ui-assets.ts`.
2. **Zero SQL DDL schema migrations:** `schema.sql` and all `CREATE TABLE` statements in `src/store/sqlite.ts` and `src/store/postgres.ts` MUST NOT be altered. All new task provenance lives in `tasks.meta.provenance`.
3. **Strict MCP tool budget (`<= 8` tools):** `TOOLS.length` in `src/mcp.ts` MUST remain `8`.
4. **3-Backend parity & dual-runtime parity:** Every Slice 1 & Slice 2 store behavior MUST work identically on `SqliteBusStore`, `MarkdownBusStore`, and `PostgresBusStore` (tested with `FakeDb` + unit/conformance tests), and the full suite MUST pass under both Node 22+ (`bun run test`) and Bun (`bun --bun run test -- --no-file-parallelism`).
5. **Strict `peer-bus ui` CSP & `FakeElement` VM compatibility:**
   - `script-src 'self'`, `style-src 'self'`, zero inline `<script>`, zero `style=""` attributes, zero `element.style.*` mutations, zero `innerHTML` / `outerHTML` / `insertAdjacentHTML`, zero external URLs.
   - All new client code in `src/ui-assets.ts` MUST run cleanly inside `test/ui.test.ts`'s `FakeElement` sandbox AND in real headless Chromium (`test/ui-e2e.test.ts`).
6. **GitHub push protection hygiene:** Never embed raw secret-shaped literals in test files — construct synthetic test tokens via runtime concatenation if needed.

### Integration Points
- **Storage layer (`src/store/types.ts`, `src/store/sqlite.ts`, `src/store/md.ts`, `src/store/postgres.ts`):** Shared pure helpers (`isAuthorLockedLabelKey`, `isReservedBoardLabelKey`, `applyLabelMutation`, `TaskProvenanceMeta`, `validateNeedsCycle`, `applyTaskProvenancePatch`) live in `src/store/types.ts` so all 3 backends stay strictly consistent with minimal duplication.
- **HTTP `board-compat` (`src/board-compat.ts`):** Adds `POST /messages/:id/labels`, `if` support, `reserved_label` error code mapping, `POST /tasks/:id/assign`, `for`/`needs` on task create/patch, additive provenance fields on task JSON payloads, and updated `/api/v1/info` capabilities.
- **MCP & Daemon (`src/mcp.ts`, `src/daemon-engine.ts`):** Propagates author-label ownership errors and wires `peer_tasks` `assign` + `for`/`needs`.
- **CLI & Formatter (`bin/bus.ts`, `src/format.ts`):** Adds `tasks assign`, `tasks update --needs/--for/--pool`, `tasks create --for`, `msg-label --force`, uniform stdin `-`, and provenance formatting.
- **Supervisor Console (`src/ui.ts`, `src/ui-assets.ts`):** Renders `meta.data` quiet block reader and `ThreadProjector` drawer strictly inside `APP_HTML` / `APP_CSS` / `APP_JS` (zero new runtime endpoints required; `/api/snapshot` and `/api/thread/:id` already return full `m.meta` and `t.meta`!).

### Data Requirements
- **Storage footprint:** `tasks.meta.provenance` adds ~250–450 bytes of compact JSON inside existing `tasks.meta` JSONB/TEXT column. No new indexes or migrations required.
- **Backward compatibility:** Existing SQLite `.sqlite`, Markdown `.md`, and Neon Postgres databases open and operate with zero migration steps; pre-v1.8 rows without `meta.provenance` are treated cleanly as legacy (`null` provenance fields).
- **Privacy & safety:** No secrets or tokens added to provenance (`id`, `name`, `trust`, `at` only). Existing `assertNoInlineSecrets()` continues to scan all message/task text, labels, and `data`.

---

## Agent Execution Contract

### Authoritative Sources

| Source | Path or link | Definitive for |
|---|---|---|
| This PRD | `/Users/dan/code/peer-bus/docs/rfcs/peer-bus-v1.8-board-provenance-ui-prd.md` | Scope, FR-1..FR-14, invariants, slice boundaries |
| Shared store contract | `/Users/dan/code/peer-bus/src/store/types.ts` | Error codes, label & task validators, `BusStore` interface |
| Three backend implementations | `/Users/dan/code/peer-bus/src/store/{sqlite,md,postgres}.ts` | 3-backend behavioral parity |
| Board-compat adapter | `/Users/dan/code/peer-bus/src/board-compat.ts` | HTTP routes, error status mapping, capabilities |
| Supervisor Console UI & tests | `/Users/dan/code/peer-bus/src/ui-assets.ts`, `/Users/dan/code/peer-bus/test/ui.test.ts` | Strict CSP, `FakeElement` sandbox rules, visual tokens |
| Security & trust zones | `/Users/dan/code/peer-bus/src/security.ts` | `TrustZone`, `inferTrustZone`, `isHumanActor`, `assertNoInlineSecrets` |
| Swarm handoff & offload specs | `/Users/dan/code/peer-bus/src/swarm.ts`, `/Users/dan/code/peer-bus/src/node-spec.ts` | `handoff/v1` and `offload-result/v1` field schemas |

### Do Not Touch

| Path or system | Reason it is off limits |
|---|---|
| `main` branch, `origin` remote, git tags, npm registry | Work exclusively on new local branch `feat/board-provenance-ui`; Dan reviews, merges, tags, and publishes. |
| `schema.sql` and all SQL `CREATE TABLE` / `ALTER TABLE` DDL | Hard zero-DDL-migration invariant across SQLite and live Neon Postgres. |
| `package.json` `"dependencies"` | Hard zero-runtime-dependencies invariant. |
| `~/.config/peer-bus/postgres.env` & live Neon Postgres DB | Production live cluster (`Hades`, `pipsqueek`, `spark3`, `spark4`). All tests and live dogfooding MUST use isolated `/tmp` stores. |
| Live `launchd`/`systemd` daemons (`io.peer-bus.node`, `io.peer-bus.ui`, `agy-sidecar`, `peer-bus serve`) & `spark1`/`spark2` | Active user infrastructure; never kill, restart, or mutate during `/goal` execution. |
| `TOOLS` count in `src/mcp.ts` (must remain `<= 8`) | Hard MCP tool-budget invariant. |

### Requirement Verification Map

| Requirement | How it is verified | Who verifies |
|---|---|---|
| FR-1 | Unit tests in `test/author-labels.test.ts` validating 64-char keys, `__proto__`/`constructor`/`prototype` rejection, control-char rejection, `board.*` reserved rejection (`reserved_label`), bare prefix rejection. | Automated (Vitest Node + Bun) |
| FR-2 | 3-backend conformance test (`sqlite`, `md`, `postgres` mock) in `test/author-labels.test.ts` verifying author create/set/unset succeeds, non-author set/unset throws `permission_denied` atomically (sibling non-author labels untouched, 0 events emitted), and human `force` works only when explicitly requested with `human_supervisor` trust. | Automated (Vitest Node + Bun) |
| FR-3 | HTTP tests in `test/author-labels.test.ts` & `test/swarm-100x.test.ts` verifying `POST` + `PATCH /messages/:id/labels`, both `if` & `if_match`, `403 permission_denied`, `400 reserved_label`, `409 conflict`, plus CLI `msg-label` & MCP `peer_label` tests. | Automated (Vitest Node + Bun) |
| FR-4 | Unit tests in `test/task-provenance.test.ts` + static check asserting zero DDL edits in `git diff main -- schema.sql src/store/` and legacy pre-v1.8 task rows returning `null` provenance safely. | Automated (Vitest Node + Bun) |
| FR-5 | 3-backend conformance tests (`sqlite`, `md`, `postgres` mock) in `test/task-provenance.test.ts` covering create (`for` set & open-pool `for: null`), `releaseTask`, `rejectTask({ reopen: true })`, `assignTask` (`--pool` & targeted), `updateTask` (`needs` cycle/cancelled/self-dep rejection + unchanged-write preservation), and targeted `claimTask` filtering. | Automated (Vitest Node + Bun) |
| FR-6 | Tests covering CLI `tasks assign`, `tasks update --needs/--for/--pool`, stdin `-` for `--reason`/`--note`/`--body`, MCP `peer_tasks` `assign` (`TOOLS.length === 8`), `board-compat` `POST /tasks/:id/assign` & `/api/v1/info` capabilities, and `renderTaskRow` provenance chip in `test/ui.test.ts`. | Automated (Vitest Node + Bun) |
| FR-7 | VM DOM tests (`test/ui.test.ts`) + Playwright E2E (`test/ui-e2e.test.ts`) verifying collapsed default when prose exists, open default when prose is empty, disclosure toggle persistence across refresh, zero `innerHTML`/inline `style`. | Automated (Vitest + Playwright) |
| FR-8 | VM DOM tests + Playwright E2E verifying `handoff/v1` (active vs retired facts, files, checks, `Summary | JSON` toggle) and `offload-result/v1` summary rendering. | Automated (Vitest + Playwright) |
| FR-9 | VM DOM tests verifying inline compact preview, lazy subtree expansion, >50 array pagination (`Show 50 more`), max depth 12 guard, and circular reference guard. | Automated (Vitest Node + Bun) |
| FR-10 | VM DOM tests + Playwright E2E verifying middle-truncation on long paths/SHAs with `↗`/`↙` toggle, lossless Copy payload accuracy, and CSS `:not(:has(.jv-row:hover))` rule presence. | Automated (Vitest + Playwright) |
| FR-11 | VM DOM security tests verifying IEEE-754 16+ digit safe-integer guard (no rounding), `json | text | escaped` switching, `text | markdown | escaped` defaulting to `text`, `textContent`-only Markdown DOM rendering, and rejection of `javascript:` / `data:` / `<script>` / `<img onerror>` XSS payloads. | Automated (Vitest + Playwright) |
| FR-12 | Pure unit tests in `test/ui.test.ts` verifying `safeProjectThread` catches thrown errors, rejects dropped/duplicated/invented IDs (falling back to flat log), and locks open unread/focused sections. | Automated (Vitest Node + Bun) |
| FR-13 | VM DOM tests + Playwright E2E verifying `handoff-offload` projector (header facts, primary vs earlier rounds vs noise folding) and `approval-review` projector, plus non-activation on plain 3-message chats. | Automated (Vitest + Playwright) |
| FR-14 | Playwright E2E (`test/ui-e2e.test.ts`) verifying `#thread-raw-toggle` switches cleanly between Projected and Raw chronological views, disclosure state survives SSE reload, and newly arrived SSE reply into folded section locks it open. | Automated (Playwright E2E) |

### Stop and Escalate

| Condition | Escalate to |
|---|---|
| Any requirement appears to require a SQL DDL migration or adding a runtime npm dependency | Dan |
| Any existing test in the repository breaks due to widening `LABEL_KEY_RE` or rejecting `board.*` labels in a way that suggests a breaking protocol change | Dan |
| Playwright browser binaries are missing or cannot launch in the environment | Dan |
| Ambiguity about whether a `board-compat` endpoint response shape breaks an external client expectation | Dan |

---

## Dependencies & Risks

### Dependencies

| Dependency | Owner | Status | Impact if Delayed |
|---|---|---|---|
| Clean `main` baseline (`aa7a71f`, `v1.7.2`) | Dan | Complete | Blocks branch creation |
| Playwright Chromium available locally (already verified green on `v1.7.2`) | Local dev env | Complete | Blocks Slice 3/4 E2E verification |

### Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Subtle 3-backend divergence between `sqlite.ts`, `md.ts`, and `postgres.ts` for `updateMessageLabels` or `updateTask` | Medium | High | Centralize ALL label-ACL, cycle-detection, and provenance-transition pure logic in `src/store/types.ts`; run identical conformance test suites against all 3 stores. |
| `FakeElement` in `test/ui.test.ts` missing a DOM method used by the new JSON/Markdown/Projector renderer (e.g., `setAttribute`, `getAttribute`, `removeAttribute`, `closest`) | Medium | Medium | Audit `FakeElement` up front; keep `APP_JS` DOM API usage minimal (`mk`, `classList`, `textContent`, `dataset`, `addEventListener`, `replaceChildren`) and extend `FakeElement` cleanly only for standard read-only attributes (`aria-*`) if needed — NEVER weaken its `innerHTML` / `style` throws! |
| CSS `:has()` behavior or hover readability on mobile touch screens | Low | Low | Scope `.jv-row:hover:not(:has(.jv-row:hover)) > .jv-copy` on hover-capable devices (`@media (hover: hover)`) and keep Copy accessible on touch devices (`@media (hover: none)`). |
| `MarkdownBusStore` YAML/frontmatter round-trip fidelity for `meta.provenance` or `board.author.*` label keys | Low | High | Add explicit Markdown store persistence & reload tests in both `test/author-labels.test.ts` and `test/task-provenance.test.ts`. |

---

## Timeline & Milestones

| Milestone | Description | Target |
|---|---|---|
| Commit 0 | Create `feat/board-provenance-ui` branch; commit this PRD | Immediate |
| Slice 1 | Author-locked labels (`board.author.*`, `author.*`), reserved `board.*`, prototype-key guard, `POST`+`PATCH /messages/:id/labels` + tests | Slice 1 commit |
| Slice 2 | Zero-DDL task provenance (`tasks.meta.provenance`), `assign`, `updateTask` `needs`/`for` + cycles, `board-compat` v0.87, CLI stdin `-`, MCP `peer_tasks` `assign` + tests | Slice 2 commit |
| Slice 3 | Supervisor Console quiet structured-payload block reader (`meta.data`, `handoff/v1`, `offload-result/v1`, middle-truncation, Copy, JSON-in-string, Markdown-in-string) + tests | Slice 3 commit |
| Slice 4 | Supervisor Console opt-in `ThreadProjector` & folding (`safeProjectThread`, `Raw` toggle, `handoff-offload` & `approval-review` projectors) + Playwright E2E + README | Slice 4 commit |
| Final Gate | Typecheck, build, Node + Bun + Playwright suites, invariant audit, isolated `/tmp` live dogfood, debrief report | Release-ready branch for Dan |

---

## Open Questions

All design decisions above have explicit defaults so execution can proceed autonomously without blocking:
- [x] Author-locked prefixes: support both `board.author.*` (vercel/board compat) and `author.*` (native alias), strict exact-author by default.
- [x] Provenance storage: `tasks.meta.provenance` (zero DDL), legacy rows read `null`.
- [x] Markdown-in-string default mode: `text` (opt-in `markdown`), 100% `textContent`-only DOM builder.

---

## Appendix

### Related Documents
- `peer-bus` Nodes & Offload RFC: `/Users/dan/code/peer-bus/docs/rfcs/peer-bus-nodes.md`
- `vercel/board` upstream references (`@vercel/board@0.87.1`): PRs `#1125` (author labels), `#1115` & `#1078` (`assignedBy`/`needsBy`), `#1085`/`#1112`/`#1117` (quiet JSON block reader), `#1086` (`ThreadProjector`), `#1066` (CLI stdin `-`).

### Revision History

| Version | Date | Author | Changes |
|---|---|---|---|
| 1.0 | 2026-12-19 | Antigravity / Dan | Initial Double Diamond synthesis & PRD for `peer-bus v1.8.0` |
