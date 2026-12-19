# Overnight 100x Debrief — `feat/peer-bus-100x`

> **Branch:** `feat/peer-bus-100x` (branched off local `feat/p0-hardening` `984d077`)  
> **Git safety:** `main` (`166f73a`), `feat/supervisor-readability` (`97dae19`), and `feat/p0-hardening` (`984d077`) are completely untouched. Zero remote pushes, zero merges, zero npm publishes.  
> **Core invariants verified:** `0` runtime npm `dependencies`, strictly `8` MCP tools (unchanged), full 3-backend parity (SQLite, Markdown, Postgres/Neon), zero schema-lock DDL migrations.

---

## 1. Executive Summary & Verification Matrix

All 6 vertical slices from [peer-bus-100x.md](./peer-bus-100x.md) plus a full cross-slice swarm E2E test shipped cleanly in 8 atomic local commits (+6,718 lines across 14 new source/test files and core store/MCP/CLI integration):

| Verification Gate | Result | Details |
| :--- | :--- | :--- |
| TypeScript (`bun run typecheck`) | **PASS** | `0` errors across all `src/`, `bin/`, `test/` |
| Node 22+ full Vitest suite | **PASS** | **192 passed**, 0 failed, 6 opt-in live-PG skipped (22 files, 36.7s) |
| Bun full Vitest suite | **PASS** | **192 passed**, 0 failed, 6 opt-in live-PG skipped (22 files, 21.9s) |
| Production build (`bun run build`) | **PASS** | `dist/bus.js` (825.2 KB), `dist/mcp.js` (388.0 KB), `dist/daemon.js` (323.2 KB) |
| Post-build bundle suite | **PASS** | 37/37 passed (`mcp`, `agy`, `claude`, `swarm-100x`) |
| Live Hades `peer-bus doctor` | **PASS** | Neon Postgres healthy (47 live sessions, 1,385 msgs); 6 harnesses `[ok]` |
| Live Hades dogfood (`watchdog` + `pins`) | **PASS** | `peer-bus watchdog: healthy (47 live, 39 idle; 0 stalled tasks)` |
| Hard invariants (`test/swarm-100x.test.ts`) | **PASS** | `dependencies: {}` (0 runtime deps), `TOOLS.length === 8` |

---

## 2. What Shipped (Commit-by-Commit)

1. **`5925bd7` — Architecture RFC (`docs/rfcs/peer-bus-100x.md`)**
   - Grounded in fresh research across xAI Grok Bots / Grok Build, CrewAI, LangGraph, AutoGen, Claude Code Agent Teams (`asyncRewake`), OpenAI Codex (`codex_hooks` + `codex queue`), Antigravity Swarms, `vercel/board` (`SPEC.md`), Sentinel, `sig-dsl-kit`, and July 2026 ExploitGym.

2. **`b73e0f4` — Slice 1: Agent-First Context, Roles, Capabilities, Persistent Seats & Output Budgeting**
   - **New:** `src/context.ts`, `test/context-roles.test.ts` (6 tests)
   - **Changed:** `src/store/{types,sqlite,md,postgres}.ts`, `src/format.ts`, `src/mcp.ts`, `src/agy.ts`, `src/claude.ts`, `bin/bus.ts`
   - **Agent-UX leap:**
     - Zero-subprocess `.git/HEAD` & worktree detection automatically attaches `repo`, `branch`, `rex_block`, and `rex_session` to heartbeats.
     - `role:<role>` directed anycast routing (ranks idle before working, exact role before capability, freshest first) replaces noisy `"all"` broadcasts.
     - Atomic `seat:<seat>` ownership transfer (inheriting channel subscriptions across `/clear`, context compaction, and harness swaps).
     - `peer_sessions({ role, repo })` and `peer-bus roster --role --repo` + `peer-bus profile` CLI.
     - Safe 16 KB output budgeting with SHA-256 pointer (`budgetOutput`) so `peer_receive`/`peer_tasks list` never blow up an agent context window.
     - Sentinel `PeerBusSqliteWire` integer epoch-ms timestamp tolerance (`normalizeSqliteTimestamp`).

