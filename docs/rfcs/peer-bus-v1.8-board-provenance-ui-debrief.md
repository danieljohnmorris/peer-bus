# `peer-bus v1.8.0` Debrief — Author-Locked Labels, Zero-DDL Task Provenance & Quiet Supervisor Console Reader

- **Branch:** `feat/board-provenance-ui` (branched cleanly from `main` @ `aa7a71f`)
- **PRD:** `docs/rfcs/peer-bus-v1.8-board-provenance-ui-prd.md`
- **Date:** 2026-12-19
- **Status:** All 4 slices implemented, all verification gates passing (Node 22+, Bun, Playwright Chromium, isolated `/tmp` live dogfood, static invariants). Ready for review, merge, and release by Dan.

---

## Commits on `feat/board-provenance-ui`

1. `68e8dcf` — `docs(prd): add peer-bus v1.8 author labels, task provenance & quiet UI PRD`
2. `066824f` — `feat(labels): slice 1 — author-locked board.author.*/author.* labels, reserved board.* & POST label parity`
   - Widened `LABEL_KEY_RE` to 64 chars (`^[a-z0-9][a-z0-9_.-]{0,63}$`), rejected prototype-pollution keys (`__proto__`, `constructor`, `prototype`), bare prefixes, control characters, and non-author `board.*` keys (`reserved_label`).
   - Enforced atomic author-only ownership for `board.author.*` and `author.*` across `SqliteBusStore`, `MarkdownBusStore`, and `PostgresBusStore` (`permission_denied` / `403`, zero partial mutation, zero events on denial), with explicit CLI `--force` gated strictly to `human_supervisor`.
   - Added `POST` + `PATCH /messages/:id/labels` accepting both `if` and `if_match` in `src/board-compat.ts` plus `author_labels` & `post_message_labels` capabilities.
3. `9bc71a9` — `feat(tasks): slice 2 — zero-DDL task provenance, assign/--pool, needs updates & stdin polish`
   - Added zero-DDL `tasks.meta.provenance` (`created_by`, `for`, `assigned_by`, `released_by`, `needs_by`) across all 3 stores; legacy pre-v1.8 rows read `null` cleanly without fabricating the creator.
   - Recorded `assigned_by` on open-pool creation and updated `assigned_by` + `released_by` on `releaseTask`, `rejectTask({ reopen: true })`, and `assignTask(..., { for: null })`.
   - Added `assignTask` (`peer-bus tasks assign <id> <target|--pool>`, MCP `peer_tasks({ action: "assign" })`, `POST /tasks/:id/assign`), `updateTask` `needs`/`for` support with cycle/self/cancelled dependency rejection and unchanged-write preservation, claim target enforcement, uniform `-` stdin reading for `--reason`/`--note`/`--body`, `task_provenance` capability, and provenance chips in `peer-bus ui` & CLI formatters.
4. `b0f8a94` — `feat(ui): slice 3 — quiet structured-payload block reader for meta.data, handoff/v1 & offload-result/v1`
   - Added zero-dep, `textContent`-only, CSP-clean `.data-block` reader in `renderMessageRow()` (collapsed hairline disclosure beside prose, open when data-only, toggle state preserved across SSE refreshes).
   - Added semantic `Summary | JSON` views for `handoff/v1` (active vs retired/superseded facts, files, checks, next actions, blockers) and `offload-result/v1`, lazy JSON tree with 50-item array pagination and depth-12 / circular guards, middle-truncation (`↗`/`↙`), lossless Copy scoped via `:not(:has(.jv-row:hover))`, IEEE-754 64-bit safe-integer guard for JSON-in-string, and opt-in `textContent`-only Markdown-in-string (defaulting strictly to `text` and neutralizing `javascript:`/`data:`/HTML XSS).
   - Enabled data-only `store.send(..., "", { data })` across all 3 stores while keeping empty non-data messages rejected.
5. `2871915` — `feat(ui): slice 4 — invariant-guarded ThreadProjector, handoff/approval folding & Raw toggle`
   - Implemented pure `validateThreadViewModel` + `safeProjectThread` enforcing the exact-permutation invariant (zero dropped/duplicated/invented message IDs), `try/catch` flat-log fallback, unread/active section lock-open, per-thread `Raw` / `Projected` toggle, and section disclosure persistence across SSE updates.
   - Added built-in `handoff-offload` and `approval-review` projectors (canonical `HandoffV1Packet` + simplified `handoff/v1` + `offload-result/v1` + `loop_guard` / artifact carrier / pure ack folding) and updated `README.md`.
6. *(Follow-up test polish + this debrief commit)* — Preferred built `dist/bus.js` + 30s timeout in `test/task-provenance.test.ts` multi-subprocess CLI test for parallel-load stability.

---

## Verification Gate Results

| Gate | Command / Check | Result |
|---|---|---|
| 1. Typecheck | `bun run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| 2. Build | `bun run build` (`dist/bus.js` 1081.0 KB, `dist/mcp.js` 434.4 KB, `dist/daemon.js` 353.7 KB) | **PASS** |
| 3. Node CLI smoke | `node dist/bus.js --help`, `tasks --help`, `doctor --backend sqlite --path /tmp/pb-v18-smoke.sqlite` | **PASS** (cleaned `/tmp/pb-v18-smoke.sqlite`) |
| 4. Node 22+ Vitest full suite | `bun run test` | **PASS** — **28 passed \| 1 skipped (29 files)**, **242 passed \| 6 skipped (248 tests)**; `test/ui-e2e.test.ts` **10/10 passed** (38.5s) |
| 5. Bun Vitest full suite | `bun --bun run test -- --no-file-parallelism` | **PASS** — **28 passed \| 1 skipped (29 files)**, **242 passed \| 6 skipped (248 tests)**; `test/ui-e2e.test.ts` **10/10 passed** (50.2s) |
| 6. Static Invariant Audit | Zero runtime `dependencies`; `schema.sql` diff empty; zero `CREATE/ALTER TABLE` edits in `src/store/`; `TOOLS.length === 8` in `src/mcp.ts`; exported `APP_HTML`/`APP_CSS`/`APP_JS` have zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`style=`/`.style.`; zero raw secret-shaped literals in `git log -p main..HEAD` | **PASS** (all invariants verified) |
| 7. Isolated live `/tmp` dogfood | Temp `dist/bus.js serve --board-compat` + `dist/bus.js ui` on `/tmp/pb-v18-dogfood.sqlite`: verified `/api/v1/info` capabilities, `POST /messages/:id/labels` (`200` author, `403` atomic non-author, `400 reserved_label`), `POST /tasks` + `POST /tasks/:id/assign` (`{ pool: true }`) + `PATCH` `needs` provenance, and UI `/api/snapshot` + `/api/thread/:id` serving `meta.data` & `meta.provenance` | **PASS** (both servers stopped, `/tmp/pb-v18-*` removed) |

*(The 1 skipped file / 6 skipped tests across Gates 4 & 5 are the opt-in live-Postgres tests `test/postgres-live.test.ts` [5] and live-Postgres concurrency test [1], intentionally skipped so production Neon is untouched.)*

---

## Next Steps for Dan (Review, Merge & Release `v1.8.0`)

```sh
cd /Users/dan/code/peer-bus
git log --oneline main..feat/board-provenance-ui
git diff --stat main..feat/board-provenance-ui

# When ready to merge & release v1.8.0:
git checkout main
git merge --no-ff feat/board-provenance-ui
# Bump package.json version to 1.8.0, run bun run build && bun run test
git tag v1.8.0
git push origin main v1.8.0
npm publish
```
