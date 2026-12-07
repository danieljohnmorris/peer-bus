# Slice 5: Hermes Agent Native Setup & Diagnostics

**Priority:** P2 (independent; can run in parallel with Slices 2–4)
**Repo / area:** `src/setup.ts`, `test/setup.test.ts`, `README.md`
**Context:** Hermes Agent (`~/.hermes/config.yaml`) is listed in `peer-bus`'s README and MCP description, yet `peer-bus setup`, `uninstall`, and `doctor` do not detect or configure it. See parent PRD: [prd-v1.5-coordination-parity.md](../prd-v1.5-coordination-parity.md) (US-005, FR-12).

## Goal
Add `"hermes"` as a first-class harness in `peer-bus setup`, `uninstall`, and `doctor` with an edge-case-hardened zero-dependency YAML editor for `~/.hermes/config.yaml`.

## Acceptance Criteria
- [ ] **Harness Registration (`src/setup.ts`):**
  - Add `"hermes"` to `HarnessId`, `ALL_HARNESSES`, `parseHarnessList`, `runSetup`, `runUninstall`, and `runDoctor` (`inspectHarnessHealth` handles Hermes YAML before JSON parsing).
  - Detection respects `env.homeDir` (`join(env.homeDir, ".hermes")` or `hermes` binary on `env.pathEnv` / `join(env.homeDir, ".local", "bin", "hermes")`).
- [ ] **Hardened Zero-Dependency YAML Editor (`upsertHermesMcpYaml` / `removeHermesMcpYaml`):**
  - Creates `~/.hermes/config.yaml` cleanly when absent.
  - Handles all real-world Hermes YAML shapes cleanly without producing invalid YAML or Python `None` crashes:
    - `mcp_servers: {}` (replaces empty flow mapping cleanly with block mapping)
    - `mcp_servers: null` or `mcp_servers: ~` or bare `mcp_servers:`
    - Commented `# mcp_servers:` lines (never confuses comments with active section headers)
    - Quoted `"peer-bus":` or `'peer-bus':` keys
    - Preserves sibling `mcp_servers` (stdio & HTTP/SSE), unrelated top-level sections (`model:`, `terminal:`, `toolsets:`), inline comments, and unmanaged subkeys inside `peer-bus:` (`env:`, `timeout:`, `tools:`)
    - Honors `clearStoreEnv` when switching backends explicitly
    - Properly quotes YAML string values containing spaces or special characters
    - On `removeHermesMcpYaml`: if `peer-bus` was the ONLY server under `mcp_servers:`, writes `mcp_servers: {}` (never bare `mcp_servers:`, which PyYAML parses as `None`!).
- [ ] **Binary-Safe Containerized Hermes Detection in `doctor`:**
  - Reads at most the first **4 KB** of the resolved `hermes` executable (never slurping a multi-hundred-MB compiled binary); if it is a shell script invoking `docker exec` (e.g. `hermes-serve`), `doctor` prints a clear informational hint that the container must be able to reach the configured `peer-bus` runtime/store path.
- [ ] **Tests (`test/setup.test.ts`):**
  - Fresh `~/.hermes/config.yaml` creation
  - `mcp_servers: {}`, `mcp_servers: null`, commented `# mcp_servers:`, quoted `"peer-bus":`
  - Sibling stdio/SSE servers + unmanaged subkey preservation + `clearStoreEnv`
  - Idempotent repeated `setup --only hermes`
  - Clean `uninstall --only hermes` (both with siblings remaining and last-entry -> `mcp_servers: {}`)
  - `doctor` output for native Hermes and mocked `docker exec hermes-serve` wrapper
- [ ] `bun run typecheck`, `bun run build`, Node tests, and Bun tests all pass 100% with 0 runtime dependencies.

## Non-Goals
- No custom Docker host-bridge daemon or container-injection hacks.
- No Hermes Python gateway plugin scaffolding (`HOOK.yaml`/`handler.py`) in `v1.5.0`.

## Definition of Done
- Committed cleanly on `feat/v1.5`; all YAML edge-case fixtures passing on Node and Bun.
