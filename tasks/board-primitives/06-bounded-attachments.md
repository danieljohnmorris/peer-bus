# Slice 6: Bounded Message Attachments & Final v2.0 Docs

**Priority:** P2
**Repo / area:** `peer-bus` — new `src/attachments.ts`, `src/store/{types,sqlite,md,postgres}.ts`, `src/format.ts`, `src/protocol.ts`, `src/daemon.ts`, `src/index.ts`, `src/setup.ts`, `src/mcp.ts`, `src/ui.ts`, `bin/bus.ts`, `README.md`, `server.json`, `test/attachments.test.ts`, `test/mcp.test.ts`, `test/ui.test.ts`
**Context:** Sharing screenshots, diffs, or logs between `omp` and `agy` currently forces pasting large raw blocks into message text, while naive file attachment risks leaking `.env`/SSH keys or bloating Markdown logs. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-24..FR-27, US-006). Depends on Slices 2 and 4.

## Goal
Add bounded, symlink-safe message attachments (`--attach`, `peer-bus attach`, MCP `peer_send`/`peer_receive` text preview, `omp` `SendRequest.attachments`, Markdown sidecar blob storage, and safe `GET /api/attachment/:msgId/:idx` UI endpoint) with **zero new MCP tools**, plus complete v2.0 documentation.

## Key Contracts

### 1. Attachment Schema & Guardrails (`src/attachments.ts`)
- `AttachmentMeta` (stored in `messages.meta.attachments`):
  `{ name: string; mime: string; size: number; sha256: string; inline: true; data_base64?: string; blob_ref?: string }` (note: never store/serve arbitrary filesystem paths in `/api/attachment`).