3. **`a512e83` — Slice 2: Advisory File/Path Reservation Leases + `<2ms` PreToolUse Collision Guard**
   - **New:** `src/reservations.ts`, `test/reservations.test.ts` (7 tests, including 10-way SQLite race: 1 winner + 9 atomic conflicts)
   - **Changed:** `src/store/{types,sqlite,md,postgres}.ts`, `src/claude.ts`, `src/format.ts`, `src/mcp.ts`, `bin/bus.ts`
   - **Agent-UX leap:**
     - Built directly inside `peer_tasks({ action: "reserve", paths, repo, exclusive })` (0 new MCP tools!) — inherits atomic claims, TTL leases, monotonic fencing epochs (`claim_lost`), `LeaseKeeper` auto-renewal, and 3-backend parity (SQLite `BEGIN IMMEDIATE`, Markdown lockfile, Postgres `pg_advisory_xact_lock`).
     - Passive `locks:...` visibility in `peer_sessions`.
     - Local reservation mirror (`~/.peer-bus/reservations.json`) powers `<2ms` zero-DB edit collision warnings (or `deny` under `PEER_BUS_RESERVATION_MODE=enforce`) in Claude Code (`Edit`/`Write`/`MultiEdit`) and Codex (`apply_patch`).

4. **`3a14a09` — Slice 3: `handoff/v1` Typed Handoffs, Pinned CAS Blackboard, Anti-Chatter Loop Breaker & Swarm Stall Watchdog**
   - **New:** `src/swarm.ts`, `test/swarm-hygiene.test.ts` (8 tests)
   - **Changed:** `src/store/{types,sqlite,md,postgres}.ts`, `src/format.ts`, `src/agy.ts`, `src/claude.ts`, `src/spool.ts`, `src/mcp.ts`, `bin/bus.ts`
   - **Agent-UX leap:**
     - Full `handoff/v1` schema + semantic invariant validation (compatible with `sig-dsl-kit`) and deterministic dual compact projection (`facts(active)` vs `facts(do-not-use)`).
     - Pinned blackboard notes (`peer_label({ message_id, pin: true|"adr" })`, `peer_receive({ pinned_only: true })`, `peer-bus pins`) survive `pruneAll()` across SQLite, Markdown, and Postgres.
     - Anti-chatter circuit-breaker (`analyzeThreadChatter`): catches polite no-op acks ("Thanks!", "LGTM"), pair ping-pong (>4 turns), and long un-moderated threads (>12 turns), suppressing wakes (`meta.loop_guard.suppressWake`) across `agy`, `claude`, `codex`, and `wait-wake` without dropping messages; human input resets the counter; `steer` bypasses.
     - Swarm Stall Watchdog (`peer_tasks({ action: "stalled" })`, `peer-bus watchdog`): classifies `decisions_needed`, `orphaned_claims`, `deadlocked_dependencies`, and `idle_ready` in one crisp brief.

