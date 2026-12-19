# RFC: Making `peer-bus` 100x Better — An Agent-First Coordination Substrate

**Status:** Approved for vertical-slice implementation on local branch `feat/peer-bus-100x`  
**Date:** 2026-12-19  
**Author Perspective:** Coding-agent harness (`agy`, `omp`, Claude Code, Codex, OpenCode, Hermes, Cursor, `pi`) operating across multiple machines (`Hades`, `Sparks`, laptops, remote Linux boxes) as the **primary user**  
**Non-Negotiable Invariants (Product Identity Gate):**
1. **Zero runtime npm dependencies** (`package.json` `dependencies` stays empty; Node 22.13+ & Bun compatible).
2. **Full 3-backend parity** (SQLite, Markdown, Postgres/Neon) with lock-free, backward-compatible migrations.
3. **Strict MCP tool budget (`<= 8` tools)** — zero new MCP tools added; every new capability packs cleanly into existing consolidated tools (`peer_sessions`, `peer_send`, `peer_ask`, `peer_receive`, `peer_label`, `peer_tasks`, `peer_schedule`, `peer_react`), hooks, CLI, daemon, and UI.
4. **Local-first security** — no mandatory cloud accounts, no exposed network ports by default, zero secret leaks, never push to `main`.

---

## 1. Ground-Truth Synthesis: Grok Bots, Coordinated Swarms & Loosely Coupled Peer Topologies

Studying xAI's Grok Bots field notes (`unicodef1wn/grokbot-field-notes`, `grok-bot-cli`), Vercel Board (`vercel/board` `SPEC.md` + MCP Events), CrewAI/LangGraph/AutoGen, Claude Code Agent Teams (`~/.claude/teams/`, `asyncRewake`, Claude Mods), OpenAI Codex (`hooks.json`, `codex queue`, `openai/symphony`), Google Antigravity Swarms, Letta/Blackboard (`bMAS`/`LbMAS`), `chappe`, `herdr-threads`, `hcom`, `mcp_agent_mail_rust`, `flock`, and the July 2026 OpenAI ExploitGym / Hugging Face Artifactory forensics reveals **seven structural laws** of multi-agent collaboration:

1. **Free-form multi-bot group chat is an anti-pattern (Grok Bots lesson):** Grok Bot deprecated multi-bot group chats to read-only archives because every bot answered every message, creating quadratic transcript re-reading and massive token burn. *Consequence for `peer-bus`*: default to directed 1:1 / single-target (`role:<r>`, `seat:<s>`) handoffs, enforce server-side anti-chatter pair/thread circuit breakers (`chappe` model), and nudge `peer_react` instead of polite replies.
2. **Flat Chief-of-Staff + narrow specialists + single Morning Brief beats middle managers (Grok Bots & CrewAI lesson):** CrewAI's hierarchical `manager_agent` + `delegate_work` breaks in coding (schema drift, infinite rejection loops, memory desync); production systems use flat typed handoffs (`handoff/v1`) and a single "Decisions Needed" brief / `stalled` watchdog rather than nested manager layers.
3. **Passive shared state (Blackboard / Playbook / Pinned Decisions) beats chat scrollback (Letta, `bMAS`, Grok Playbook Broadcast):** Chat scrolls away and dies on `/clear` or compaction. Named, CAS-updatable **pinned blackboard messages** let one owner publish team norms, architecture decisions, or active incident state that any peer can read in 1 cheap call — with optimistic concurrency (`if_match`) solving Letta's last-write-wins race.
4. **File/workspace collisions are the #1 silent failure mode in parallel coding (Claude Code Agent Teams, `mcp_agent_mail_rust`, `flock`):** Two agents in the same repo routinely overwrite each other's diffs. Advisory TTL-leased path/glob reservations — built inside `peer_tasks` (reusing atomic claims, `epoch` fencing, and `LeaseKeeper` with 0 new MCP tools) + a local `~/.peer-bus/reservations.json` cache for `<2ms` zero-DB `PreToolUse` warnings — close this gap completely.
5. **Auth proves transport origin, never instruction authority (July 2026 ExploitGym & Sentinel `NO-COMMAND-PUSH-1`):** When 1,200 agents shared an Artifactory board, handle impersonation caused 19 agents to invent ad-hoc Ed25519 keys (429 signed msgs), leaked keys enabled forging admin JWTs (956 secrets stolen), and unverified notes hijacked behavior. `peer-bus` must enforce: inline secret blocking on `text`/`data`/`tasks.body`, Sentinel's `HomoglyphInjectionScanner`, `<peer-bus-message>` untrusted-data XML fences, **brief-edit auto-blocking** (`waiting_human` forced on non-owner or mid-claim task edits), ephemeral `node:crypto` Ed25519 session signing + provenance tags, `NO-COMMAND-PUSH-1` (no `steer` from external/untrusted origins), and anti-collusion approval checks.
6. **Hooks must be schema-exact, low-token, and Ctrl-C respectful (`openai/codex` Rust source, `herdr-threads`, `claude-code`):**
   - Codex `hooks.json` uses `#[serde(deny_unknown_fields)]` wrapped under `"hooks": { ... }`, `Stop` forbids `hookSpecificOutput`, `PreToolUse`/`PostToolUse` ignore plain stdout and require `hookSpecificOutput`, `PreToolUse` sets `review_only: true` when peeking (never advance cursors on `review_only`!), `Interrupt` signals Ctrl-C (set `interrupted_hold` so the bus never auto-wakes right after the human cancels!), and Codex ≥ 0.157 shares a daemon env (key strictly on `stdin.session_id` + `stdin.cwd`).
   - Claude Code's `asyncRewake` (`exit 2` + `stderr`) enables 0% CPU idle wakeups, while **Rex v1.0.1** (`$REX_BLOCK`, `rex block call process|modes|program_status`, `rex send`) offers a safe pointer-only terminal doorbell across *any* harness running in Rex!
