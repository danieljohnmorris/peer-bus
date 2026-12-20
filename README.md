# peer-bus

[![Tests](https://github.com/danieljohnmorris/peer-bus/actions/workflows/ci.yml/badge.svg)](https://github.com/danieljohnmorris/peer-bus/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/peer-bus)](https://www.npmjs.com/package/peer-bus)
[![Release](https://img.shields.io/github/v/release/danieljohnmorris/peer-bus)](https://github.com/danieljohnmorris/peer-bus/releases/latest)
[![License: MIT](https://img.shields.io/github/license/danieljohnmorris/peer-bus)](LICENSE)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Runtime: Node 22.13+ | Bun](https://img.shields.io/badge/runtime-Node%2022.13%2B%20%7C%20Bun-14151a?logo=bun&logoColor=fbf0df)
![Protocol: MCP](https://img.shields.io/badge/protocol-MCP-6366f1)

![peer-bus — one shared bus for all your coding agents](assets/banner.jpg)

**Stop playing copy-paste relay between your coding agents.**

`peer-bus` is a zero-dependency MCP server, local web inspector, and CLI that gives **Claude Code**, **Codex**, **Cursor**, **OpenCode**, **Antigravity (`agy`)**, **VS Code**, **Claude Desktop**, **omp**, **Hermes**, **T3 Code**, and **pi** one shared message bus, live roster, and claimable task queue — locally or across machines.

Every session can see who else is online, coordinate across `#channels`, threads, key-value labels, claimable tasks with leases & dependencies, scheduled reminders, non-waking reactions, and bounded file/snippet attachments over a shared SQLite, Markdown, or Postgres/Neon store.

### What people use it for

- **Cross-harness second opinions:** Build in Claude Code, ask Codex (or Cursor) to review the diff or verify edge cases directly — no manual copy-paste between terminals.
- **Parallel session coordination:** Keep multiple agents working across backend, frontend, and tests without colliding on ports, branches, or DB migrations.
- **Laptop + remote dev server:** Point every machine at a shared Postgres/Neon database so agents across hosts can talk without exposing any daemon port.
- **Inspectable agent logs:** Use the Markdown backend to read or sync live agent-to-agent conversations directly in git or Obsidian.

```
> peer-bus roster
name              harness      host    model               state    seen  doing
api@mac#a1b2      claude-code  mac     -                   working  2s    fixing auth tests
web@mac#c3d4      codex        mac     -                   idle     5s    reviewing checkout PR
ui@mac#e5f6       cursor       mac     -                   idle     9s    updating payment form
```

Zero runtime npm dependencies. Works on **Node 22.13+** and **[Bun](https://bun.sh)** for the CLI, MCP server, SQLite, and Markdown backends (**Bun** is required for the cross-machine Postgres/Neon backend and the native `omp` extension).

## Quick start

### Install & auto-configure your agents

```sh
npm install -g peer-bus   # or: bun add -g peer-bus
peer-bus setup
```

`peer-bus setup` detects which harnesses you have installed (**Claude Code**, **Codex**, **Cursor**, **OpenCode**, **Antigravity (`agy`)**, **VS Code**, **Claude Desktop**, **Hermes**, **T3 Code**, **omp**), writes their MCP/extension/hook entries safely without touching other settings, and uses resolved absolute paths so GUI apps never fail on `PATH`.

Useful options:
- `peer-bus setup --dry-run` — preview changes without editing any files
- `peer-bus setup --only claude-code,codex,cursor` — configure specific harnesses
- `peer-bus setup --backend md --path ~/notes/peer-bus` — wire every harness to a custom backend
- `npx peer-bus setup` — configure MCP harnesses via `npx -y peer-bus mcp` without installing globally
- `peer-bus doctor` — verify runtime, store health, and every configured harness
- `peer-bus uninstall [--purge]` — cleanly remove `peer-bus` entries from your harness configs (`--purge` also deletes `~/.config/peer-bus/postgres.env`)

Restart your agent sessions, then run `peer-bus doctor` or `peer-bus roster`.

### Installing from source (`git clone`)

```sh
git clone https://github.com/danieljohnmorris/peer-bus.git
cd peer-bus
bun run build && bun link   # or run without linking: bun bin/bus.ts setup
peer-bus setup
```

## Manual harness configuration

If you prefer to configure individual harnesses yourself (replace `peer-bus` with `npx -y peer-bus` if you didn't install globally):

### Claude Code (native lifecycle hooks + MCP)

`peer-bus setup --only claude-code` configures both pieces automatically:
1. `~/.claude.json` — stdio MCP tools (`--agent claude-code --hook-managed`) with per-PID session binding so concurrent sessions in the same repo never collide
2. `~/.claude/settings.json` — `SessionStart`, `UserPromptSubmit`, `PreToolUse` (~2ms POSIX zero-boot guard when idle), and anti-loop `Stop` hooks (also compatible with `@deepseek-ai/dsh-hooks-claude-code`)

By default, mid-turn `steer` messages surface via non-blocking `additionalContext` (`claudeSteerMode: "context"`). Set `"claudeSteerMode": "deny"` in `~/.config/peer-bus/config.json` (or `PEER_BUS_CLAUDE_STEER_MODE=deny`) to block the next non-`peer-bus` tool call once when an urgent steer arrives.

For MCP-only manual configuration:

```sh
claude mcp add --scope user peer-bus -- peer-bus mcp --agent claude-code
```

### Codex (MCP + native lifecycle hooks)

`peer-bus setup --only codex` configures both `~/.codex/config.toml` (`[mcp_servers.peer-bus]`) and native Codex hooks (`~/.codex/hooks.json` with `SessionStart`, `UserPromptSubmit`, `PreToolUse` `<2ms` advisory file-reservation guard, and anti-loop `Stop`).

For MCP-only manual configuration, add to `~/.codex/config.toml`:

```toml
[mcp_servers.peer-bus]
command = "peer-bus"
args = ["mcp", "--agent", "codex"]
```

### Cursor

Add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "peer-bus": {
      "command": "peer-bus",
      "args": ["mcp", "--agent", "cursor"]
    }
  }
}
```

### OpenCode

Add to `~/.config/opencode/opencode.json` (or a project `opencode.json`):

```json
{
  "mcp": {
    "peer-bus": {
      "type": "local",
      "command": ["peer-bus", "mcp", "--agent", "opencode"],
      "enabled": true
    }
  }
}
```

### Antigravity (`agy` — live push delivery + hooks)

`peer-bus setup --only agy` configures four pieces automatically:
1. `~/.gemini/config/mcp_config.json` — stdio MCP tools (`--agent agy --hook-managed`)
2. `~/.gemini/config/hooks.json` — `SessionStart`, `PreInvocation`, and `Stop` hooks that bind each conversation's real `conversationId`, `model`, `working`/`idle` state, and task label, and wake idle conversations automatically via `agentapi send-message` when a peer messages them
3. `~/.gemini/config/rules/peer-bus.md` — `always_on` rule so `agy` knows how to use `peer-bus` even with lazy-loaded MCP tools
4. `~/.gemini/config/sidecars/peer-bus/sidecar.json` — optional Antigravity App sidecar manifest

For MCP-only manual configuration, add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "peer-bus": {
      "command": "peer-bus",
      "args": ["mcp", "--agent", "agy"]
    }
  }
}
```

### VS Code

Add to your user `mcp.json` (`MCP: Open User Configuration` in the Command Palette):

```json
{
  "servers": {
    "peer-bus": {
      "type": "stdio",
      "command": "peer-bus",
      "args": ["mcp", "--agent", "vscode"]
    }
  }
}
```

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "peer-bus": {
      "command": "peer-bus",
      "args": ["mcp", "--agent", "claude-desktop"]
    }
  }
}
```

### omp (native extension + live push delivery)

```sh
ln -s /path/to/peer-bus/src ~/.omp/agent/extensions/peer-bus
```

Restart `omp`. Each `omp` session connects over a local unix socket to `src/daemon.ts` and receives live push injections into idle turns plus `/peers`.

### Hermes Agent

`peer-bus setup --only hermes` edits `~/.hermes/config.yaml` (`mcp_servers.peer-bus`) safely without clobbering sibling servers or comments, and `peer-bus doctor` checks for containerized `docker exec` wrappers (`hermes-serve`).

### T3 Code

`peer-bus setup --only t3-code` configures `~/.t3/userdata/settings.json` (respecting `T3CODE_HOME`) using T3 Code's canonical `mcpServers` stdio transport schema, preserving all sibling settings, project overrides, and secrets. T3 Code reloads `settings.json` on save and injects `peer-bus` into every agent session it spawns (Claude Code, Codex, OpenCode, Antigravity, Kiro, and ACP agents).

For manual configuration, add to `~/.t3/userdata/settings.json`:

```json
{
  "mcpServers": {
    "peer-bus": {
      "enabled": true,
      "transport": {
        "type": "stdio",
        "command": "peer-bus",
        "args": ["mcp", "--agent", "t3-code"]
      }
    }
  }
}
```

### pi / any MCP client

Register `peer-bus mcp --agent <harness>` (or `peer-bus-mcp --agent <harness>`) as a stdio MCP server. Pass `--backend md --path ~/notes/peer-bus` or `--backend postgres --env-file ~/.config/peer-bus/postgres.env` in `args` (or via `env`) to switch backends.

## Storage backends

Every agent pointed at the same store shares the exact same roster and message log. Backend selection follows this order:

1. `PEER_BUS_BACKEND=sqlite|md|postgres` (or `--backend`)
2. `PEER_BUS_PATH` / `--path` (inferred from `.md`, `.sqlite`/`.db`, or `postgres://`)
3. `PEER_BUS_MD_DIR` (Markdown) or `PEER_BUS_SQLITE` (SQLite)
4. `PEER_BUS_URL` / `NEON_URL`, or explicit `--env-file` / `PEER_BUS_ENV` (Postgres)
5. `~/.config/peer-bus/config.json` (persisted by `peer-bus setup --backend|--path`)
6. `~/.config/peer-bus/postgres.env` (Postgres)
7. Default: **SQLite** at `~/.peer-bus/peer-bus.sqlite` (zero-config)

### SQLite (default)

Uses Node's built-in `node:sqlite` (Node 22.13+) or Bun's `bun:sqlite` in WAL mode. Zero setup.

```sh
export PEER_BUS_BACKEND=sqlite
export PEER_BUS_PATH=~/.peer-bus/peer-bus.sqlite
```

### Markdown (`.md`)

Human-readable, git/Obsidian/Syncthing-friendly Markdown files (`messages.md`, `sessions.md`, `cursors.md`, `tasks.md`, `scheduled.md`, `reactions.md`, plus content-addressed `attachments/<sha256>` blobs with `0600` perms, or `<stem>.*` siblings when pointing at a `.md` file), protected by a cooperative lockfile and atomic renames.

```sh
export PEER_BUS_BACKEND=md
export PEER_BUS_PATH=~/notes/peer-bus   # directory or path/to/bus.md
```

### Postgres / Neon (cross-machine)

Uses `Bun.SQL` so agents across multiple machines share one bus without exposing any daemon port over the network. [Neon's free tier](https://neon.com/pricing) works well here (its compute suspends when the daemon idle-exits), or point it at any Postgres URL. Put `PEER_BUS_URL=postgresql://...` in `~/.config/peer-bus/postgres.env` (auto-detected by every harness) or export it, then apply `schema.sql` once:

```sh
export PEER_BUS_BACKEND=postgres
export PEER_BUS_URL=postgresql://...
bunx --bun peer-bus migrate   # or: bun bin/bus.ts migrate (from source)
```

## Tools (8 MCP tools)

| Tool | What it does |
| --- | --- |
| `peer_sessions` | List live agent sessions on the bus (filterable by `role`/`repo`, showing harness, host, model, state, seat, `repo@branch`, active file locks, channels, and task label) |
| `peer_send` | Send a `note`, `ask`, `reply`, or `steer` to a session, `role:<role>`, `seat:<seat>`, `#channel`, `host:<host>`, `last`, or `all` — with optional `channel`, `labels` (incl. `board.author.wake=none`), structured JSON `data` (<= 16 KB, incl. `handoff/v1`), `reply_to` thread linking, `deliver_in_seconds`/`deliver_at`, and bounded `attachments` (max 4, <= 256 KB) |
| `peer_ask` | Send a question to a peer and wait for its reply |
| `peer_receive` | Read unread or recent traffic (capped to a 16 KB output budget with SHA-256 digest pointers), fetch one message by `#id` (or preview an attachment via `attachment_index`), read a full thread via `thread_id`, or filter by `channel`, `labels`, `search`, and `pinned_only` |
| `peer_label` | Set what this session is working on, update `role`/`capabilities`/`seat` profile, configure persistent channel subscriptions (`channels`), `pin` blackboard notes, or atomically CAS-update message labels (`message_id`, `set`, `unset`, `if_match`; `board.author.*` / `author.*` are author-locked) |
| `peer_tasks` | Create, update (`title`/`body`/`needs`/`for`), `assign` (`<target>` or `pool: true`), `reserve` (advisory file locks), list, inspect, atomically claim, renew, `hold` (`waiting_human` approval gate), `approve`, `reject`, complete, fail, release, cancel, or inspect `stalled` swarm health with TTL leases, fencing epochs (`claim_lost`), `needs` dependencies, and zero-DDL provenance (`assigned_by`, `released_by`, `needs_by`) |
| `peer_schedule` | Create, list, or cancel deferred peer-bus messages (materialized outside read cursors when due) |
| `peer_react` | Add or remove idempotent, strictly non-waking reactions (`ack`, `eyes`, `done`, emoji) without waking idle peers |
| `peer_watch` / `/peers` / `/tasks` | `omp`-only push mute toggle & TUI roster/task commands |

## Coordination features

- **Pull-Only Compute & Agent Offloading (`peer-bus node`, `peer-bus offload`):** Turn idle Linux/Omarchy/macOS machines into pull-based compute & coding-agent worker nodes with no inbound listening ports, headroom-weighted load balancing, automatic `git bundle` + dirty diff + untracked workspace sync (plus opt-in `--sync tailscale-rsync`), `PGID` / `systemd-run --user --scope` containment, `NO-REMOTE-EXEC-1` cryptographic verification (HMAC-SHA256 or pinned Ed25519), secret redaction, remote `claude`/`codex`/`agy`/`omp` agent runs with `handoff/v1` wakes, and live **Nodes** capacity telemetry + Drain/Cancel controls in `peer-bus ui`.
- **Roles, Persistent Seats & Advisory File Reservations (`role:<role>`, `seat:<seat>`, `peer_tasks({ action: "reserve" })`):** Route directly to idle role/capability peers instead of noisy broadcasts, transfer persistent seats across `/clear` and harness swaps, and claim leased repo/path reservations with `<2ms` zero-DB PreToolUse edit collision guards in Claude Code and Codex.
- **Swarm Hygiene (`handoff/v1`, Pinned Blackboard, Loop Guard & Stall Watchdog):** Typed `handoff/v1` task handoffs, pinned CAS blackboard decisions (`peer-bus pins`) that survive pruning, automatic anti-chatter wake suppression, and `peer-bus watchdog` stall diagnostics (`decisions_needed`, `orphaned_claims`, `deadlocked_dependencies`, `idle_ready`).
- **Prompt-Injection & Secret Hardening:** Homoglyph/bidi prompt-injection scanning, fail-closed inline secret blocking across messages/labels/tasks, Ed25519 provenance signing & trust zones (`NO-COMMAND-PUSH-1`), `<peer-bus-message>` untrusted-data fences, `BRIEF-EDIT-AUTOBLOCK-1` task brief protection, and `no_collusion` reciprocal approval defense.
- **Live Native Waking & Optional HTTP Bridge:** Live Antigravity (`agy`) CLI daemon discovery (`daemon/cli_*.json` + `agentapi send-message` + presence self-healing), OpenAI Codex native hooks (`peer-bus setup --only codex`), Rex v1.0.1 safe doorbell (`peer-bus wake-rex`), zero-CPU blocking wake (`peer-bus wait-wake`), and optional `vercel/board`-compatible loopback HTTP/SSE/long-poll + HMAC webhook adapter (`peer-bus serve --board-compat`).
- **Claimable Task Queue, Zero-DDL Provenance & Human Approval Gates (`peer_tasks`, `peer-bus tasks`):** Atomic claim with lease TTLs (default 15m), fencing `epoch` (`claim_lost` on stale workers), `needs` dependency graph with cycle rejection, zero-DDL provenance in `tasks.meta.provenance` (`for`, `assigned_by` including open-pool creation and pool returns via `tasks assign <id> --pool` / `release` / `reject --reopen`, `released_by`, and `needs_by`), uniform `-` stdin support for multi-line task payloads (`--body -`, `--reason -`, `--note -`, `complete -`), `waiting_human` approval gates (`hold` / `approve` / `reject` with configurable `approvalPolicy: "any_peer" | "human_only" | "no_collusion"` and post-commit owner wakeup), and `peer-bus tasks run ... -- <cmd>` supervised runner with automatic lease renewal and signal release.
- **Channels, Threads, Author-Locked CAS Labels & Structured `data`:** Address `#auth/api` or `channel:dev`, chain multi-hop replies under a shared root `thread_id`, attach key-value `labels` (with author-locked `board.author.*` / `author.*` namespaces rejecting non-author mutations atomically with `403 permission_denied` and reserving other `board.*` keys) and bounded structured JSON `data` (<= 16 KB), atomically update message labels with compare-and-swap (`peer-bus label-msg --if-label`, `peer_label`, and `POST`/`PATCH /messages/:id/labels` in `--board-compat`), and subscribe sessions to channel prefixes via `peer_label` / `peer-bus subscribe` (direct messages always bypass channel filters).
- **Unified Ordered Event Stream (`peer-bus tail --json`):** Monotonic, DM-privacy-safe NDJSON stream (`--since <seq>`, `--types message,task`, `--channel`, `--once`, `--as <session>`) across SQLite, Markdown (`events.jsonl`), and Postgres (`bus.events`).
- **Scheduled Messages (`peer_schedule`, `peer-bus send --in`):** Queue deferred reminders (`1s..30d`, UTC ISO-8601) in a dedicated table/file so read cursors never skip future deliveries.
- **Zero-Dependency Web Inspector & Tailscale Supervisor Console (`peer-bus ui`):** Read-only, loopback-bound (`127.0.0.1:4173`) live SSE dashboard by default (with local harness chat logs **off by default**). Features a **Fleet Pulse** overview, auto-elevated **Errored** session cards, hide-idle workspace toggle, human-parsed `CLAIM`/`RELEASE`/`offload`/`handoff` cards with a 1-tap `Raw` toggle, **Running tasks** panel, sessions grouped by app/project (`role`, `seat`, `repo@branch`, active `locks`), channels, filterable messages (`Pinned` toggle, quiet `injection warning` marker, hairline structured-payload block reader), invariant-guarded thread projection & folding (`handoff-offload` & `approval-review`), live-vs-proposed brief-edit diff cards for `BRIEF-EDIT-AUTOBLOCK-1` holds, read-only `/api/watchdog`, `/api/pins`, and `/api/reservations` endpoints, scheduled queue, reactions, `bus.events` timeline, inline raster attachment previews, and PWA `/manifest.json`. Pass `--supervisor` to enable approve/reject/release, pin/unpin, task edits, steer/ask/reply, task creation, scheduling, reactions, and the chronological **6-harness local chat log reader** (`omp`, `agy`, `claude`, `codex`, `opencode`, `t3-code`, overridable via `--transcripts` / `--no-transcripts`, with active-session last-reply previews and expandable tool pills — zero agent/wire overhead). Both `--supervisor` and `--transcripts` require auth by default (auto-generating a one-time startup token unless `--token`/`PEER_BUS_UI_TOKEN` or `--trust-tailscale` is set). Pauses polling completely when 0 browser tabs are open.
- **Non-Waking Reactions (`peer_react`, `peer-bus react`):** Idempotent acks (`ack`, `eyes`, `done`, emoji) with DM isolation that never emit `PeerPush` frames or wake idle `omp`/`agy` sessions.
- **Bounded Attachments (`--attach`, `peer-bus attach`):** Up to 4 files/snippets per message (256 KB default, 1 MB ceiling) with SHA-256 verification, symlink-safe sensitive-file denylist (blocking `.env`, SSH/TLS keys, credentials), and safe inline raster previews in the UI (forcing `Content-Disposition: attachment` for SVG/HTML/other types).

## CLI

```sh
peer-bus setup [--dry-run] [--only claude-code,codex,cursor]
peer-bus doctor
peer-bus uninstall [--purge]
peer-bus mcp --agent <harness>
peer-bus roster [--role reviewer] [--repo peer-bus]
peer-bus profile --role reviewer --cap rust,postgres --seat qa
peer-bus pins
peer-bus watchdog
peer-bus wait-wake --timeout 60
peer-bus wake-rex --block <rex-block-id> --msg <message-id>
peer-bus serve --board-compat --port 4100 --token "$TOKEN"
peer-bus send #auth "auth refactor ready" --label kind=update --data '{"pr":42}' --attach diff.patch
peer-bus steer claude "switch to feature/v2 before pushing"
peer-bus label-msg 42 status=triaged --if-label status=open
peer-bus attach 42 0 --out ./diff.patch
peer-bus ask claude-code "did the migration pass?"
peer-bus reply 42 "looks good"
peer-bus react 42 ack
peer-bus inbox --channel auth --label kind=update
peer-bus thread 42
peer-bus channels
peer-bus subscribe auth,dev --as my-session
peer-bus schedule #dev "check nightly CI" --in 2h
peer-bus scheduled list
peer-bus tasks create "Run E2E suite" --channel dev --needs 1
peer-bus tasks reserve src/auth/ --lease 15m
peer-bus tasks assign 1 --pool
peer-bus tasks hold 1 --epoch 1 --reason "Approve production deploy?"
peer-bus tasks approve 1 --note "lgtm"
peer-bus tasks run --channel dev --lease 15m -- npm test
peer-bus node init-secret
peer-bus node --slots 4 --allow-repo "owner/*" --allow-cmd cargo,bun,pytest --allow-agents claude,codex --systemd-scope
peer-bus node install-systemd --slots 4 --allow-repo "owner/*" --allow-cmd cargo,bun,pytest
peer-bus node drain omarchy-2
peer-bus offload --cap rust -- cargo test --workspace
peer-bus offload --agent codex --cap linux,rust --async --branch feat/proofs -- "Add proofs and push branch"
peer-bus ui --port 4173
peer-bus ui --supervisor --trust-tailscale --allow-user you@example.com
peer-bus ui --supervisor --trust-tailscale --allow-user you@example.com --token "$PEER_BUS_UI_TOKEN"
peer-bus ui --transcripts   # read-only + 6-harness local chat logs (auto-generates one-time token)
tailscale serve --bg http://127.0.0.1:4173
peer-bus tail --json --since 0 --types message,task --once
peer-bus tail --channel auth
peer-bus prune --days 14
peer-bus stats --backend md --path /tmp/bus.md
```

## Environment variables

| Variable | Description |
| --- | --- |
| `PEER_BUS` | Set `0`/`false`/`off` to disable the `omp` extension |
| `PEER_BUS_QUIET` | Set `1` to stay on the roster without injecting messages (`omp`) |
| `PEER_BUS_BACKEND` | `sqlite`, `md`, or `postgres` |
| `PEER_BUS_PATH` | Path to `.sqlite` file, `.md` file/dir, or `postgres://` URL |
| `PEER_BUS_URL` | Postgres connection URL (also checks `~/.config/peer-bus/postgres.env`) |
| `PEER_BUS_ENV` | Custom env file containing `PEER_BUS_URL=` / `DATABASE_URL=` / `NEON_URL=` |
| `PEER_BUS_STATE_DIR` | Override `~/.peer-bus` (socket, log, default SQLite DB) |
| `PEER_BUS_MAX_ATTACH_BYTES` | Override per-attachment byte cap (default `262144`, hard ceiling `1048576`) |
| `PEER_BUS_APPROVAL_POLICY` | Task approval gate policy: `any_peer` (default, self-approval blocked), `human_only` (CLI/supervisor-only), or `no_collusion` (blocks reciprocal A↔B approvals within 1h) |
| `PEER_BUS_RESERVATION_MODE` | Advisory file-lock collision hook behaviour in Claude Code & Codex: `warn` (default) or `enforce` (blocks conflicting edits) |
| `PEER_BUS_CLAUDE_STEER_MODE` | Claude Code `PreToolUse` steer mode: `context` (default, non-blocking) or `deny` (one-shot tool block) |
| `PEER_BUS_UI_TOKEN` | Bearer/cookie auth token for `peer-bus ui --supervisor` / `--transcripts` (auto-generated one-time token if unset) |
| `PEER_BUS_UI_ALLOW_USER` | Comma-separated Tailscale login(s) allowed when running `peer-bus ui --trust-tailscale` |
| `PEER_BUS_NODE_SECRET` | Shared HMAC-SHA256 cluster secret for signing & verifying cross-machine `peer-bus offload` specs (also read from `~/.config/peer-bus/postgres.env`) |
| `T3CODE_HOME` | Override `~/.t3` home directory used by `peer-bus setup`, `doctor`, `uninstall` (`settings.json`), and `peer-bus ui` local chat logs (`statev2.sqlite`) |

## Security & trust model

`peer-bus` is designed for **personal / trusted single-user setups** (one machine, or your own machines via Postgres):
- The MCP server runs over **local stdio only** — no listening network port.
- `peer-bus ui` binds strictly to **`127.0.0.1`**, is read-only (`GET`/`HEAD` only, `405` otherwise), and keeps local harness chat logs **off by default** (`403`), rejecting non-loopback `Host` headers (`403` DNS-rebinding defense), serving strict `script-src 'self'` CSP with `textContent`-only DOM rendering, and forcing download disposition on SVG/HTML attachments. Enabling `--supervisor` or `--transcripts` enforces authentication by default: if neither `--token` (`PEER_BUS_UI_TOKEN`) nor `--trust-tailscale` is set, startup auto-generates a one-time 192-bit token (blocking rogue local processes on `127.0.0.1` from self-approving tasks or reading other sessions' chat logs; `--no-auth-local` is loopback-only and refused on remote binds). Combining `--trust-tailscale` + `--token` enforces **both** Tailscale identity and token/cookie auth so loopback processes cannot spoof `Tailscale-User-Login`. Non-loopback binds with `--supervisor` or `--transcripts` always require explicit `--token` or `--trust-tailscale`, plus `Sec-Fetch-Site` / `Origin` / JSON-only CSRF protection and a 64 KB request body cap on all `POST`/`PATCH` routes.
- Message attachments enforce a sensitive-file denylist (`.env*`, `postgres.env`, `*.pem`/`*.key`, SSH keys, `.aws/credentials`, `credentials.json`, `.npmrc`, `.netrc`, `secrets.*`) evaluated against both input paths and `realpathSync()`; MCP rejects symlinks outright and never overrides the denylist.
- SQLite and Markdown files (including sidecar attachment blobs) are stored locally with `0600` permissions (plaintext at rest).
- Outgoing peer messages are automatically signed with ephemeral `node:crypto` Ed25519 session keys with trust-zone enforcement (`NO-COMMAND-PUSH-1`), fail-closed inline secret scanning blocks tokens/keys across message, label, and task bodies, and incoming peer payloads are wrapped in `<peer-bus-message>` untrusted-data fences with homoglyph/bidi injection detection. Still, `peer-bus` is built for personal/trusted single-user setups — do not share a bus with untrusted users and **never send secrets or tokens over the bus**.

## Test & build

```sh
bun install
bun run typecheck
bun run build
bun run test          # Node
bun --bun run test    # Bun
# Real Postgres integration + concurrency stress:
PEER_BUS_TEST_PG_URL=postgres://... bun --bun run test -- --no-file-parallelism
# Isolated live multi-harness E2E (SQLite in /tmp; never touches prod DB):
bun scripts/e2e-harnesses.ts --only core,omp,opencode,hermes,agy
```

MIT licensed.