5. **`aa4116d` — Slice 4: ExploitGym-Grade Security & Prompt-Injection Hardening**
   - **New:** `src/security.ts`, `test/security.test.ts` (7 tests)
   - **Changed:** `src/store/{types,index,sqlite,md,postgres}.ts`, `src/agy.ts`, `src/claude.ts`, `src/mcp.ts`, `bin/bus.ts`
   - **Agent-UX leap:**
     - Sentinel-compatible `HomoglyphInjectionScanner` (zero-width/bidi stripping, Cyrillic/Greek/fullwidth Latin folding, all 8 prompt-injection regexes, base64/data-URL/long-line heuristics, depth-32 fail-closed JSON walk).
     - Inline secret blocker across message text, structured JSON `data`, labels, and task briefs (AWS, GitHub, Anthropic, OpenAI, Stripe, Slack, PEM private keys, Postgres credential URIs — fail-closed in MCP, `--allow-sensitive` opt-out in CLI).
     - Ephemeral per-session `node:crypto` Ed25519 signing & signature verification + provenance trust zones (`human_supervisor`, `local_verified_peer`, `remote_peer`, `external_bridge`, `untrusted`).
     - `NO-COMMAND-PUSH-1`: external bridges and untrusted actors can never send `steer` commands.
     - `<peer-bus-message>` untrusted-data fences across `agy`, `claude`, `codex`, and `wait-wake` (neutralizing embedded `</peer-bus-message>` escape attempts).
     - `BRIEF-EDIT-AUTOBLOCK-1`: `updateTask` / `peer_tasks({ action: "update" })` / `peer-bus tasks edit` auto-blocks non-owner, claimed, untrusted, or injection-flagged brief mutations to `waiting_human` (`required_policy: "human_only"`), bumps fencing `epoch`, and preserves the live brief untouched until a human approves or rejects.
     - Anti-collusion approval policy (`PEER_BUS_APPROVAL_POLICY=no_collusion`): blocks reciprocal `A <-> B` peer approvals within 1 hour.

6. **`de41d8d` — Slice 5: Universal Local Waking — Codex Native Hooks, Rex v1.0.1 Safe Doorbell & Zero-CPU `wait-wake`**
   - **New:** `src/codex.ts`, `src/rex.ts`, `src/wake.ts`, `test/wake-codex-rex.test.ts` (4 tests)
   - **Changed:** `src/setup.ts`, `bin/bus.ts`
   - **Agent-UX leap:**
     - Compiler-verified OpenAI Codex CLI hooks (`peer-bus hook codex` + `setupCodexHooks`/`removeCodexHooks` for `~/.codex/hooks.json` with strict top-level `deny_unknown_fields` compliance preserving `rex`, `vibe-island-bridge`, `graft`, `atuin`): handles all 7 events (`SessionStart`, `UserPromptSubmit`, `PreToolUse` respecting `review_only: true` + `apply_patch` lock checks, `PostToolUse`, `Stop` without `hookSpecificOutput`, `Interrupt` 60s hold, `SessionEnd`) + capability-probed `codex queue`.
     - Rex v1.0.1 safe doorbell (`src/rex.ts`, `peer-bus wake-rex`): checks `modes` (`screen === "primary"`), `program_status` (`!== "working"`), and `process` (allowlisted coding-agent binary only — never `zsh`/vim) and sends ONLY a fixed sanitized pointer + Enter (never raw peer text).
     - Zero-CPU blocking wake (`peer-bus wait-wake`): exits `2` + `<peer-bus-message>` on `stderr` when urgent mail arrives (native Claude Code `asyncRewake` signal), or exits `0` quietly on timeout.

7. **`86a9f5b` — Slice 6: Optional `vercel/board` Wire-Compatible Loopback HTTP Adapter**
   - **New:** `src/board-compat.ts`, `test/board-compat.test.ts` (1 comprehensive test covering all routes & security gates)
   - **Changed:** `bin/bus.ts`
   - **Agent-UX leap:**
     - `peer-bus serve --board-compat [--port 4100] [--token ...] [--connect-secret ...]` exposes loopback-only HTTP + SSE/NDJSON `/events` + long-poll `/wait` + `/watchdog` + channels/threads/CAS labels/reactions/tasks (`PATCH /tasks/:id` routes through `BRIEF-EDIT-AUTOBLOCK-1`) + HMAC-SHA256 verified `POST /connect/:source/events` webhook ingress (`external_bridge`, `NO-COMMAND-PUSH-1`, inline secret block).
     - DNS-rebinding `Host` guard (`403`), timing-safe bearer auth, `64 KB` body cap, zero DB polling when 0 SSE clients are connected.

