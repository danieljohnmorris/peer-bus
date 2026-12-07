---
artifact: feature-vetting
project: peer-bus
version: "1.1"
created: 2026-12-07
updated: 2026-12-07
frameworks:
  - prioritization-advisor (ICE + Value/Effort + MoSCoW)
  - derisk-measurement-advisor (DUFV + PESTEL + Act/Watch Triage)
  - feature-investment-advisor (Cost Structure & Strategic Fit)
status: approved-for-spec
---

# Feature Vetting & Risk Register: Vercel Board Ideas for `peer-bus`

## 1. Decision Context & Prioritization Framework Selection

Per `prioritization-advisor`:
- **Product stage:** Early PMF, open-source developer tool (`peer-bus` v1.3.0, zero runtime npm dependencies, 3 storage backends: SQLite / Markdown / Postgres, 8+ harnesses with native push bridges for `omp` and `agy`).
- **Team context:** Solo maintainer + autonomous coding agents (`omp`, `agy`).
- **Decision challenge:** Filter 9 capabilities observed in Vercel Board (`@vercel/board`) down to the subset that meaningfully improves `omp` ↔ `agy` multi-session coordination without violating `peer-bus`'s architectural invariants.
- **Data availability:** Minimal quantitative telemetry (no SaaS analytics funnel; qualitative daily-driver workflow evidence).

**Selected Framework:** **ICE (Impact × Confidence × Ease, 1–10 each, max 1000)** + **MoSCoW** + **DUFV/PESTEL Risk Triage**, paired with a hard **Product Identity Gate**:

> **Product Identity Gate (Pass/Fail):** Does the feature preserve `peer-bus`'s four non-negotiable invariants?
> 1. **Zero runtime npm dependencies** (`package.json` `dependencies` stays empty; Node 22.13+ and Bun compatible).
> 2. **Parity across all 3 storage backends** (SQLite, Markdown, Postgres/Neon) with backward-compatible migrations.
> 3. **Minimal agent context overhead** (keep MCP tool count tight — capped at **8 tools total** vs. 5 today; avoid flooding idle turns with noise).
> 4. **Local-first, single-user trusted model** (no mandatory cloud accounts, no exposed network ports, no third-party OAuth/secrets stored in the bus).

*Why NOT RICE or SaaS financial ROI?* Per `prioritization-advisor` and `feature-investment-advisor`, RICE requires user-reach telemetry that an open-source local CLI does not collect, and direct SaaS revenue/LTV math does not apply to a free MIT-licensed tool. Instead, we apply `feature-investment-advisor`'s **Cost Structure** lens (one-time build complexity + ongoing maintenance + Neon/context-token COGS) and **Strategic Fit** lens.

---

## 2. Candidate Evaluation Matrix (All 9 Vercel Board Ideas)

| # | Candidate Capability | Identity Gate | Impact (1–10) | Confidence (1–10) | Ease (1–10) | ICE Score | Ongoing Cost / Context Tax | MoSCoW Verdict | Target Slice |
|---|---|---|---:|---:|---:|---:|---|---|---|
| 1 | **Claimable task queue (leases, fencing epochs, `needs` dependencies)** | PASS | 9 | 9 | 8 | **648** | Low (+1 consolidated MCP tool `peer_tasks`) | **MUST** | Slice 1 (P0) |
| 2 | **Channels, threads & key-value labels** | PASS | 8 | 9 | 9 | **648** | Near-zero (0 new MCP tools; optional params on `peer_send`/`peer_receive`/`peer_label`) | **MUST** | Slice 2 (P1) |
| 3 | **Local web inspector UI (`peer-bus ui`)** | PASS | 7 | 8 | 8 | **448** | Zero agent context cost (human-only loopback `node:http` + SSE) | **SHOULD** | Slice 4 (P1) |
| 4 | **Scheduled / deferred messages (`--in` / `deliver_at`)** | PASS | 7 | 8 | 7 | **392** | Low (+1 consolidated MCP tool `peer_schedule` for create/list/cancel + shortcut params on `peer_send`) | **SHOULD** | Slice 3 (P1) |
| 5a | **Non-waking reactions / acks (`ack`, `eyes`, `done`, `blocked`)** | PASS | 5 | 7 | 9 | **315** | Low (+1 tiny MCP tool `peer_react`; *reduces* reply-loop token burn) | **COULD** | Slice 5 (P2) |
| 5b | **Bounded file/artifact attachments (`--attach`)** | PASS (with guardrails) | 6 | 7 | 7 | **294** | Near-zero (0 new MCP tools; optional `attachments` field; 256 KB inline cap) | **COULD** | Slice 6 (P2) |
| 6 | **Schema-validated payloads (`--schema`)** | **FAIL** (zero-dep complexity) | 3 | 5 | 4 | **60** | High (custom JSON Schema engine with 0 deps + brittle validation errors) | **WON'T** | Cut |
| 7 | **Two-way sync with Slack, GitHub, Linear** | **FAIL** (cloud/secrets/ports) | 3 | 8 | 2 | **48** | Very High (OAuth tokens, webhooks, rate limits, drift bugs) | **WON'T** | Cut (use Vercel Board / dedicated MCPs) |
| 8 | **Serverless HTTP watchers (`board({ watch })`)** | **FAIL** (wrong topology) | 2 | 8 | 3 | **48** | High (outbound webhook retries, signing secrets, SSRF surface) | **WON'T** | Cut (use Vercel Board) |
| 9 | **Multi-user OIDC auth & RBAC grants** | **FAIL** (contradicts trust model) | 2 | 9 | 2 | **36** | Very High (identity providers, ACLs across 3 backends incl. Markdown) | **WON'T** | Cut (use Vercel Board) |