- Hard limits:
  - Max **4 attachments** per message.
  - Default inline cap: `262144` bytes (256 KB), configurable via `PEER_BUS_MAX_ATTACH_BYTES`, hard ceiling `1048576` bytes (1 MB).
  - TOCTOU-safe size enforcement: check `stat.size <= maxBytes` BEFORE reading AND re-check `buf.length <= maxBytes` AFTER reading.
  - Regular files only (`lstat`/`stat` — reject directories, FIFOs, sockets, devices).
  - Sanitize `name` strictly to basename stripped of path separators (`/`, `\`), `..`, quotes, newlines, and control chars (max 120 chars).
  - Zero-dep extension-based MIME mapping (`.png`, `.jpg`/`.jpeg`, `.webp`, `.gif`, `.svg`, `.txt`, `.md`, `.json`, `.log`, `.diff`/`.patch`, `.ts`, `.js`, `.pdf`, fallback `application/octet-stream`).
- **Symlink-safe Sensitive-File Denylist:**
  - Denylisted basenames/path patterns (case-insensitive): `.env`, `.env.*`, `.envrc`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `id_rsa`, `id_rsa.*`, `id_ed25519`, `id_ed25519.*`, `postgres.env`, `credentials.json`, `/.aws/credentials`, `.npmrc`, `.netrc`, `secrets.*`.
  - Evaluate denylist against **BOTH** the supplied path AND `realpathSync(suppliedPath)`.
  - **MCP policy:** Reject symlinks outright (`lstatSync(p).isSymbolicLink()`) AND never allow overriding the sensitive-file denylist.
  - **CLI policy:** `--allow-sensitive` (registered in `BOOLEAN_FLAGS`) overrides the denylist only (never size/regular-file limits).
  - Reject with `BusError("sensitive_attachment_blocked", ...)`.

### 2. Storage Parity & Markdown Sidecar Blobs
- **SQLite & Postgres:** Store `AttachmentMeta` (with `data_base64`) in `messages.meta.attachments` (verified on Postgres via mock `DbClient`).
- **Markdown (`src/store/md.ts`):** Store metadata (`name`, `mime`, `size`, `sha256`, `inline: true`, `blob_ref: sha256`, omitting `data_base64`) in `messages.md` header and write raw bytes to `<md-dir>/attachments/<sha256>` (or `<stem>.attachments/<sha256>`) with `0600` file perms / `0700` dir perms so `messages.md` stays human-readable in git/Obsidian. Expose `store.getAttachmentData(messageId, index)` across all 3 backends; `pruneAll(days)` sweeps unreferenced blob files whose `sha256` is no longer referenced by any remaining message.

### 3. Rendering, CLI, MCP, `omp` & Safe UI Endpoint
- **`formatMessage` (`src/format.ts`):** Render concise metadata lines `[attachments: #0 diff.patch (4.2 KB, text/x-diff)]` — NEVER dump raw `data_base64` into agent transcripts or terminal output.
- **CLI (`bin/bus.ts`):**
  - `peer-bus send <to> <text|-> --attach <file> [--attach <file2>] [--allow-sensitive]`
  - `peer-bus attach <message-id> <index> --out <dest>` (extracts bytes, verifies SHA-256 matches `meta.sha256`, writes file).
- **MCP (`src/mcp.ts`):** **Zero new MCP tools** (stays strictly at **8** tools total).
  - `peer_send`: optional `attachments?: { path?: string; text?: string; name?: string; mime?: string }[]` (exactly one of `path` or `text` per item; enforces 256 KB cap on inline `text` too; rejects symlinks & denylisted paths).
  - `peer_receive`: optional `attachment_index?: number` (requires `id`, gated by `canAccessMessage`): returns bounded UTF-8 text preview (up to `16 KB` for `text/*` or `application/json`) or metadata + `peer-bus attach` hint for binaries.
- **`omp` (`src/protocol.ts`, `src/daemon.ts`, `src/index.ts`):** Add optional `attachments` on `SendRequest` and `peer_send` (plus `attachmentIndex` on `InboxRequest` / `peer_receive`).
- **Web Inspector (`src/ui.ts`):**
  - `GET /api/attachment/:msgId/:index`: serves ONLY bytes from `store.getAttachmentData(msgId, index)` (inline `data_base64` or content-addressed `/^[0-9a-f]{64}$/` Markdown blob — NEVER reads arbitrary local filesystem `path`).
  - Serves `image/png`, `image/jpeg`, `image/webp`, `image/gif` inline for thumbnail preview; forces `Content-Disposition: attachment; filename="<sanitized>"` + `X-Content-Type-Options: nosniff` for EVERY other MIME type (explicitly including `image/svg+xml` and `text/html`).

### 4. Final v2.0 Docs Refresh
- Update `README.md`, `server.json`, and `src/setup.ts` (`AGY_RULE_CONTENT`) cleanly covering all 6 slices (Tasks, Channels/Threads/Labels, Scheduled Messages, Local Web Inspector, Non-Waking Reactions, Bounded Attachments).
- Do NOT bump `package.json` version, tag, push, or publish without Repo Maintainer approval.

## Acceptance Criteria
- [ ] `test/attachments.test.ts` verifies 4-file cap, 256 KB default / 1 MB ceiling, pre-stat & post-read size guards, non-regular file rejection, basename sanitization, and SHA-256 round-trip across SQLite, Postgres mock, and Markdown (proving `messages.md` has no raw base64 and `<md-dir>/attachments/<sha256>` has mode `0600`, plus blob GC in `pruneAll`).
- [ ] Security tests verify denylist rejects `.env`, `.env.local`, `.envrc`, `postgres.env`, `*.pem`, `*.key`, `*.p8`, `id_rsa`, `.aws/credentials`, `credentials.json`, `.npmrc`, `.netrc`, AND symlinks pointing to denylisted files; MCP rejects all symlinks & cannot override denylist; CLI `--allow-sensitive` overrides denylist only.
- [ ] CLI `send --attach` + `attach --out` round-trip test verifies extracted file SHA-256; `formatMessage` test asserts zero base64 leakage.
- [ ] `test/mcp.test.ts` verifies `peer_send(attachments=...)`, `peer_receive({ id, attachment_index })` with `canAccessMessage` DM isolation, and exact final MCP tool count of **8**.
- [ ] `test/ui.test.ts` verifies `GET /api/attachment/:msgId/:idx`: `image/png` inline, `image/svg+xml` & `text/html` forced `Content-Disposition: attachment` + `nosniff`, and invalid blob_ref rejected.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No task-level attachments in v2.0 (scoped to messages only).
- No cloud object storage (S3/Vercel Blob) or multi-megabyte binaries.
- No version bump, `git tag`, `git push`, or `npm publish`.
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on local branch (no `git push` without maintainer approval); full Slices 1–6 suite + all 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; `README.md` / `server.json` / `src/setup.ts` updated; zero runtime dependencies.
