# Slice 6: Concurrency/Chaos Stress Suite, Live Multi-Harness E2E Runner & Release Sync

**Priority:** P1 (depends on Slices 1–5; final release gate before tagging `v1.5.0`)
**Repo / area:** `test/concurrency.test.ts`, `scripts/e2e-harnesses.ts`, `package.json`, `server.json`, `src/mcp.ts`, `src/setup.ts`, `src/agy.ts`, `src/index.ts`, `bin/bus.ts`, `README.md`
**Context:** Before merging `feat/v1.5` and tagging `v1.5.0`, we require hard, reproducible proof across all 3 storage backends (including real Postgres concurrency) and a strictly isolated live multi-harness E2E run across **Claude Code, Codex, `agy`, `omp`, OpenCode** (+ Hermes check), plus full version/banner sync. See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-006, Section 7 Release Gates).

## Goal
Build the concurrency/chaos test suite and the strictly isolated live multi-harness E2E runner, sync version/docs/banners for `1.5.0`, and verify all 6 release gates (`G1`–`G6`) before tagging `v1.5.0`.

## Acceptance Criteria
- [ ] **Concurrency & Chaos Stress Suite (`test/concurrency.test.ts`):**
  - Runs across SQLite, Markdown, and real Postgres (`PEER_BUS_TEST_PG_URL` using independent client connections / higher pool limit against a dedicated test database — never touching production `bus.*` tables):
    - 10 concurrent `claimTask` calls on 1 ready task → strictly 1 winner, 9 `null`, 0 unhandled lock/serialization errors.
    - 10 concurrent `claimTask` calls with dependent tasks whose prerequisites are `completed` → zero false `blocked` regressions under `FOR UPDATE SKIP LOCKED`.
    - 10 concurrent `updateMessageLabels` CAS calls with identical `ifMatch` → strictly 1 winner, 9 `conflict` errors.
    - Concurrent `holdTask` vs `completeTask`/`renewTask` and 2-way `approveTask` races → strictly epoch-fenced (`invalid_state` / `claim_lost`).
    - 50-op concurrent spool-directory (`{steer,pending}/<id>/`) write/drain stress → 0 dropped messages, 0 torn JSON.
    - Concurrent `events` writes on real Postgres → strict commit-order visibility with 0 skipped `seq` gaps in `listEvents({ sinceSeq })`.
- [ ] **Strictly Isolated Live Multi-Harness E2E Runner (`scripts/e2e-harnesses.ts`):**
  - Defaults to an isolated temporary SQLite store (`/tmp/peer-bus-e2e-<ts>/bus.sqlite`); aborts immediately if any resolved store points to Postgres/Neon unless `--allow-postgres` is explicitly passed against a non-prod test DB.
  - Preserves user OAuth credentials while isolating each harness's MCP/hook config explicitly:
    - **Claude Code** (`claude`): `--mcp-config <tmp-mcp.json> --settings <tmp-settings.json>` (verifies hook registration, `<15ms` `PreToolUse` steer fast-path, `Stop` catch-up, live MCP tool call).
    - **Codex** (`codex`): `-c` config override pointing `mcp_servers.peer-bus` at temp store (verifies 8 MCP tools + live `peer_send` reply).
    - **Antigravity (`agy`)**: isolated temp workspace + `--settings` / `.agents/hooks.json` (verifies idle autonomous wakeup, `PreInvocation` steer injection, workspace `cwd` preservation, `watch.log` confirmation, and clean conversation deletion via `ConversationService/DeleteConversation` or `agy conversations` CLI fallback).
    - **`omp`**: isolated `PEER_BUS_BACKEND=sqlite PEER_BUS_PATH=<tmp> PEER_BUS_SOCKET=<tmp.sock>` (verifies daemon connection, live `peer_send`, `steer` vs `followUp` delivery).
    - **OpenCode** (`opencode`): isolated `OPENCODE_CONFIG=<tmp-opencode.json>` (verifies MCP tool discovery + `peer_send` round-trip).
    - **Hermes** (`hermes`): validates `~/.hermes/config.yaml` handling + live check if runtime/container is up (explicit PASS/SKIP with clear reason).
  - Exercises end-to-end cross-harness flows: `ask` → `reply`, `hold` (`waiting_human`) → `approve` → `complete`, CAS `--if-label` success + conflict, `tail --json` valid NDJSON stream, and strict `finally` teardown asserting 0 orphan PIDs/conversations/files.
- [ ] **Version, Instruction & Documentation Sync Checklist:**
  - Bump `1.4.1` → `1.5.0` across `package.json`, `server.json` (both occurrences), `src/mcp.ts`, `src/setup.ts`.
  - Sync agent guidance & help text (`USAGE` in `bin/bus.ts`, `SERVER_INSTRUCTIONS` in `src/mcp.ts`, `AGY_RULE_CONTENT` in `src/setup.ts`, `SessionStart` banners in `src/agy.ts`/`src/claude.ts`/`src/index.ts`, and `README.md`) to document `steer`, task `hold`/`approve`/`reject`, `label-msg --if-label`, `tail --json`, Claude Code hooks, and Hermes setup.
- [ ] **All 6 Release Gates Green Before Tagging `v1.5.0`:**
  - G1: `bun run typecheck && bun run build` (0 runtime `dependencies`)
  - G2: `HOME=/tmp bun run test` (Node) — 100% pass
  - G3: `HOME=/tmp bun --bun run test` (Bun) — 100% pass
  - G4: Real Postgres suite (`test/postgres-live.test.ts` + `test/concurrency.test.ts`) — 100% pass
  - G5: Local Playwright UI check on `peer-bus ui` (`1280×800` & `375×812`, `waiting_human` approval banner, outside Vitest CI) — 0 console errors, 0 overflow
  - G6: `bun scripts/e2e-harnesses.ts` local live run — passing report recorded

## Non-Goals
- Live LLM harness calls never run in GitHub Actions CI (CI runs deterministic G1–G4 only).
- Never touches production Neon DB during E2E runs.

## Definition of Done
- All 6 release gates green with verified logs, `feat/v1.5` merged cleanly to `main`, annotated tag `v1.5.0` pushed to `origin`.
