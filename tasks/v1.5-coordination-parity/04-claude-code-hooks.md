# Slice 4: Claude Code Native Lifecycle Hooks (`dsh-hooks-claude-code` Compatible)

**Priority:** P1 (depends on Slice 1)
**Repo / area:** `src/claude.ts`, `src/mcp.ts`, `src/setup.ts`, `bin/bus.ts`, `test/claude.test.ts`, `test/setup.test.ts`
**Context:** Claude Code supports native lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`) in `~/.claude/settings.json` — and DeepSeek Harness (`@deepseek-ai/dsh-hooks-claude-code`) consumes the exact same hook format. Adding native Claude Code hooks gives sessions automatic roster registration, `<5ms` zero-boot `PreToolUse` steer interception, and anti-loop `Stop` catch-up without ghost sessions or same-`cwd` hijacking. See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-004, FR-3, FR-11).

## Goal
Ship `src/claude.ts` (`peer-bus hook claude` + `peer-bus claude-watch`), non-destructive `~/.claude/settings.json` setup/uninstall/doctor, and per-PID `--hook-managed` MCP identity reuse for Claude Code.

## Acceptance Criteria
- [ ] **Claude Code Hook Handler (`src/claude.ts`, `peer-bus hook claude`):**
  - Uses lock-free per-message spool directories under `~/.peer-bus/claude/{steer,pending}/<safeSessionId>/<zeroPaddedMsgId>.json` (mode `0700`/`0600`).
  - Reads stdin JSON (`session_id`, `transcript_path`, `cwd`, `hook_event_name`, `prompt`, `stop_hook_active`, `tool_name`, with fallback to `CLAUDE_PROJECT_DIR`), outputs valid JSON, and **always fails open** (`exit 0`, `{}`).
  - **`PreToolUse` zero-boot fast-path:**
    - On Unix, `~/.claude/settings.json` writes a POSIX guard around the `PreToolUse` command (`[ -d "$HOME/.peer-bus/claude/steer" ] && [ -n "$(ls -A "$HOME/.peer-bus/claude/steer" 2>/dev/null)" ] && exec <runtime> /abs/dist/bus.js hook claude ... || printf '{}\n'`) achieving `~2ms` (<15ms SLA) with **0 JS boot / 0 DB calls** when idle.
    - `bin/bus.ts` routes `hook claude --fast-pretool` (or local `PreToolUse`) BEFORE `maybeReexecUnderBun` so Node never double-spawns Bun for local spool checks.
    - When a steer IS spooled: drains it atomically; for non-`peer-bus` tools (`tool_name` not matching `peer_*` / `mcp__peer-bus__*`), returns `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "[peer-bus STEER] ..." } }` to genuinely halt risky actions mid-turn; for `peer_*` tools, injects non-blocking `additionalContext`.
  - **`SessionStart`:** Registers `claude:<session_id>`, records binding keyed by ancestor `claudePid` (primary) + `cwd` (secondary fallback), spawns detached `peer-bus claude-watch`, and returns `{ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "[peer-bus] Live as ..." } }`.
  - **`UserPromptSubmit`:** Updates heartbeat (`working`), drains **both** `steer` and `pending` spools (or polls if watcher inactive), and injects via `{ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "..." } }`.
  - **`Stop`:** Exits `{}` immediately when `payload.stop_hook_active === true` (zero infinite loops). Otherwise drains **both** `steer` and `pending` urgent `ask`/`steer` messages (or polls if watcher inactive); if any exist, marks `working` and returns `{ decision: "block", reason: "[peer-bus] Incoming peer request(s)..." }`, else heartbeats `idle` and returns `{}`.
- [ ] **Ancestry-Aware `claude-watch` & Multi-Session `--hook-managed` MCP (`src/claude.ts`, `src/mcp.ts`):**
  - `findClaudeAncestorPid()` walks process ancestry on Unix (`ps -o ppid=,comm=`) to track the actual `claude` parent PID (never the ephemeral `sh -c` hook shell!), falling back cleanly to session idle TTL if no ancestor is found.
  - `~/.peer-bus/claude/active.json` keys bindings primarily by `claudePid` (matched by `src/mcp.ts` walking its own ancestor tree up to the same `claude` PID) so 2+ concurrent Claude Code sessions in the same repo never hijack each other's identity or DMs.
  - `src/mcp.ts`: when `resolveCallerIdentity()` transitions from temporary fallback `defaultIdentity` to a resolved hook-managed identity, stop the fallback `beatTimer` and mark `defaultIdentity` `offline` so zero ghost sessions linger.
- [ ] **Setup / Uninstall / Doctor (`src/setup.ts`, `test/setup.test.ts`):**
  - `peer-bus setup --only claude-code` configures MCP with `--hook-managed` AND non-destructively merges `SessionStart`, `UserPromptSubmit`, `PreToolUse` (`matcher: ".*"` — valid regex in Claude Code & `dsh-hooks-claude-code`), and `Stop` hooks into `~/.claude/settings.json` (idempotent, preserves user hooks).
  - `peer-bus uninstall --only claude-code` removes ONLY `peer-bus` hooks from `~/.claude/settings.json` (even if `~/.claude.json` is already gone) and removes MCP config.
  - `peer-bus doctor` reports Claude Code hook health (`+ hooks` or actionable warning).
  - Update `test/setup.test.ts` (`makeFakePackage` includes `bin/bus.ts` + `dist/bus.js` stubs; update `--hook-managed` assertions cleanly).
- [ ] **Comprehensive Tests (`test/claude.test.ts`):**
  - `PreToolUse` idle fast-path: verified `<15ms` end-to-end on Unix shell guard + **0 DB calls** in-process.
  - `PreToolUse` pending steer: denies non-`peer-bus` tool once with steer text, allows `peer_send` with `additionalContext`, never loops.
  - `Stop` drains both `steer` and `pending`, returns `decision: "block"` when `!stop_hook_active`, returns `{}` when `stop_hook_active: true`.
  - Concurrent 2-session same-`cwd` PID binding isolation (zero identity hijacking) + ghost fallback cleanup.
  - `@deepseek-ai/dsh-hooks-claude-code` payload fixture (`CLAUDE_PROJECT_DIR`, `matcher: ".*"`).
- [ ] `bun run typecheck`, `bun run build`, Node tests, and Bun tests all pass 100%.

## Non-Goals
- No `TodoWrite` auto-capture yet (deferred to `v1.6.0` Supervisor Mode).
- No spawning headless `claude --resume` from `claude-watch`.

## Definition of Done
- Committed cleanly on `feat/v1.5`; verified via unit/integration tests and live local `claude` CLI in Slice 6 E2E.
