# vps-mcp

Single-binary Bun MCP server exposing a minimal Code Mode surface (`codemode_read` + `codemode`) for controlling multiple Linux VPS nodes from Gemini Web (Connected Apps) or any MCP Streamable HTTP client.

## Highlights

- **Isolated QuickJS-WASI Code Mode sandbox**: batch multi-VPS reads, filters, edits, and parallel job orchestration in one tool call with hard <=20s execution budgets (up to 96 host calls / 24 in-flight per script).
- **Detached job supervisor (`bun:sqlite`)**: `setsid` process groups survive HTTP/SSH disconnects and service restarts; bounded `vps.jobs.wait` (<=20s slices) avoids gateway timeouts and supports `untilPattern` (JS regex string) for immediate wake-up when long-running dev servers log a readiness line; optional `git worktree` lane isolation for parallel coding agents.
- **Host-native Paseo Pi subagents (`vps.pi`)**: spawn, inspect, wait, steer, queue follow-ups, dynamically switch models/thinking levels, and orchestrate parallel `git worktree` Pi lanes on the local Hub VPS—zero container/tool sandbox, auto-approving non-question tool gates, and co-visible live in Paseo UI.
- **Per-VPS `AGENTS.md` & Skill resolution**: reads each target VPS's own `AGENTS.md` chain and `SKILL.md` catalog live (with `realpath` symlink-escape checks), attaches `runtime: "vps-mcp"` + `harnessNote` to prevent local-CLI-harness directive bleed-through, and strips optional `<!-- vps-mcp:ignore-start -->...<!-- vps-mcp:ignore-end -->` blocks.
- **Native MCP image inspection (`t.image`)**: inspect local or remote PNG/JPEG/WebP/GIF images (<=5 MiB, magic-byte verified, up to 4 per call) directly as MCP image content blocks.
- **Google Drive data plane (`rclone`)**: direct on target or Hub-relayed `push`/`pull`/`ls`/`publishManifest` with IPv4-only option to avoid broken IPv6 routes. **Always archive & compress directories or batches of small files into a single archive (e.g. `tar --zstd -cf`) before uploading.**
- **Built-in OAuth 2.1 + PKCE (S256) + Refresh Tokens**: self-contained DCR + consent flow compatible with Google Connected Apps, defaulting to **7-day access tokens**, **90-day refresh tokens**, and a **30-second concurrent refresh grace window** for multi-day sessions.
- **Agentless multi-VPS & offline tolerance**: remote nodes need no daemon—only key-based SSH. Offline nodes never block startup or online targets; disconnected running jobs report `reachability: "unreachable"` and reconcile cleanly when back online.

## Quick Start

```bash
bun install
cp targets.example.json targets.json

# Local development (no auth; loopback Host/Origin enforced)
VPS_MCP_AUTH_MODE=none bun run dev

# Typecheck & test
bun run typecheck
bun test

# Build single AOT executable (embeds quickjs.wasm)
bun run build
./dist/vps-mcp
```

## Configuration

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `VPS_MCP_HOST` | `127.0.0.1` | Bind address (keep loopback behind Cloudflare Tunnel / reverse proxy) |
| `VPS_MCP_PORT` | `8790` | Listen port |
| `VPS_MCP_PUBLIC_URL` | `http://127.0.0.1:8790` | External HTTPS URL (e.g. `https://mcp.example.com`) |
| `VPS_MCP_DATA_DIR` | `./.data` | SQLite DBs, job logs, worktrees, staging, tmp (never uses `/tmp`) |
| `VPS_MCP_TARGETS` | `./targets.json` | Target VPS allowlist JSON (defaults to `local` only if absent) |
| `VPS_MCP_AUTH_MODE` | `oauth` | `oauth` (required for public exposure) or `none` (local dev only) |
| `VPS_MCP_ADMIN_SECRET` | *(required in oauth mode)* | Passphrase (>=12 chars) for `/oauth/authorize` consent page |
| `VPS_MCP_ACCESS_TTL_SEC` | `604800` (7 days) | Access token TTL in seconds (clamped `60`–`2592000`) |
| `VPS_MCP_REFRESH_TTL_SEC` | `7776000` (90 days) | Refresh token TTL in seconds (clamped `3600`–`31536000`) |
| `VPS_MCP_REFRESH_GRACE_SEC` | `30` | Grace window (s) for concurrent refresh retries before replay revocation |
| `VPS_MCP_OAUTH_CLIENT_ID` | *(optional)* | Pre-seeded static OAuth client ID (DCR is enabled at `/oauth/register`) |
| `VPS_MCP_OAUTH_CLIENT_SECRET` | *(optional)* | Secret for static OAuth client |
| `VPS_MCP_OAUTH_REDIRECT_URIS` | *(empty)* | Comma-separated allowed redirect URIs for static OAuth client |
| `VPS_MCP_DISABLE_DCR` | `false` | Disable `/oauth/register` dynamic client registration |
| `VPS_MCP_EXTRA_REDIRECT_ORIGINS` | *(empty)* | Extra allowed OAuth redirect origins (e.g. `http://localhost:6274`) |
| `VPS_MCP_RCLONE_REMOTE` | `gdrive` | `rclone` remote name |
| `VPS_MCP_DRIVE_ROOT` | `vps-bridge` | Scoped root folder inside Google Drive remote |
| `VPS_MCP_ALLOW_UNSCOPED_DRIVE` | `false` | Allow direct `gdrive:...` paths outside `VPS_MCP_DRIVE_ROOT` |
| `VPS_MCP_RCLONE_IPV4` | `true` | Pass `--bind 0.0.0.0` to local `rclone` (prevents blackholed IPv6 timeouts) |
| `VPS_MCP_SINGLE_TOOL` | `false` | Expose only `codemode` instead of `codemode_read` + `codemode` |
| `VPS_MCP_SCRIPT_TIMEOUT_MS` | `18000` | Default script timeout in ms (max `20000`) |
| `VPS_MCP_MAX_OUTPUT_CHARS` | `24000` | Max inline output chars before spilling full output to disk |
| `VPS_MCP_PASEO_ENDPOINT` | `127.0.0.1:6767` | Local Paseo daemon endpoint for `vps.pi` sessions |
| `VPS_MCP_PASEO_HOME` | `~/.paseo` | Paseo home directory (reads `local-credential` live) |