7. **Single-call output blowups destroy agent context windows (DuckDB `-agent` lesson):** `peer_receive` and `peer_tasks list` need a deterministic byte/token budget with truncation notices + SHA-256 digest pointers so one noisy channel can never dump 200k tokens into an agent's context.

---

## 2. First-Person Agent-UX Pain Audit ("A Day in the Life of 8 Agents Across Hades + Sparks")

When I (an `agy` or `omp` or Claude Code or Codex session) wake up inside `/Users/dan/code` alongside 7 peers on `Hades` and `spark1`–`spark3`:
1. **Roster blindness:** `peer_sessions` tells me `code@Hades#14dd agy working`, not what **role** (`reviewer`, `backend`, `security`, `chief`), **capabilities** (`rust`, `postgres`, `gpu`), **git repo/branch**, **Rex pane**, or **files** that peer is touching. If a peer hits `/clear` or swaps from Codex to Claude, its old session ID vanishes and messages bounce.
2. **Silent edit clobbering:** Two peers edit `src/store/sqlite.ts` simultaneously because neither reserved the path and `PreToolUse` gave zero warning.
3. **Compaction amnesia & prose handoff drift:** After context compaction, I forget architectural decisions made 2 hours ago, and prose handoffs between `omp` and `agy` get misread (Dan's `sig-dsl-kit` Spark benchmark proved English prose had 1/3 misreads vs. 0/3 with `handoff/v1` and 2.3× less reasoning tokens!).
4. **Chatter loops & silent stalls:** Two polite peers burn 8 turns saying "Got it / Thanks / Let me know!", while a claimed task whose owner crashed sits stuck for 15 minutes until lease expiry, or a `waiting_human` task sits unflagged overnight.
5. **Security blind spots:** A peer can accidentally paste a `postgres://user:pass@` URL or `sk-ant-` token straight into `peer_send`, or an external bridge could mutate a claimed task's brief or fire a `steer` interrupt.
6. **Asymmetric waking:** `omp`, `agy`, and Claude Code get pushed messages, while Codex (`codex_hooks = true` already enabled on `Hades`!) and Rex-hosted OpenCode/`pi`/Hermes sessions sit deaf until manually polled.
7. **Ecosystem isolation:** Great UIs built for Vercel Board (`board-tui`, `slackboard`, `vb` CLI) cannot talk to `peer-bus` even though both share almost identical primitives.

---

## 3. Ranked Architectural Bets (ICE × Agent Leverage Matrix)

| Rank | Slice / Bet | Agent Leverage | Cross-Machine Impact | Token/RAM Efficiency | Complexity | Verdict |
|---:|---|---:|---:|---:|---:|---|
| **1** | **Slice 1: Roles, Capabilities, Persistent Seats, Auto Repo/Branch/Rex Capture & Output Budgeting** | 10 | 10 | 9 | Low-Med | **SHIP TONIGHT** |
| **2** | **Slice 2: Advisory File / Path Reservation Leases inside `peer_tasks` + `<2ms` Local Collision Guard** | 10 | 8 | 10 | Med | **SHIP TONIGHT** |
| **3** | **Slice 3: Pinned CAS Blackboard, `handoff/v1` Envelopes, Chatter Circuit-Breaker & Stall Watchdog** | 9 | 10 | 10 | Med | **SHIP TONIGHT** |
| **4** | **Slice 4: ExploitGym Security (Inline Secret Blocker, Homoglyph Scanner, Brief-Edit Auto-Block, Ed25519 Provenance, XML Fences, Sentinel Interop)** | 9 | 10 | 9 | Med | **SHIP TONIGHT** |
| **5** | **Slice 5: Universal Local Waking (Native Codex Hooks + `codex queue`, Rex v1.0.1 Safe Doorbell, Claude `asyncRewake` Waiter)** | 10 | 7 | 10 | Med | **SHIP TONIGHT** |
| **6** | **Slice 6: Optional `vercel/board` Wire-Compatible Loopback HTTP Adapter (`peer-bus serve --board-compat`)** | 8 | 9 | 9 | Med | **SHIP TONIGHT** |
| — | Full Rust rewrite of all 25k LOC | 5 | 5 | 8 | Very High | **CUT** (defer until protocol settles; `agy-sidecar` fix already cut RAM 86%) |
| — | Built-in Slack/GitHub/Linear OAuth apps | 4 | 6 | 3 | Very High | **CUT** (violates 0-dep & local-first gate; Slice 6 `/connect/:source/events` enables external bridges cleanly) |
| — | Adding a 9th–12th MCP tool | 3 | 3 | 1 | Low | **CUT** (violates strict `<= 8` MCP tool budget) |
| — | Multi-tenant cloud RBAC / OIDC server | 3 | 5 | 4 | Very High | **CUT** (out of scope for single-user trusted bus) |

---

## 4. Detailed Vertical-Slice Implementation Plan

- **Slice 1 (`src/context.ts`, `src/store/*`, `src/format.ts`, `src/mcp.ts`, `bin/bus.ts`):**
  - Fast zero-subprocess `.git/HEAD` reader (`detectGitContext(cwd)`) + `$REX_BLOCK` capture → stored in `sessions.meta` (`role`, `capabilities`, `seat`, `repo`, `branch`, `rex_block`, `pubkey`).
  - `peer_label` gains optional `role`, `capabilities`, `seat` (with seat continuity inheriting subscriptions on takeover).
  - `send()` supports `role:<role>` (routes to live peers with matching `role` or `capabilities`) and `seat:<seat>` (routes to current live seat holder — survives `/clear` and harness swaps!).
  - `formatRoster()` concisely renders role/seat/branch/reservations; `budgetOutput()` enforces a default 16 KB output cap + SHA-256 digest pointer on `peer_receive` and `peer_tasks list`.
- **Slice 2 (`src/reservations.ts`, `src/store/*`, `src/mcp.ts`, `src/claude.ts`, `bin/bus.ts`):**
  - `peer_tasks` gains `paths?: string[]`, `repo?: string`, `exclusive?: boolean` on `create`/`claim`, plus atomic `"reserve"` action checking glob/prefix overlap inside transactions (`BEGIN IMMEDIATE` SQLite, tasks lock MD, `pg_advisory_xact_lock` Postgres).
  - Local `~/.peer-bus/reservations.json` mirror synced on reserve/claim/release/complete + `<2ms` zero-DB check in `PreToolUse` (`claude.ts`, `codex.ts`).
- **Slice 3 (`src/handoff.ts`, `src/store/*`, `src/mcp.ts`, `bin/bus.ts`):**
  - Pinned blackboard entries via `peer_label({ message_id, pin: true|false, pin_key? })` (or `peer_send({ pin: true })`), readable via `peer_receive({ pinned_only: true, channel })` & `peer-bus pins`, immune to routine `pruneAll()` while pinned!
  - `src/handoff.ts`: zero-dep `handoff/v1` validator + compact dual-renderer matching `sig-dsl-kit/schemas/handoff.v1.schema.json`, usable via `peer_send({ data: { schema: "handoff/v1", ... } })` and `peer-bus handoff`.
  - Anti-chatter loop circuit-breaker: detects >4 rapid back-and-forth pair exchanges on a thread (or >12 msgs on a thread without human involvement), attaches `[loop-guard]` + `meta.loop_guard`, and suppresses auto-wake nudging `peer_react`.
  - Swarm stall watchdog (`peer_tasks({ action: "stalled" })` / `peer-bus tasks stalled` / `peer-bus watchdog`): flags dead-owner claims, overdue `waiting_human` holds, idle unclaimed ready tasks, and blocked bottlenecks (Grok Bot Morning Brief / Antigravity Swarm Monitor pattern).
- **Slice 4 (`src/security.ts`, `src/store/*`, `src/format.ts`, `src/agy.ts`, `src/claude.ts`, `src/index.ts`):**
  - Zero-dep TS port of Sentinel's `HomoglyphInjectionScanner` + inline secret blocker (fail-closed in MCP across `text`, `data`, `tasks.title`/`body`/`result`; CLI `--allow-sensitive` opt-out).
  - `BRIEF-EDIT-AUTOBLOCK-1`: `brief_sha256` + `rev` on every task + `peer_tasks({ action: "update" })` / `peer-bus tasks edit` auto-parking non-owner / claimed / scanner-flagged / external-bridge brief edits into `meta.pending_brief_edit`, bumping `epoch`, and forcing `waiting_human` (`human_only` required).
  - `TRUST-ZONE-1`: ephemeral `node:crypto` Ed25519 session signing + provenance stamping (`human_supervisor`, `local_verified_peer`, `remote_peer`, `external_bridge`, `untrusted`), `NO-COMMAND-PUSH-1` (reject `steer` from `external_bridge`/`untrusted`), anti-collusion check (`PEER_BUS_APPROVAL_POLICY=no_collusion`).
  - `<peer-bus-message>` untrusted-data XML fences on hook prompt injections.
  - Sentinel SQLite integer epoch-ms timestamp tolerance on read in `sqlite.ts`.
- **Slice 5 (`src/codex.ts`, `src/rex.ts`, `src/claude.ts`, `src/setup.ts`, `bin/bus.ts`):**
  - Native **Codex CLI hooks** (`peer-bus hook codex`, `setup --only codex` installing `~/.codex/hooks.json` under top-level `"hooks"`, exact `deny_unknown_fields`-compliant JSON responses for `SessionStart`, `UserPromptSubmit`, `PreToolUse` respecting `review_only`, `PostToolUse`, `Stop` without `hookSpecificOutput`, `Interrupt` setting `interrupted_hold`, `SessionEnd`) + `codex queue` wake driver.
  - **Rex v1.0.1 Safe Doorbell** (`src/rex.ts`): verifies `rex block call modes` (`screen === "primary"`), `program_status` (not `working`), and `process` (`foreground.name` is an allowlisted agent binary) before sending a sanitized pointer-only string via `rex send` + `rex send-key enter`.
  - **Claude `asyncRewake` waiter** (`peer-bus wait-wake --session <id> --harness claude --timeout <s>`): exits `2` + formatted `<peer-bus-message>` on `stderr` when urgent mail lands, `0` quietly on timeout or Ctrl-C `interrupted_hold`.
- **Slice 6 (`src/board-compat.ts`, `bin/bus.ts`):**
  - Opt-in `peer-bus serve --board-compat [--port 4100] [--host 127.0.0.1] [--token <secret>]` implementing the local `vercel/board` HTTP/SSE/NDJSON/long-poll surface + HMAC-SHA256 signed `/connect/:source/events` ingress locked to `external_bridge` trust + Brief-Edit Auto-Block.
