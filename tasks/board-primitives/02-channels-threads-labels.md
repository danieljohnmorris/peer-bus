# Slice 2: Channels, Full Threads, Key-Value Labels & Subscriptions

**Priority:** P1
**Repo / area:** `peer-bus` — `schema.sql`, `src/store/{types,sqlite,md,postgres}.ts`, `src/format.ts`, `src/protocol.ts`, `src/daemon.ts`, `src/index.ts`, `src/agy.ts`, `src/setup.ts`, `src/mcp.ts`, `bin/bus.ts`, `test/store.test.ts`, `test/mcp.test.ts`, `test/agy.test.ts`
**Context:** All broadcasts currently land in one flat stream (`all`), and `reply_to` only links one hop back. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-8..FR-12, US-002). Depends on Slice 1's shared channel/label normalizers and `parseArgs` upgrade.

## Goal
Add optional `channel`, automatic root `thread_id`, `labels` (`Record<string, string>`), channel-preserving reply routing, DM-isolated `getThread`, and unified per-session channel subscriptions across SQLite, Markdown, Postgres, CLI, MCP, `omp`, and `agy` with **zero new MCP tools**.

## Key Contracts

### 1. Schema & Backward-Compatible Migrations
- `MessageRow` adds `channel: string | null`, `thread_id: number | null`, `labels: Record<string, string>`.
- `SessionRow` adds `channels: string[] | null` (backed by `sessions.meta.channels` in SQLite/Postgres and `StoredSession.channels` in Markdown).
- **SQLite (`src/store/sqlite.ts`):** `migrate()` MUST execute in strict order: (1) `CREATE TABLE IF NOT EXISTS`, (2) `PRAGMA table_info(messages)` + idempotent `ALTER TABLE messages ADD COLUMN ...`, (3) `CREATE INDEX IF NOT EXISTS messages_channel_idx` and `messages_thread_idx`. All session `SELECT` queries read `sessions.meta` to populate `SessionRow.channels`.
- **Postgres (`schema.sql`, `src/store/postgres.ts`):** `ALTER TABLE bus.messages ADD COLUMN IF NOT EXISTS channel text`, `thread_id bigint` (plain indexed `bigint`, **NO `ON DELETE SET NULL` FK** so pruning old roots never severs threads or diverges from SQLite/Markdown), `labels jsonb not null default '{}'::jsonb`. Session `SELECT`s read `meta` to populate `channels`.
- **Markdown (`src/store/md.ts`):** Store `channel`, `thread_id`, `labels` in `<!-- bus:{...} -->` and render concise tag (`#dev [kind=bug]`). Preserve `prev.channels` on every `heartbeat()` rebuild of `StoredSession`! Default missing fields in legacy v1.3.0 Markdown entries to `channel: null, thread_id: null, labels: {}`.
- **v1.3.0 Upgrade Fixture Tests:** Create authentic v1.3.0-schema SQLite DB and Markdown dir fixtures (lacking new columns/files), run `migrate()`, and verify old rows read cleanly and new rows write cleanly.

### 2. Threading, Reply Routing & DM Isolation
- **Addressing:** `to = "#<ch>"` or `to = "channel:<ch>"` resolves to broadcast `to_id = null, channel = normalizeChannel(<ch>)`. Throw `BusError("validation_error", ...)` if `to` names `#<ch>` while `opts.channel` specifies a different channel, or if `opts.replyTo` points to a nonexistent message ID (ensuring uniform errors across SQLite, Markdown, and Postgres).
- **Thread propagation:** When `opts.replyTo` is set, set `thread_id = parent.thread_id ?? parent.id` and inherit `parent.channel` if `opts.channel` is omitted.
- **Channel-preserving reply routing (critical fix in `src/mcp.ts`, `src/index.ts`, `bin/bus.ts`):**
  - When `original.to_id === null` (broadcast or `#channel`) and the caller addresses `#<ch>` / `all` (or uses `peer-bus reply <id>`), preserve broadcast delivery (`to = original.channel ? "#" + original.channel : "all"`) instead of overwriting `to = original.from_id`.
  - Auto-route `to = original.from_id` ONLY when replying to a direct message (`original.to_id !== null`) or when the caller explicitly targets a direct peer.
