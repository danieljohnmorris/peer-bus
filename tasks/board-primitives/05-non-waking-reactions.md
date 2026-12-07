# Slice 5: Non-Waking Reactions (`peer_react`)

**Priority:** P2
**Repo / area:** `peer-bus` — `schema.sql`, `src/store/{types,sqlite,md,postgres}.ts`, `src/format.ts`, `src/protocol.ts`, `src/daemon.ts`, `src/index.ts`, `src/agy.ts`, `src/setup.ts`, `src/mcp.ts`, `src/ui.ts`, `bin/bus.ts`, `test/reactions.test.ts`, `test/mcp.test.ts`, `test/agy.test.ts`, `test/ui.test.ts`
**Context:** Agents currently waste turns sending `"Got it, thanks!"` replies that wake idle peers and burn tokens. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-22..FR-23, US-005). Depends on Slices 2 and 4.

## Goal
Add idempotent, strictly **non-waking** message reactions (`ack`, `eyes`, `done`, `blocked`, emoji) across all 3 backends, CLI, MCP (`peer_react`, tool #8), `omp`, and Web Inspector without ever waking idle `omp` or `agy` sessions.

## Key Contracts

### 1. Data Model & Store Methods (`src/store/types.ts`)
- `ReactionRow`: `{ message_id: number; session_id: string; session_name: string; reaction: string; ts: string }`.
- Validation: trimmed non-empty string, `1..24` chars, rejecting newlines and ASCII control chars (`[\x00-\x1f\x7f]`).
- `BusStore` methods:
  - `addReaction(messageId: number, me: { id: string; name: string }, reaction: string): Promise<ReactionRow>` — idempotent upsert on `(message_id, session_id, reaction)`; throws `validation_error` if `message_id` does not exist.
  - `removeReaction(messageId: number, sessionId: string, reaction: string): Promise<boolean>`
  - `listReactions(messageIds: number[]): Promise<Record<number, ReactionRow[]>>`
- Storage:
  - **SQLite (`src/store/sqlite.ts`):** `PRAGMA foreign_keys = ON` + `CREATE TABLE IF NOT EXISTS reactions (... PRIMARY KEY (message_id, session_id, reaction), FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE)`.
  - **Postgres (`schema.sql`, `src/store/postgres.ts`):** `CREATE TABLE IF NOT EXISTS bus.reactions (... primary key (message_id, session_id, reaction))` referencing `bus.messages(id) on delete cascade`.
  - **Markdown (`src/store/md.ts`):** Co-located `reactions.md` (or `<stem>.reactions.md`, `0600` perms, `withFileLock`). `pruneAll(days)` removes reactions whose `message_id` no longer exists.

### 2. Strict Non-Waking & DM-Isolation Invariants
- **Non-waking:** `addReaction` / `removeReaction` MUST NOT insert into `messages`, MUST NOT emit `PeerPush` over `daemon.ts`'s Unix socket, and MUST NOT trigger `agentapi` or `agy --resume` in `agy-watch` / `agy-sidecar`.
- **DM isolation:** In `src/mcp.ts` and `src/daemon.ts`, `peer_react` MUST verify `canAccessMessage` (plus `resolveLocalAgySessionById` for `agy`) on the target `message_id` before adding/removing a reaction, returning not-found on inaccessible private DMs.

### 3. Rendering, CLI, MCP, `omp` & UI Surfaces
- **`formatMessage` (`src/format.ts`):** Extend signature backward-compatibly: `formatMessage(row: MessageRow, meId?: string, options?: { reactions?: ReactionRow[] }): string` rendering `[reactions: ack(2), eyes(1)]` when non-empty.
- **CLI (`bin/bus.ts`):** `peer-bus react <message-id> <reaction> [--remove] [--as <session>] [--json]` (register `remove` in `BOOLEAN_FLAGS`); hydrate reactions in `inbox` and `thread`.
- **MCP (`src/mcp.ts`):** Add `peer_react({ message_id, reaction, remove? })` (bringing MCP tool count to **8 — final cap**); hydrate reactions in `peer_receive`.
- **`omp` (`src/protocol.ts`, `src/daemon.ts`, `src/index.ts`):** Add `ReactRequest` (`{ t: "react"; n: number; messageId: number; reaction: string; remove?: boolean }`), daemon handler, and `peer_react` native tool.
- **Web Inspector (`src/ui.ts`):** Include `reactions` in `GET /api/snapshot` and `GET /api/thread/:id` and render reaction pills safely via `textContent`.
- **Incremental discovery updates:** Add `peer_react` to `SERVER_INSTRUCTIONS`, `AGY_RULE_CONTENT`, `SessionStart`, and `omp` `session_start`.

## Acceptance Criteria
- [ ] `test/reactions.test.ts` passes on SQLite, Markdown, and Postgres mock `DbClient`: idempotent add, remove, invalid-reaction rejection, nonexistent-message rejection, SQLite `ON DELETE CASCADE` on message prune, and Markdown orphan cleanup.
- [ ] Non-waking proof: `test/agy.test.ts` and daemon test verify reacting emits **0** `PeerPush` frames and **0** `agentapi` wakeups.
- [ ] Negative DM-isolation test in `test/mcp.test.ts` proves bystander cannot probe or react to Alice↔Bob private DM; confirms exact MCP tool count is **8**.
- [ ] `formatMessage`, `peer_receive`, CLI `inbox`/`thread`, and `test/ui.test.ts` verify reaction rendering.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No file attachments (Slice 6).
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on local branch (no `git push` without maintainer approval); all Slices 1–5 + 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; zero runtime dependencies.
