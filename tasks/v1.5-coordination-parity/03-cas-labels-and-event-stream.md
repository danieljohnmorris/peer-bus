# Slice 3: Compare-and-Swap Label Updates (`--if-label`), Structured `data`, & Unified Event Stream (`tail --json`)

**Priority:** P1 (depends on Slice 2)
**Repo / area:** `schema.sql`, `src/store/types.ts`, `src/store/sqlite.ts`, `src/store/md.ts`, `src/store/postgres.ts`, `src/format.ts`, `src/daemon-engine.ts`, `src/protocol.ts`, `src/mcp.ts`, `src/index.ts`, `src/ui.ts`, `src/cli-args.ts`, `bin/bus.ts`, `test/events.test.ts`, `test/channels.test.ts`, `test/ui.test.ts`, `test/postgres-live.test.ts`
**Context:** Parallel workers triaging shared messages need atomic compare-and-swap (CAS) label updates so concurrent updates never clobber each other, optional bounded structured JSON `data`, and a single ordered, privacy-safe, prunable NDJSON event stream (`peer-bus tail --json`). See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-003, FR-7..FR-10).

## Goal
Ship atomic CAS message label updates (`updateMessageLabels`), bounded structured `data` on messages, and an additive ordered `events` log + `peer-bus tail --json` across SQLite, Markdown, and Postgres.

## Acceptance Criteria
- [ ] **Atomic CAS Message Label Updates (`updateMessageLabels`):**
  - Add `normalizeLabelConditions()` / `parseLabelConditions()` in `src/store/types.ts` allowing `""` or `null` in `ifMatch` to assert key absence (keeping `normalizeLabels()` strict for writes).
  - `BusStore.updateMessageLabels(messageId, me, { set?, unset?, ifMatch? })`:
    - Enforces DM privacy first: non-participants get `BusError("not_found")`.
    - Rejects overlapping keys present in both `set` and `unset` (`validation_error`).
    - Evaluates `ifMatch` and writes atomically inside a transaction (`BEGIN IMMEDIATE` SQLite, file lock Markdown, `SELECT ... FOR UPDATE` Postgres), throwing `BusError("conflict")` on mismatch.
    - Enforces `Object.keys(merged).length <= MAX_LABELS` (16) post-merge.
  - CLI adds `peer-bus label-msg <id> [k=v ...] [--unset k ...] [--if-label k=v ...] [--as <me>]` with `"unset"` and `"if-label"` registered in `CLI_MULTI_FLAGS` (`src/cli-args.ts`).
  - Existing `peer_label` tool in `src/mcp.ts` & `src/index.ts` optionally accepts `{ message_id, set?, unset?, if_match? }` for agent CAS triage while keeping **total MCP tool count strictly at `8`**.
  - `src/ui.ts` SSE revision hash includes `labels` on messages so CAS label changes push live updates.
- [ ] **Bounded Structured `data` on Messages:**
  - `SendOptions` & `ScheduleMessageOptions` accept `data?: Record<string, unknown> | null` (plain JSON object only, serialized UTF-8 `<= 16_384` bytes; rejects arrays/primitives/oversized payloads), stored in `meta.data`.
  - Propagated through `SendRequest`, `WireMessage`, `scheduleMessage`, `peer_send` (MCP & `omp`), CLI (`--data '{...}'`), and rendered cleanly in `formatMessage()`.
- [ ] **Unified Ordered `events` Log & `peer-bus tail --json`:**
  - Additive `events` store across all 3 backends (`bus.events` in `schema.sql` & SQLite; leaf-locked `events.jsonl` / single-file `${stem}.events.jsonl` with O(1) `events.seq` counter + jittered `withFileLock` backoff in `src/store/md.ts`; `mapPgError` regex updated to include `events`).
  - Columns / schema: `{ seq, ts, type, entity_id, channel, actor_id, actor_name, vis_from_id, vis_to_id, payload }`.
  - Emits on: `message.created`, `message.labels_updated`, `task.created|claimed|held|approved|rejected|completed|failed|released|cancelled`, and `session.status_changed` (**ONLY on actual status transitions** — Postgres `heartbeat()`/`setStatus()` uses a single CTE so 20s beats incur **0 extra Neon round-trips**).
  - **Privacy & size guarantees:** strips `data_base64` from event payloads (keeping attachment metadata summaries only); populates `vis_from_id`/`vis_to_id` on DM events; `listEvents({ sinceSeq?, types?, channel?, visibleToId?, limit? })` enforces DM visibility; `pruneAll(days)` prunes aged events across all 3 backends (`PruneReport.events`).
  - **Postgres commit-order guarantee:** acquires `SELECT pg_advisory_xact_lock(hashtext('bus.events'))` before `INSERT INTO bus.events` inside the write transaction so concurrent commits never create skipped `seq` gaps for `tail --json`.
  - **CLI `peer-bus tail --json`:** supports `--since <seq>` (omitted = start at current max `seq`; `--since 0` = replay all), `--channel <c>`, `--types <csv>` (matches both category prefixes like `message,task` and exact names like `task.held`), `--once` (drain & exit for scripts/tests), `--interval <sec>` (fractional `>= 0.1s`), `--as <me>` (DM scoping). Zero stdout banner text in `--json` mode; default human `peer-bus tail` unchanged.
- [ ] **Tests (`test/events.test.ts` + `test/postgres-live.test.ts`):** CAS match/conflict/absence/MAX_LABELS/overlap/DM isolation; `data` size cap + scheduled propagation; monotonic `seq`, `--since` resumption, heartbeat spam suppression, `data_base64` stripping, `pruneAll` cleanup, `v1.4.x` upgrade fixtures, and real Postgres tests.
- [ ] `bun run typecheck`, `bun run build`, Node tests, Bun tests, and real Postgres tests all pass 100%.

## Non-Goals
- No remote token-auth SSE endpoint on `peer-bus ui` (deferred to `v1.6.0`).

## Definition of Done
- Committed cleanly on `feat/v1.5`; verified across SQLite, Markdown (dir + single-file), and real Postgres on Node and Bun.