- **DM Isolation on `getThread(messageId)`:** `BusStore.getThread(messageId)` resolves `rootId = msg.thread_id ?? msg.id` (even if the original root was pruned, using `thread_id` directly) and returns matching rows ordered by `id ASC`. In `src/mcp.ts` and `src/daemon.ts`, EVERY returned row MUST pass `canAccessMessage` (plus `resolveLocalAgySessionById` for `agy`), returning not-found if zero accessible rows remain.
- **`listChannels()`:** Returns `{ channel: string; count: number; last_ts: string; last_id: number }[]` ordered by `last_id DESC`.

### 3. Subscriptions & Cursor-Safe Filtering
- **Channel subscriptions:** `store.setSessionChannels(sessionId, channels: string[] | null)`.
  - Helper `channelMatchesSubscription(channel, subscriptions)`: returns `true` when `subscriptions === null` or any `sub` matches `channel === sub || channel.startsWith(sub + "/")`.
  - Direct DMs (`to_id === sessionId`) and unchannelled `all` broadcasts (`to_id === null && channel === null`) ALWAYS deliver.
  - Channel broadcasts (`to_id === null && channel !== null`) are filtered by `channelMatchesSubscription` in **both** `send()` broadcast `recipients` (so `daemon.ts` `handleSend()` instant-push respects subscriptions!) and `poll()`.
- **Cursor safety:** `peer_receive` MUST reject `unread_only: true` combined with any ad-hoc query filter (`channel`, `thread_id`, `labels`, `search`) with an actionable error so `cursors.last_id` never skips unread direct messages. Ad-hoc filters query `recent()` / `getThread()` without touching `cursors`.

### 4. Unified CLI, MCP, `omp` & `agy` Surfaces
- **CLI (`bin/bus.ts`):** `send <#ch|channel:ch|to|all|last> <text|-> [--channel <ch>] [--label k=v]...`, `inbox [--channel] [--thread] [--label]... [--search]`, `tail [--channel] [--label]... [--search]`, `channels [--json]`, `thread <id> [--json]`, `subscribe <ch1,ch2|all> --as <session>`.
- **MCP (`src/mcp.ts`) & `omp` (`src/index.ts`, `src/daemon.ts`, `src/protocol.ts`):**
  - **Zero new MCP tools** (remains 6 tools total).
  - `peer_send`: optional `channel`, `labels`.
  - `peer_receive`: optional `channel`, `thread_id`, `labels`, `search` (mutually exclusive with `unread_only: true`).
  - `peer_label` (UNIFIED across both MCP and `omp`): optional `channels?: string[] | null` alongside `label?: string` (require at least one; updating `channels` MUST NOT clear `currentLabel`, and updating `label` MUST NOT clear `channels`).
- **`agy` (`src/agy.ts`, `test/agy.test.ts`):** Include `[#channel]` in injected lines when present; update `test/agy.test.ts` `MessageRow` fixture or safely default missing fields in `formatPushMessage()`.
- **Incremental discovery updates:** Mention `#channel` / threads / labels in `SERVER_INSTRUCTIONS`, `AGY_RULE_CONTENT`, `SessionStart`, and `omp` `session_start`.

## Acceptance Criteria
- [ ] Multi-hop thread test (`#10 -> #11 -> #12`) verifies `thread_id === 10`, channel inheritance, and `getThread()` (including pruned-root survival).
- [ ] Channel reply routing tests in `mcp.test.ts`, `omp`, and CLI verify `#auth/api` replies stay in `#auth/api` while DM replies route to `original.from_id`.
- [ ] Negative DM-isolation tests in `mcp.test.ts` verify bystander cannot read private DM threads via `peer_receive({ thread_id })`.
- [ ] Subscription & cursor tests verify: `peer_label({ channels: ["auth"] })` preserves `label`; `md.ts` `heartbeat()` preserves `channels`; `send()` + `daemon.ts` instant push + `poll()` deliver DMs, unchannelled `all`, `#auth`, and `#auth/api` while blocking `#frontend`; `peer_receive({ unread_only: true, channel: "auth" })` is rejected.
- [ ] v1.3.0 upgrade fixture tests pass on both SQLite and Markdown.
- [ ] `test/mcp.test.ts` confirms exact MCP tool count remains **6**.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No scheduled messages (Slice 3), web UI (Slice 4), reactions (Slice 5), or attachments (Slice 6).
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on local branch (no `git push` without maintainer approval); all Slice 1 + Slice 2 + 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; zero runtime dependencies.
