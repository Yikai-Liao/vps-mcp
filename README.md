# vps-mcp

Single-binary Bun MCP server exposing a minimal Code Mode surface (`codemode_read` + `codemode`) for controlling multiple Linux VPS nodes from Gemini Web (Connected Apps) or any MCP Streamable HTTP client, with:

- **Isolated QuickJS-WASI sandbox**: batch multi-VPS reads, filters, and parallel job orchestration in one tool call with hard <=20s execution budgets.
- **Detached job supervisor (`bun:sqlite`)**: `setsid` process groups survive HTTP/SSH disconnects; bounded `jobs.wait` avoids gateway timeouts; optional `git worktree` lane isolation for 4-5+ parallel coding tasks.
- **Per-VPS `AGENTS.md` & Skill resolution**: always reads each target VPS's own `AGENTS.md` chain and `SKILL.md` catalog live.
- **Google Drive data plane (`rclone`)**: direct on target or Hub-relayed `push`/`pull`/`ls`/`publishManifest`, returning Drive file IDs and URLs.
- **Built-in OAuth 2.1 + PKCE (S256) + Refresh Tokens**: compatible with Google Connected Apps redirect URLs and MCP Inspector.

## Quick Start

```bash
bun install
cp targets.example.json targets.json
# Development (local no-auth smoke test)
VPS_MCP_AUTH_MODE=none bun run dev

# Build single AOT executable (embeds quickjs.wasm)
bun run build
./dist/vps-mcp
```

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `VPS_MCP_HOST` | `127.0.0.1` | Bind address (keep loopback behind Cloudflare Tunnel / Caddy) |
| `VPS_MCP_PORT` | `8790` | Listen port |
| `VPS_MCP_PUBLIC_URL` | `http://127.0.0.1:8790` | External HTTPS URL (e.g. `https://mcp.example.com`) |
| `VPS_MCP_DATA_DIR` | `./.data` | SQLite DBs, job logs, worktrees, staging, tmp (never uses `/tmp`) |
| `VPS_MCP_TARGETS` | `./targets.json` | Target VPS allowlist JSON (defaults to `local` only if absent) |
| `VPS_MCP_AUTH_MODE` | `oauth` | `oauth` (required for public exposure) or `none` (local dev only) |
| `VPS_MCP_ADMIN_SECRET` | *(required in oauth mode)* | Passphrase (>=12 chars) for `/oauth/authorize` consent page |
| `VPS_MCP_OAUTH_CLIENT_ID` | *(optional)* | Pre-seeded static OAuth client ID (DCR is also supported at `/oauth/register`) |
| `VPS_MCP_OAUTH_CLIENT_SECRET` | *(optional)* | Secret for static OAuth client |
| `VPS_MCP_OAUTH_REDIRECT_URIS` | *(empty)* | Comma-separated allowed redirect URIs for the static OAuth client |
| `VPS_MCP_DISABLE_DCR` | `false` | Disable `/oauth/register` dynamic client registration |
| `VPS_MCP_EXTRA_REDIRECT_ORIGINS` | *(empty)* | Comma-separated extra allowed redirect origins (e.g. `http://localhost:6274`) |
| `VPS_MCP_ALLOW_UNSCOPED_DRIVE` | `false` | Allow direct `gdrive:...` paths outside `VPS_MCP_DRIVE_ROOT` |
| `VPS_MCP_RCLONE_REMOTE` | `gdrive` | `rclone` remote name |
| `VPS_MCP_DRIVE_ROOT` | `vps-bridge` | Root folder inside Google Drive remote |
| `VPS_MCP_SINGLE_TOOL` | `false` | Set `true` to expose only `codemode` instead of `codemode_read` + `codemode` |

## Deployment (systemd + Cloudflare Tunnel + Gemini Web)

1. Build and place the AOT binary (e.g. `/opt/vps-mcp/vps-mcp`) with `/opt/vps-mcp/targets.json`.
2. Run behind `systemd` bound to `127.0.0.1:8790` with `VPS_MCP_PUBLIC_URL=https://mcp.<your-domain>` and `VPS_MCP_ADMIN_SECRET=<strong-secret>`.
3. Add a Cloudflare Tunnel Public Hostname routing `mcp.<your-domain>` -> `http://127.0.0.1:8790`.
4. In Gemini Web -> Connected Apps -> Custom MCP Server: enter `https://mcp.<your-domain>/mcp`, complete OAuth consent with your `VPS_MCP_ADMIN_SECRET`, and start using `codemode_read` / `codemode`.