### Target Allowlist (`targets.json`)

```json
{
  "targets": [
    {
      "name": "local",
      "kind": "local",
      "defaultCwd": "/root/code",
      "maxJobs": 16,
      "heavyBuildCmd": "/usr/local/bin/heavy-build",
      "hasRclone": true
    },
    {
      "name": "gpu-1",
      "kind": "ssh",
      "sshHost": "gpu-1",
      "defaultCwd": "/root/work",
      "maxJobs": 8,
      "hasRclone": false
    }
  ]
}
```

To add a remote VPS:
1. Copy the Hub's SSH public key to the remote node's `~/.ssh/authorized_keys` and define a `Host` alias in `~/.ssh/config`.
2. Prime `known_hosts` once so non-interactive SSH (`BatchMode=yes`) succeeds:
   ```bash
   ssh -o BatchMode=yes gpu-1 hostname
   ```
3. Add the node to `targets.json` and restart `vps-mcp.service`. If `hasRclone` is `false`, Drive transfers automatically relay through the Hub.

## Production Deployment (systemd + Cloudflare Tunnel + Gemini Web)

### 1. Install Binary & Environment File

```bash
bun install --frozen-lockfile && bun run build
install -d -m 700 /opt/vps-mcp /opt/vps-mcp/data
install -m 755 dist/vps-mcp /opt/vps-mcp/vps-mcp
cp targets.example.json /opt/vps-mcp/targets.json

cat <<'EOF' > /etc/vps-mcp.env
VPS_MCP_HOST=127.0.0.1
VPS_MCP_PORT=8790
VPS_MCP_PUBLIC_URL=https://mcp.example.com
VPS_MCP_DATA_DIR=/opt/vps-mcp/data
VPS_MCP_TARGETS=/opt/vps-mcp/targets.json
VPS_MCP_AUTH_MODE=oauth
VPS_MCP_ADMIN_SECRET=replace-with-30-char-random-secret
VPS_MCP_ACCESS_TTL_SEC=604800
VPS_MCP_RCLONE_REMOTE=gdrive
VPS_MCP_DRIVE_ROOT=vps-bridge
TMPDIR=/opt/vps-mcp/data/tmp
SQLITE_TMPDIR=/opt/vps-mcp/data/tmp
EOF
chmod 600 /etc/vps-mcp.env
```

Initialize the Google Drive bridge directory once:
```bash
rclone --bind 0.0.0.0 mkdir gdrive:vps-bridge
```

### 2. systemd Unit (`/etc/systemd/system/vps-mcp.service`)

```ini
[Unit]
Description=vps-mcp Code Mode MCP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/vps-mcp
EnvironmentFile=/etc/vps-mcp.env
ExecStart=/opt/vps-mcp/vps-mcp
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
UMask=0077

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now vps-mcp.service
curl -fsS http://127.0.0.1:8790/health
```

### 3. Cloudflare Tunnel & WAF Rules

1. In **Cloudflare Zero Trust → Networks → Tunnels**, add a Public Hostname:
   - Hostname: `mcp.example.com`
   - Service: `http://127.0.0.1:8790`
2. **Do NOT put interactive Cloudflare Access** in front of `mcp.example.com` — Google's backend calls `POST /mcp` and `POST /oauth/token` without browser cookies and will be blocked by login redirects. Authentication is handled by the built-in OAuth 2.1 server.
3. In **Cloudflare Dashboard → Security → Security Rules (WAF)**, add a Custom Rule for `Hostname equals mcp.example.com` with Action **Skip** for **All managed rules** and **All Super Bot Fight Mode rules** (so code/shell payloads in Code Mode are not false-flagged as attacks).

### 4. Connect Gemini Web

1. Verify public endpoints:
   ```bash
   curl -fsS https://mcp.example.com/health
   curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
   ```
2. In Gemini Web → Custom MCP / Connected Apps, enter:
   ```text
   https://mcp.example.com/mcp
   ```
3. Choose OAuth (automatic discovery + DCR). On the consent page, paste `VPS_MCP_ADMIN_SECRET` from `/etc/vps-mcp.env` and click **Approve Access**.

## Google Drive Transfer Best Practice

Google Drive rate-limits per-file creation (~2–3 files/sec). **Never upload a directory or hundreds of small files individually.** Always compress into a single archive first (prefer `zstd`, fallback `gzip`):

```bash
# Pack before push
tar --zstd -cf /path/to/bundle.tar.zst -C /path/to/dir .
# Upload via vps.drive.push("local", "/path/to/bundle.tar.zst", "runs/job1/bundle.tar.zst")
# Extract after pull on destination VPS
tar --zstd -xf /path/to/bundle.tar.zst -C /dest/dir
```
