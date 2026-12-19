# `peer-bus node` & `peer-bus offload` — Implementation Debrief

**Branch:** `feat/peer-bus-nodes` (branched from `main` @ `12b3a62`)
**RFC:** `docs/rfcs/peer-bus-nodes.md`
**Status:** Ready for review, merge, and `v1.7.0` release (local-only; not pushed or published)

---

## 1. Commit Summary (`main..HEAD`)

| Commit | Summary |
| :--- | :--- |
| `05ec695` | `docs(rfc): add peer-bus node & offload architecture RFC` |
| `955b49e` | **Slice 1:** `offload/v1` + `node/v1` + `offload-result/v1` contracts, HMAC-SHA256 & Ed25519 signing/verification, `NO-REMOTE-EXEC-1` policy & patch/untracked validators, `redactSecrets()` & child env scrubbing, `LeaseKeeper` `onClaimLost`, 3-backend `metaPatch` support (`sqlite`/`md`/`postgres`), and `git bundle` + `tracked.patch` + `untracked.json` worktree sync with per-repo bare-mirror mutex + `core.hooksPath=/dev/null` hardening |
| `c2e5e27` | **Slice 2:** `peer-bus node` pull-only worker daemon, auto-capability/distro/GPU detection, headroom-weighted claim jitter, `PGID` & `systemd-run --user --scope` runner, two-stage graceful SIGINT drain, crash orphan worktree sweep, `init-secret` / `install-systemd` / `install-launchd`, `peer-bus offload` CLI with Ctrl-C remote cancellation & atomic race-free `--fallback-local`, and compact node telemetry in `peer-bus roster` |
| `8291373` | **Slice 3:** Remote headless `agent` offloading (`claude`, `codex`, `agy`, `omp`) in isolated worktree feature branches with protected branch guard (`main`/`master`), recursion depth guard (`PEER_BUS_OFFLOAD_DEPTH >= 1`), opt-in `--allow-git-push`, secret-redacted `result.patch` attachments, and validated `handoff/v1` completion wakes |
| `b1131cd` | **Slice 4:** Supervisor Console (`peer-bus ui`) live **Nodes** capacity bar with SSE telemetry updates and `--supervisor`-gated Drain/Resume/Cancel controls (`405` + hidden in read-only mode), `peer-bus watchdog` `unserviced_offloads` & `saturated_nodes` diagnostics, hardened opt-in `--sync tailscale-rsync` validation, and `README.md` documentation |
| `738b72b` | `fix(node): handle task_already_claimed and invalid_state during concurrent claim races` (caught during full parallel suite) |
| `7eb00cd` | `test(ui-e2e): close read-only context before stopping server and align afterAll timeout` |

---

## 2. Verification Gates & Test Counts