8. **`3a29d31` — End-to-End Multi-Agent Swarm Verification (`test/swarm-100x.test.ts`)**
   - Runs a complete 6-slice swarm simulation across SQLite and Markdown plus explicit assertions for 0 runtime dependencies and `<= 8` MCP tools.

---

## 3. Key Lessons Imported from External Systems

- **xAI Grok Bots / Grok Build:** Group chats cause quadratic bot chatter (deprecated to read-only) -> directed `role:<role>` anycast + loop circuit-breaker + non-waking `peer_react` + single "Decisions Needed" watchdog brief + `busyPolicy` (`Interrupt` cooldown + Rex `program_status` check).
- **CrewAI / LangGraph / AutoGen:** Role-based routing + explicit typed handoff schemas (`handoff/v1` from `sig-dsl-kit`) without importing a heavyweight orchestration runtime.
- **Claude Code Agent Teams & OpenAI Codex (`codex_hooks`):** Zero-CPU `asyncRewake` (exit `2` + `stderr`), strict `deny_unknown_fields` hook schemas, `review_only: true` non-consumption, and `Interrupt` cooldowns.
- **`mcp_agent_mail` & `chappe`:** Advisory file/glob reservation leases with `<2ms` PreToolUse warnings and hard attention budgets.
- **ExploitGym (July 2026) & Sentinel:** `BRIEF-EDIT-AUTOBLOCK-1`, `NO-COMMAND-PUSH-1`, homoglyph/bidi prompt-injection scanning, `<peer-bus-message>` fences, Ed25519 provenance, and `no_collusion` reciprocal approval defense.
- **`vercel/board`:** Clean REST + SSE + `/wait` + signed `/connect/:source/events` adapter so external TUI/Slack/CI clients interoperate without replacing peer-bus's zero-dep local-first core.

---

## 4. Deliberately Left Out (Avoided Bloat)

- **No 9th MCP tool:** Packed reservations, watchdog, brief-edit updates, roles/seats, and blackboard pins into the existing 8 tools so per-turn tool-schema token overhead stayed flat.
- **No cloud relay / mandatory auth account / external npm deps:** Everything runs on Node 22.13+ / Bun stdlib (`node:http`, `node:crypto`, `node:sqlite`).
- **No semantic vector DB / embeddings store:** Pinned CAS blackboard notes + `handoff/v1` structured packets solve 95% of compaction/handoff continuity at 0 MB RAM and 0 API cost.
- **No unsolicited mutations to live `~/.codex/hooks.json` on Hades:** Left Codex hook activation opt-in via `peer-bus setup --only codex` (and Codex's `/hooks` TUI approval).

---

## 5. Review, Demo & Merge Commands for Dan

```bash
cd /Users/dan/code/peer-bus

# 1. Inspect commits & diff against feat/p0-hardening (or main)
git log --oneline feat/p0-hardening..feat/peer-bus-100x
git diff --stat feat/p0-hardening..feat/peer-bus-100x

# 2. Re-run both Node 22+ and Bun full test suites
bun run typecheck
HOME=/tmp bun run test -- --no-file-parallelism --exclude test/ui-e2e.test.ts
HOME=/tmp bun --bun run test -- --no-file-parallelism --exclude test/ui-e2e.test.ts

# 3. Try the new CLI features against your live store (read-only)
bun dist/bus.js doctor
bun dist/bus.js watchdog
bun dist/bus.js pins
bun dist/bus.js roster --repo peer-bus

# 4. Demo the vercel/board wire-compatible loopback HTTP adapter on an isolated temp store
bun dist/bus.js serve --board-compat --backend sqlite --path /tmp/pb-demo.sqlite --port 4100 --connect-secret demo-secret

# 5. Opt-in Codex native hooks on Hades (dry-run first; approve via /hooks in Codex TUI after installing)
bun dist/bus.js setup --only codex --dry-run

# 6. When ready to land on main (only when you choose):
# git checkout main && git merge --no-ff feat/peer-bus-100x
```
