# Slice 4: Zero-Dependency Local Web Inspector (`peer-bus ui`)

**Priority:** P1
**Repo / area:** `peer-bus` — new `src/ui.ts`, `bin/bus.ts`, `test/ui.test.ts`
**Context:** With live sessions, channels/threads, claimable tasks, and scheduled queues, terminal `peer-bus tail` is hard to scan during multi-agent runs. Parent PRD: [`../prd-board-primitives.md`](../prd-board-primitives.md) (FR-18..FR-21, US-004). Depends on Slices 1, 2, and 3.

## Goal
Ship a zero-dependency, read-only, loopback-bound `node:http` + SSE live web dashboard (`peer-bus ui`) bundled directly into `dist/bus.js` with DNS-rebinding defense, strict `script-src 'self'` CSP, zero-client SSE pause, and filter-safe live updates across desktop and mobile.

## Key Contracts

### 1. CLI & Server Lifecycle (`bin/bus.ts`, `src/ui.ts`)
- `peer-bus ui [--port 4173] [--host 127.0.0.1] [--allow-remote] [--open] [--backend ...] [--path ...]`
- Register `allow-remote` and `open` in `BOOLEAN_FLAGS` in `bin/bus.ts`.
- Export `startUiServer(store, options)` returning `{ server, url, port, close() }` so tests can bind port `0` cleanly.
- Graceful shutdown on `SIGINT`/`SIGTERM` (closes active SSE streams and HTTP server cleanly).

### 2. Hardened Local Security & Neon Hygiene
- **Loopback bind guard:** Default host strictly `127.0.0.1`. If `host` is not in `{"127.0.0.1", "localhost", "::1"}`, refuse to start (exit 1) unless `--allow-remote` is passed (which prints an explicit stderr warning).
- **DNS rebinding guard:** When `--allow-remote` is NOT set, validate incoming `req.headers.host` against `/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i`; reject anything else with `403 Forbidden`.
- **Read-only (`GET` / `HEAD` only):** All other methods return `405 Method Not Allowed` with `Allow: GET, HEAD`.
- **Strict Security Headers on every response:**
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: no-referrer`
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'` (NO `'unsafe-inline'` scripts — serve `/app.js` and `/app.css` as separate static endpoints from `src/ui.ts`!).
- **XSS safety:** Client JS in `/app.js` builds DOM nodes strictly via `createElement` + `textContent` (never `innerHTML` with store-derived strings) and uses CSS classes via `classList` in `/app.css` (never inline `style="..."` attributes, keeping strict `style-src 'self'` CSP console-error-free).
- **Zero-client SSE pause:** Track connected SSE sockets in a `Set`. Start the 1.5s poll loop ONLY when `clients.size > 0` and clear it immediately when `clients.size === 0` so Neon Postgres runs zero queries when no browser tab is open.

### 3. HTTP Endpoints
- `GET /` — Embedded HTML shell linking `/app.css` and `/app.js` (zero external CDN URLs).
- `GET /app.css` — Embedded responsive stylesheet (`text/css; charset=utf-8`).
- `GET /app.js` — Embedded vanilla JS client (`application/javascript; charset=utf-8`).
- `GET /api/snapshot` — Query params: `channel`, `label` (`k=v`, repeatable), `search`, `task_status`, `limit` (`1..500`, default `100`). Calls `materializeDue()` and returns `{ ts, rev, backend, stats, sessions, channels, messages, tasks, scheduled }`.
- `GET /api/thread/:id` — Returns `{ root_id, messages }` (`400` non-numeric ID, `404` not found).
- `GET /api/events` — `text/event-stream` (`Cache-Control: no-cache`, `Connection: keep-alive`). On each 1.5s tick while `clients.size > 0`, calls `materializeDue()` + lightweight revision check and emits `event: changed` (`data: {"rev":"..."}`) ONLY when state changed (plus `: keepalive\n\n` every 15s). Client re-fetches `GET /api/snapshot?<active-filters>` on `event: changed`, preserving active channel/label/search filters cleanly.

### 4. UI Layout & UX
- Clean developer-tool dark default + light mode toggle (`localStorage`), system UI + monospace fonts (zero web-font network requests).
- Top bar: `peer-bus` title, backend badge, SSE status indicator, live counts (sessions, active tasks, pending schedules), theme toggle.
- **Desktop (`1280px`):** Sidebar with **Live Roster** + **Channels**; main pane with tabs (**Messages**, **Tasks**, **Scheduled**), filter bar, and expandable **Thread drawer/panel**.
- **Mobile (`375px`):** Stacked navigation tabs (**Roster**, **Messages**, **Tasks**, **Scheduled**), zero horizontal overflow.
- **Tasks view:** Four mutually exclusive buckets (`Ready`, `Claimed`, `Blocked`, `Completed / Failed / Cancelled`) with `#id`, title, channel, labels, `needs` badges, `epoch`, claimer name, and live 1s client-side ticking lease countdown.

## Acceptance Criteria
- [ ] `test/ui.test.ts` (port `0`) verifies:
  - `GET /`, `/app.css`, `/app.js` return 200 with required security headers (`script-src 'self'`, `nosniff`, `DENY`, `no-referrer`) and zero `http://`/`https://` external asset URLs.
  - Non-loopback `--host 0.0.0.0` rejected without `--allow-remote`; `Host: evil.example:4173` returns `403`; `POST /api/snapshot` returns `405`.
  - `GET /api/snapshot` filters cleanly by `channel`, `label`, `search`, `task_status`; `GET /api/thread/:id` handles `200`, `400`, `404`.
  - `GET /api/events` emits `event: changed` on message/task write AND when a due scheduled message materializes, and store-call spy confirms **0** store queries once the SSE client disconnects.
- [ ] **UI checks (route, observable result, viewports, no regressions):**
  - Seed SQLite store with 2 live sessions (`omp` working + `agy` idle), 2 channels (`dev`, `auth/api`), a 3-message thread with labels + literal `<script>window.__xss=1</script>`, 4 tasks (`ready`, `claimed` with active lease countdown, `blocked`, `completed`), and 1 pending schedule.
  - Verify `GET /` at desktop (`1280x800`) and mobile (`375x812`): Roster, filtered Messages (filters preserved across SSE refresh) + 3-msg Thread, 4 disjoint Task buckets with ticking lease countdown, Scheduled queue, `window.__xss === undefined`, 0 console errors, 0 horizontal overflow (`scrollWidth <= innerWidth`).
  - Run headless Chromium/Playwright check if installed (saving any verification screenshots strictly to `/tmp/`, outside git); if no headless browser is present in sandbox, run full HTTP/SSE/DOM verification harness and note it explicitly.
- [ ] Built `dist/bus.js ui` runs cleanly under Node 22.13+ with no external files.
- [ ] `bun run build`, `HOME=/tmp bun run test`, and `HOME=/tmp bun --bun run test` pass with zero runtime dependencies.

## Non-Goals
- No write endpoints (`POST`/`PUT`/`DELETE`) in `peer-bus ui`.
- No frontend build tools or runtime npm packages.
- No changes outside the slice's named areas.
- No secrets, credentials, personal data, or environment-specific hosts/URLs committed.

## Definition of Done
- Working on local branch (no `git push` without maintainer approval); all Slices 1–4 + 37 baseline tests pass under Node and Bun; `dist/` builds cleanly; zero runtime dependencies.