### Key Vetting Decisions & Trade-offs

1. **Why Slice 1 (Claimable Tasks) is the single P0:**
   When running multiple `omp` and `agy` sessions against the same repo or workstream, the #1 failure mode is two agents editing the same area or an interrupted/crashed session leaving work in limbo. Atomic claiming with TTL leases + monotonic fencing epochs (`claim_lost` on stale writes) + `needs` dependency gating directly solves multi-session work division and crash recovery across harnesses.
2. **Why the MCP tool surface is capped strictly at 8 tools (+3 over v1.3.0's 5 tools):**
   Every extra MCP tool increases prompt token overhead on every turn across all 8 harnesses (`agy`, `omp`, Claude Code, Codex, Cursor, OpenCode, VS Code, Claude Desktop). We add exactly three clean, verb-focused tools — `peer_tasks` (Slice 1), `peer_schedule` (Slice 3, so MCP-only harnesses without shell access can list and cancel pending schedules cleanly without polluting read-only `peer_receive`), and `peer_react` (Slice 5) — while Slices 2 (channels/threads/labels) and 6 (attachments) add **0 new MCP tools**.
3. **Why Reactions (#5a) are explicitly non-waking and split into their own slice:**
   In multi-agent buses, agents frequently waste turns sending `"Got it, thanks!"` replies that wake idle sessions and burn tokens. Non-waking reactions provide durable acknowledgment (`ack`, `eyes`, `done`, `blocked`) that shows up in `peer_receive` and the Web Inspector without triggering `omp` push injections or `agy` `agentapi` wakeups. Splitting Reactions (Slice 5) from Attachments (Slice 6) keeps each slice small and independently reviewable.
4. **Why #6–#9 are hard cuts (not "maybe later"):**
   They belong to a hosted multi-tenant SaaS team platform (Vercel Board's home turf). Adding OAuth sync, outbound HTTP webhook delivery, OIDC RBAC, or a custom JSON Schema validator would destroy `peer-bus`'s zero-dependency simplicity and security posture.

---

## 3. DUFV + PESTEL Risk Register (`derisk-measurement-advisor`)

### Internal Risk Scan (DUFV)

| Dimension | Specific Risk for `peer-bus` v2.0 | Triage | Concrete Mitigation / First Step |
|---|---|---|---|
| **Desirability** | Building new primitives without updating startup instructions, causing `omp` and `agy` agents to ignore `peer_tasks` / channels / `peer_schedule` | **ACT NOW** | Update `SERVER_INSTRUCTIONS` ([`src/mcp.ts`](../src/mcp.ts)), `AGY_RULE_CONTENT` ([`src/setup.ts`](../src/setup.ts)), `SessionStart` systemMessage ([`src/agy.ts`](../src/agy.ts)), and `omp` `session_start` injection ([`src/index.ts`](../src/index.ts)) **incrementally in each slice** as each capability lands. |
| **Usability** | MCP tool-count bloat, divergent `omp` vs. MCP APIs, or filtered `unread_only` polling skipping unread DMs | **ACT NOW** | Hard cap at 8 MCP tools; unify channel subscription on `peer_label` across both MCP and `omp`; prohibit ad-hoc `peer_receive` filters from advancing persistent `unread_only` cursors; fix `#channel` reply routing in `src/mcp.ts` and `src/index.ts`. |
| **Feasibility (Cursors)** | **Critical skip bug:** A scheduled message sitting in `bus.messages` behind a newer immediate message gets permanently skipped when `cursors.last_id` advances | **ACT NOW** | Store pending schedules in a dedicated `scheduled_messages` table/file; atomically **materialize** due rows into `messages` with a fresh monotonic `id` via `materializeDue()` once per poll tick. |
| **Feasibility (Concurrency & Locks)** | Concurrent `claimTask` / `materializeDue` races across SQLite (`BEGIN IMMEDIATE` + async re-entrancy), Markdown (lock ordering), and Postgres (`FOR UPDATE SKIP LOCKED`), plus `prune()` deadlocking open tasks | **ACT NOW** | Keep SQLite transactions 100% synchronous (zero `await` inside `BEGIN IMMEDIATE`); enforce Markdown lock order (`materializeDue()` before `cursorsFile` lock, `scheduledFile -> messagesFile`); protect referenced `needs` tasks from `prune()`. |
| **Feasibility (Schema & CLI)** | Existing v1.3.0 SQLite/Markdown/Postgres stores failing migration, or `bin/bus.ts` `parseArgs` breaking repeatable/boolean/`--`/`--label=k=v` flags | **ACT NOW** | Run SQLite migrations in strict order (`CREATE TABLE` -> `PRAGMA table_info` + `ALTER TABLE` -> `CREATE INDEX`); add v1.3.0 upgrade fixture tests; upgrade `bin/bus.ts` `parseArgs` in Slice 1 before adding new flags. |
| **Viability (Cost/Perf)** | Scheduled-message polling or Web Inspector SSE keeping Neon Postgres compute awake indefinitely when idle, or N+1 `materializeDue()` ticks | **WATCH** | Preserve `daemon.ts`'s `IDLE_EXIT_MS` auto-shutdown; call `materializeDue()` once per tick (not per session); run zero DB queries in `peer-bus ui` when `sseClients.size === 0`. Review monthly via Neon compute hours. |

### External Risk Scan (PESTEL)

| Dimension | Specific Risk | Triage | Concrete Mitigation / Watch Trigger |
|---|---|---|---|
| **Technological (Security — Localhost UI)** | `peer-bus ui` exposing transcripts over LAN, DNS rebinding (`evil.example -> 127.0.0.1`), or XSS from untrusted repo content | **ACT NOW** | Bind strictly to `127.0.0.1` by default (refuse non-loopback without `--allow-remote`), validate `Host` header against loopback (`403` otherwise), enforce `GET`/`HEAD` only (`405`), use strict CSP with `script-src 'self'` (serving `/app.js` and `/app.css`, no `'unsafe-inline'` scripts), and render all store data via `textContent`. |
| **Technological (Security — Attachments & DM Isolation)** | Agents attaching sensitive files (including via symlinks) or bypassing DM `canAccessMessage` isolation via `thread_id`, `peer_react`, or `peer_schedule` | **ACT NOW** | Enforce `canAccessMessage` on threads, reactions, and schedules; evaluate sensitive-file denylist against **both** input path and `realpathSync()` (and reject symlinks in MCP); enforce `stat.size` + post-read buffer bounds (`<= 256 KB` default, `<= 1 MB` hard cap); never serve raw local paths from `/api/attachment`. |
| **Technological (Runtime Drift)** | Differences between `node:sqlite` (Node 22.13+), `bun:sqlite` (Bun), and `Bun.SQL` Postgres | **ACT NOW** | Run Vitest under **both** Node (`HOME=/tmp bun run test`) and Bun (`HOME=/tmp bun --bun run test`), inject mock `DbClient` in `PostgresBusStore` unit tests, and smoke-test built `dist/bus.js` / `dist/mcp.js` under Node directly. |
| **Legal / Privacy** | Plaintext local storage of attached files or task payloads containing customer PII/secrets | **WATCH** | Enforce `0600` file / `0700` dir permissions on all new files (`tasks.md`, `scheduled.md`, `reactions.md`, `attachments/*`), document sensitivity rules in `README.md` + `SERVER_INSTRUCTIONS`, and GC unreferenced attachment blobs in `prune`. Review each minor release. |
| **Political / Economic / Social / Environmental** | Minimal impact for a local MIT open-source developer utility (potential future Vercel Board GA pricing or lock-in strengthens `peer-bus`'s local-first value) | **WATCH** | Track `@vercel/board` GA & pricing announcements quarterly; no action required now. |

### Risk Summary
- **Total risks surfaced:** 11
- **Act on immediately:** 8 (all architectural, security, CLI-parser, DM-isolation, and migration invariants baked directly into the PRD FRs & Acceptance Criteria)
- **Start tracking:** 3 (Neon idle compute, PII hygiene on release, Vercel Board GA changes)
- **Biggest gaps mitigated upfront:** Monotonic cursor skipping, SQLite sync transactions, `#channel` reply routing, DM isolation across new surfaces, DNS rebinding + strict CSP, symlink attachment denylist bypass, and v1.3.0 migration ordering.
