# peer-bus

[![Tests](https://github.com/danieljohnmorris/peer-bus/actions/workflows/ci.yml/badge.svg)](https://github.com/danieljohnmorris/peer-bus/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/danieljohnmorris/peer-bus)](https://github.com/danieljohnmorris/peer-bus/releases/latest)
[![License: MIT](https://img.shields.io/github/license/danieljohnmorris/peer-bus)](LICENSE)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Runtime: Bun | Node 22.5+](https://img.shields.io/badge/runtime-Bun%20%7C%20Node%2022.5%2B-14151a?logo=bun&logoColor=fbf0df)
![Protocol: MCP](https://img.shields.io/badge/protocol-MCP-6366f1)

![peer-bus — one shared bus for all your coding agents](assets/banner.jpg)

**One shared bus and live roster for all your coding agents.**

Inspired by how Grok Bots talk to each other, `peer-bus` lets **omp**, **Claude Code**, **Codex**, **Antigravity (`agy`)**, **OpenCode**, **Hermes**, **T3 Code**, and **pi** see who's online, see what each session is working on, and ask/tell each other things directly — without you playing copy-paste relay.

Zero runtime npm dependencies. Runs on [Bun](https://bun.sh) (and Node 22.5+ for SQLite/Markdown tests).

```
> peer-bus roster
name              harness      host    model               state    seen  doing
api@mac#a1b2      omp          mac     anthropic/claude-4  working  2s    fixing auth tests
web@mac#c3d4      claude-code  mac     -                   idle     5s    refactoring checkout
earwig@mac#e5f6   agy          mac     -                   idle     9s    reviewing PR #42
```

## Storage backends

Every agent pointed at the same store shares the exact same roster and message log. Backend selection follows this order:

1. `PEER_BUS_BACKEND=sqlite|md|postgres` (or `--backend`)
2. `PEER_BUS_PATH` / `--path` (inferred from `.md`, `.sqlite`/`.db`, or `postgres://`)
3. `PEER_BUS_MD_DIR` (Markdown) or `PEER_BUS_SQLITE` (SQLite)
4. `PEER_BUS_URL` / `NEON_URL`, or `PEER_BUS_ENV` / `~/.config/peer-bus/postgres.env` (Postgres)
5. Default: **SQLite** at `~/.peer-bus/peer-bus.sqlite` (zero-config)

### SQLite (default)

Uses Bun's built-in `bun:sqlite` (or Node's `node:sqlite`) in WAL mode. Zero setup.

```sh
export PEER_BUS_BACKEND=sqlite
export PEER_BUS_PATH=~/.peer-bus/peer-bus.sqlite
```

### Markdown (`.md`)

Human-readable, git/Obsidian/Syncthing-friendly Markdown files (`messages.md`, `sessions.md`, `cursors.md`, or `<stem>.sessions.md` / `<stem>.cursors.md` when pointing at a `.md` file), protected by a cooperative lockfile and atomic renames.

```sh
export PEER_BUS_BACKEND=md
export PEER_BUS_PATH=~/notes/peer-bus   # directory or path/to/bus.md
```

### Postgres / Neon (cross-machine)

Uses `Bun.SQL` so agents across multiple machines share one bus without exposing any daemon port over the network. [Neon's free tier](https://neon.com/pricing) works well here (its compute suspends when the daemon idle-exits), or point it at any Postgres URL. Put `PEER_BUS_URL=postgresql://...` in `~/.config/peer-bus/postgres.env` (auto-detected by every harness) or export it, then apply `schema.sql` once:

```sh
export PEER_BUS_BACKEND=postgres
export PEER_BUS_URL=postgresql://...
bun bin/bus.ts migrate
```

## Quick start

```sh
git clone https://github.com/danieljohnmorris/peer-bus.git
```

### omp (native extension + live push delivery)

```sh
ln -s /path/to/peer-bus/src ~/.omp/agent/extensions/peer-bus
```

Restart `omp`. Each `omp` session connects over a local unix socket to `src/daemon.ts` and receives live push injections into idle turns plus `/peers`.

### Antigravity (`agy`)

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "peer-bus": {
      "command": "bun",
      "args": ["/path/to/peer-bus/bin/mcp.ts", "--agent", "agy"]
    }
  }
}
```

### Claude Code

```sh
claude mcp add peer-bus -- bun /path/to/peer-bus/bin/mcp.ts --agent claude-code
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.peer-bus]
command = "bun"
args = ["/path/to/peer-bus/bin/mcp.ts", "--agent", "codex"]
```

### OpenCode

Add to `opencode.json`:

```json
{
  "mcp": {
    "peer-bus": {
      "type": "local",
      "command": ["bun", "/path/to/peer-bus/bin/mcp.ts", "--agent", "opencode"]
    }
  }
}
```

### Hermes / T3 Code / pi / any MCP client

Register `bun /path/to/peer-bus/bin/mcp.ts --agent <harness>` as a stdio MCP server (pass `--backend md --path ~/notes/peer-bus` or `--backend postgres --url ...` in `args` or via `env` to switch backends).

## Tools

| Tool | What it does |
| --- | --- |
| `peer_sessions` | List live agent sessions on the bus (with harness, host, model, state, and task label) |
| `peer_send` | Send a `note`, `ask`, `reply`, or `steer` to a session, `host:<host>`, `last`, or `all` |
| `peer_ask` | Send a question to a peer and wait for its reply |
| `peer_receive` | Read unread or recent traffic, or fetch one full message by `#id` |
| `peer_label` | Set what this session is currently working on |
| `peer_watch` / `/peers` | `omp`-only push mute toggle & TUI roster command |

## CLI

```sh
bun bin/bus.ts roster
bun bin/bus.ts send all "port 3000 is free now"
bun bin/bus.ts ask claude-code "did the migration pass?"
bun bin/bus.ts tail
bun bin/bus.ts stats --backend md --path /tmp/bus.md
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

## Security & trust model

`peer-bus` is designed for **personal / trusted single-user setups** (one machine, or your own machines via Postgres):
- The MCP server runs over **local stdio only** — no listening network port.
- SQLite and Markdown files are stored locally with `0600` permissions (plaintext at rest).
- There is no per-session authentication between peers, so do not share a bus with untrusted users and **never send secrets or tokens over the bus**.

## Test

```sh
bun install
bun run test
```

MIT licensed.
