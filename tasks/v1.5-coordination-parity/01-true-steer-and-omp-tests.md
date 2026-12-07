# Slice 1: True `steer`/`followUp` Delivery, Atomic Spools, `omp` Test Suite, `typecheck` & Real Postgres CI

**Priority:** P0
**Repo / area:** `src/index.ts`, `src/agy.ts`, `src/store/postgres.ts`, `src/types/omp.d.ts`, `bin/bus.ts`, `package.json`, `tsconfig.json`, `.github/workflows/ci.yml`, `test/omp.test.ts`, `test/agy.test.ts`, `test/postgres-live.test.ts`
**Context:** Today `src/index.ts` delivers both `ask` and `steer` identically with `{ triggerTurn: true }` instead of `deliverAs: "steer"` / `"followUp"`, `src/agy.ts` uses a racy single-file `pending-<id>.json` read-modify-write + `rmSync`, `PostgresBusStore.claimTask` locks the entire `bus.tasks` table under `FOR UPDATE SKIP LOCKED`, and `peer-bus` lacks `omp` tests, `tsc --noEmit`, and real Postgres CI tests. See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-001, FR-1..FR-3, FR-13).

## Goal
Fix `steer` vs `ask` (`followUp`) vs `note` (`nextTurn`) delivery in `omp`, move `agy` queuing to lock-free per-message spool directories (with safe `PreInvocation` mid-turn steer injection), fix `PostgresBusStore.claimTask` row locking, and establish the `v1.5.0` verification foundation (`test/omp.test.ts`, `tsc --noEmit`, real `postgres:16-alpine` CI).

## Acceptance Criteria
- [ ] **`omp` delivery modes & lifecycle (`src/index.ts`):**
  - Accepts optional 2nd param `peerBus(pi, options?: { socketPath?, coalesceMs?, beatMs?, quiet?, disabled?, autoSpawnDaemon? })` so tests never touch `~/.peer-bus/daemon.sock`.
  - `busy === true` + batch has `steer` → `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`.
  - `busy === true` + batch has `ask` (no `steer`) → `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`.
  - `busy === false` + batch has `ask` or `steer` → `pi.sendMessage(..., { triggerTurn: true })`.
  - `note` / `reply` only → `pi.sendMessage(..., { deliverAs: "nextTurn" })` (0 wakeups when idle, 0 interrupts when busy).
  - `/peers steer <to> <text>` sends `kind: "steer"` and notifies user.
  - `session_shutdown` calls `retire(activeSocket)` and resolves/clears all active `waitingFor` timers before `activeSocket.end()`.
  - Guard `if (beatTimer !== null) clearInterval(beatTimer);` (strict-null clean).
- [ ] **CLI (`bin/bus.ts`):**
  - `peer-bus steer <to> <text>` sends `kind: "steer"`, shares scheduling (`--in`/`--at` enabled for both `send` and `steer`), supports `--channel`, `--label`, `--attach`, `--as`, `-` stdin, and rejects conflicting `--kind` flags cleanly.
- [ ] **`agy` lock-free spool directories & safe `PreInvocation` mid-turn steer (`src/agy.ts`):**
  - Replace single-file `pending-<id>.json` read-modify-write + `rmSync` with per-message spool directories (`~/.peer-bus/agy/{steer,pending}/<safeConvId>/<zeroPaddedMsgId>.json`, atomic `tmp -> rename`, drainer removes only exact filenames read, best-effort `rmdirSync` when empty; backward-compatible drain of legacy `pending-<id>.json` if present).
  - Mid-turn `steer` messages are delivered via `PreInvocation` `injectSteps` (which fires before every LLM step inside Antigravity's tool loop and never bypasses `PreToolUse` permissions or self-denies `peer_send`).
  - Clear any spooled steer when `agentapi`/`agy --resume` succeeds so idle wakeups never double-deliver.
- [ ] **Fix `PostgresBusStore.claimTask` concurrency bug (`src/store/postgres.ts`):**
  - Read completed prerequisite IDs without `FOR UPDATE`, and apply `FOR UPDATE SKIP LOCKED` ONLY to claimable candidate rows (`WHERE status = 'open' OR (status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at <= $1))`), preventing locked rows from hiding completed dependencies under parallel claimers.
  - Allow optional `maxConnections` override in `PostgresBusStore` config for real concurrency testing.
- [ ] **New `test/omp.test.ts` (`>= 10` tests):** Exercises `peerBus(mockPi, { socketPath, coalesceMs: 25, autoSpawnDaemon: false })` against a real temp Unix-socket daemon over temp SQLite:
  - `deliverAs: "steer"` when busy on `steer`; `deliverAs: "followUp"` when busy on `ask`; `{ triggerTurn: true }` when idle; `{ deliverAs: "nextTurn" }` on `note`; coalescing burst (`note` + `steer` → `steer` wins); `peer_ask` blocking + push resolution; `/peers steer|ask|send|mute|listen`; clean `session_shutdown` (zero leaked timers).
- [ ] **Typecheck & Real Postgres CI:**
  - Add `typescript` and `@types/node` to `devDependencies` (0 runtime `dependencies`), add `tsconfig.json` + `src/types/omp.d.ts`, add `"typecheck": "tsc --noEmit"` to `package.json` — passes with 0 errors.
  - Add `test/postgres-live.test.ts` gated on `Boolean(process.env.PEER_BUS_TEST_PG_URL && "Bun" in globalThis)` exercising the full `PostgresBusStore` contract against an ephemeral real Postgres database.
  - Update `.github/workflows/ci.yml` with a `postgres:16-alpine` service container running `bun run typecheck`, `bun run build`, Node tests, Bun tests, and `PEER_BUS_TEST_PG_URL=... bun --bun run test test/postgres-live.test.ts` (scoped to the Bun step so Node never crashes on `Bun.SQL`).
- [ ] `bun run typecheck`, `bun run build`, `HOME=/tmp bun run test` (Node), and `HOME=/tmp bun --bun run test` (Bun) all pass 100%.

## Non-Goals
- No `PreToolUse` hook in `agy` (Antigravity `PreToolUse` lacks `injectSteps` and `decision: "allow"` bypasses tool permissions).
- No 4th `tell` kind; no approval gates yet (Slice 2).

## Definition of Done
- Implemented on `feat/v1.5`; every criterion verified on Node, Bun, `tsc --noEmit`, and real Postgres.