| Gate | Command / Check | Result |
| :--- | :--- | :--- |
| **1. Typecheck** | `bun run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| **2. Production build** | `bun run build` (`dist/bus.js` 984.6 KB, `dist/mcp.js` 404.6 KB, `dist/daemon.js` 326.0 KB) | **PASS** |
| **3. Node CLI smoke** | `node dist/bus.js --help`, `node --help`, `offload --help`, `doctor --path /tmp/pb-node-smoke.sqlite` | **PASS** |
| **4. Node 22+ Vitest** | `bun run test` (Node v22.23.0) | **PASS — 26/26 active files, 221 passed** (1 live-Postgres integration file / 6 live-PG tests skipped by design) |
| **5. Bun Vitest** | `bun --bun run test -- --no-file-parallelism` | **PASS — 26/26 active files, 221 passed** (1 live-Postgres integration file / 6 live-PG tests skipped by design) |
| **Playwright E2E** | `test/ui-e2e.test.ts` (Chromium headless against built `dist/bus.js ui`) | **PASS — 8/8 tests** on both Node and Bun (including live Nodes strip SSE telemetry, Drain/Resume, Cancel, and read-only 405) |
| **New node/offload tests** | `test/node-security.test.ts` (6), `test/node-sync.test.ts` (2), `test/node-offload.test.ts` (4), `test/node-agent.test.ts` (5), plus Slice 4 additions in `test/swarm-hygiene.test.ts` (+1), `test/ui.test.ts` (+1), `test/ui-e2e.test.ts` (+1) | **20 new tests passing** |

### Hard Product Identity Invariants Verified
- **Zero runtime npm dependencies:** `package.json` `"dependencies"` count = `0`.
- **Zero SQL DDL migrations:** `git diff main..HEAD -- schema.sql` is empty.
- **Strict MCP tool budget (`<= 8`):** `src/mcp.ts` exports exactly `8` tools (`peer_sessions`, `peer_send`, `peer_ask`, `peer_receive`, `peer_label`, `peer_tasks`, `peer_schedule`, `peer_react`).
- **GitHub push-protection hygiene:** `0` raw secret-shaped literals across `git log -p main..HEAD`.
- **Pull-only, zero inbound ports, deny-by-default:** Worker nodes bind zero listening ports and require explicit `--allow-cmd` / `--allow-agents` + crypto auth (or explicit `--allow-local-unsigned` for same-host dev).

---

## 3. Isolated Live Multi-Node Dogfood Results (`/tmp`)

Executed against an isolated `/tmp` SQLite DB, bare `origin.git`, and dirty `dev-repo` (unpushed local commit + dirty tracked edit + untracked script + sensitive `.env` exclusion) with 2 real `node dist/bus.js node` processes (`dogfood-alpha`, `dogfood-beta`):

- **Load-protection gate verified live:** On an initial run with default `--max-load 0.85` while Hades had transient OS load `4.46`, both live nodes accurately reported `[slots:0/2 load:4.46 ram:6/128G]` and refused to claim overload jobs; `SIGTERM` on `offload` cancelled the remote task and exited `130`.
- **Live roster telemetry:** Both `node@dogfood-alpha` and `node@dogfood-beta` appeared under `dist/bus.js roster --role node`.
- **Compute offload (`dist/bus.js offload --cap dogfood,alpha --no-fallback -- node untracked.test.js`):** Executed on `dogfood-alpha`, confirmed unpushed commit (`unpushed-commit-ok`), dirty tracked edit (`dirty-edit-ok`), untracked script present, `.env` absent (`hasEnv: false`), `PEER_BUS_OFFLOAD_DEPTH=1`, and `PEER_BUS_NODE_SECRET` scrubbed (`leakedSecret: false`).
- **Agent offload (`dist/bus.js offload --agent codex --cap dogfood,beta --branch feat/dogfood-agent --json`):** Mock `codex` ran on `dogfood-beta`, committed `agent-result.txt`, pushed `refs/heads/feat/dogfood-agent` (`7d01f0b3ce`) to bare `origin.git`, and attached `result.patch` (message `#3`).
- **Watchdog:** Reported `online_nodes: 2, eligible_nodes: 2, draining_nodes: 0, saturated: false, unserviced_offloads: []`.
- **Teardown:** Both node processes drained cleanly on `SIGINT` with exit code `0`, `0` leftover worktrees in either node's `node-work/`, `0` orphan processes, and all `/tmp` artifacts removed.

---

## 4. Merge & Release Commands (For Dan)

When ready to review, merge, and ship `v1.7.0`:

```sh
cd /Users/dan/code/peer-bus

# 1. Review branch diff & commits
git log --oneline main..feat/peer-bus-nodes
git diff --stat main..feat/peer-bus-nodes

# 2. Merge to main (fast-forward or --no-ff)
git checkout main
git merge --no-ff feat/peer-bus-nodes -m "Merge feat/peer-bus-nodes into main"

# 3. Optional: run live Postgres integration test before tagging
# PEER_BUS_TEST_PG_URL="postgres://..." bun --bun run test test/postgres-live.test.ts -- --no-file-parallelism

# 4. Bump version to 1.7.0, rebuild, commit, tag & push
npm version 1.7.0 --no-git-tag-version
bun run typecheck && bun run build && bun run test
git add package.json
git commit -m "chore(release): v1.7.0 — peer-bus node & offload zero-port compute and agent offloading"
git tag v1.7.0
git push origin main --tags

# 5. Publish to npm & create GitHub release (if desired)
npm publish
gh release create v1.7.0 --generate-notes
```
