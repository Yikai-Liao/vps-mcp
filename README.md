# vps-mcp

Unified JSON-RPC 2.0 execution and Fleet control plane for local and edge nodes.

## Architecture

- **Hub data plane (`src/server.ts`)**: Single stateless MCP `codemode` tool over `POST /mcp`, Web-native OAuth 2.1 + PKCE S256 (`src/oauth.ts`), Bun `node:worker_threads` hard-preempted runner (`src/runner.ts`), local Unix socket + edge WebSocket RPC hub (`src/rpc-hub.ts`), and thin Paseo Pi client (`src/pi.ts`).
- **Fleet control plane (`src/enroll.ts`, `src/llm-guard.ts`)**: Decoupled enrollment, per-node atomic JSON manifests (`<dataDir>/nodes/<nodeId>.json`), server-rendered `/fleet` admin page, and `:18317` strict allowlist LLM Guard proxy.
- **Static Go executor (`agent/`)**: Single `CGO_ENABLED=0` binary serving `--socket` (Hub local Unix socket), `--hub` (Edge outbound WebSocket), detached `setsid` jobs, and `--supervise` fallback.
- **Edge installer (`scripts/enroll.sh`)**: Zero-sudo POSIX `sh` script configuring `0600` credentials under `$HOME/.config/vps-fleet/`, non-destructive Codex `[model_providers.fleet]` block, and OS user service.

## Environment Variables

- `VPS_MCP_HOST`, `VPS_MCP_PORT`, `VPS_MCP_PUBLIC_URL`, `VPS_MCP_AUTH_MODE` (`oauth` | `none`)
- `VPS_MCP_DATA_DIR`, `VPS_MCP_LOCAL_SOCKET`, `VPS_MCP_DEFAULT_CWD`, `VPS_MCP_HEAVY_BUILD_CMD`
- `VPS_MCP_ADMIN_SECRET`, `PASEO_ENDPOINT`
- `FLEET_HOST`, `FLEET_PORT`, `LLM_GUARD_PORT`, `CLIPROXY_ENDPOINT`, `CLIPROXY_MGMT_SECRET`

## Verification & Local Build

```sh
bun run typecheck
bun test
(cd agent && go vet ./... && go test -v -count=1 ./...)
shellcheck scripts/enroll.sh
bun run budget
bun run build
```

Outputs land in `dist/vps-mcp.js`, `dist/fleet-hub.js`, and `dist/fleet-agent`.
