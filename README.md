# vps-mcp

Single-binary Bun MCP server exposing **one unified Code Mode tool (`codemode`)** for controlling one or many Linux VPS nodes, detached background jobs, host-native Paseo Pi coding subagents (`vps.pi`), and Google Drive transfers from **Gemini Web (Connected Apps)** or any MCP Streamable HTTP client.

## 1. Autonomous Deployment Playbook (For AI Coding Agents)

If a user hands this repository to you (an AI coding agent) and asks you to deploy `vps-mcp`, execute this 4-phase protocol without guessing:

1. **Collect irreducible inputs once**:
   - Ask the user only for:
     1. Public HTTPS URL routed to this Hub VPS (e.g. `https://mcp.example.com`).
     2. Optional remote SSH targets to register in `/opt/vps-mcp/targets.json` (default: local Hub VPS only).
     3. Optional `rclone` remote name if Google Drive transfers (`vps.drive.*`) are desired (default: `gdrive`), and whether a local Paseo daemon (`127.0.0.1:6767`) is used for `vps.pi.*`.
   - Generate `VPS_MCP_ADMIN_SECRET` yourself via `openssl rand -base64 32` (>= 12 chars required in `oauth` mode).
2. **Run host pre-flight checks before building**:
   - Check free space and `/tmp` mount type via `df -h / /tmp`. Many Linux VPS images mount `/tmp` as an in-RAM `tmpfs`: **never** compile or place SQLite/job files in `/tmp`. Always point `TMPDIR` and `SQLITE_TMPDIR` to a disk path (`./.tmp` during build, `/opt/vps-mcp/data/tmp` in production).
   - Capture the full interactive login `PATH` (`bash -lc 'echo "$PATH"'`) before writing `/etc/systemd/system/vps-mcp.service`. `systemd` units default to `/usr/bin:/bin`, which lacks user-installed CLIs (`bun`, `node`, `fnm`/`nvm`, `pnpm`, `cargo`, `go`, `uv`, `rg`, `pi`).
   - On shared or <=16 GiB RAM VPS nodes, serialize AOT compilation through `/usr/local/bin/heavy-build` (Section 3.1) so concurrent heavy builds never OOM the host.
3. **Build, install, and verify deterministically**:
   - Follow **Section 3** end-to-end: compile `dist/vps-mcp`, install to `/opt/vps-mcp/vps-mcp`, write `/etc/vps-mcp.env` (`chmod 600`) and `/etc/systemd/system/vps-mcp.service`, start the service, and delete regenerable `./.tmp` and `./dist` directories once installed.
   - Verify local health, public health, OAuth metadata, and Bearer auth challenge:
     ```bash
     curl -fsS http://127.0.0.1:8790/health
     curl -fsS https://mcp.example.com/health
     curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
     curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.example.com/mcp   # expects 401
     ```
4. **Hand off to the user**:
   - Output the MCP URL (`https://mcp.example.com/mcp`), `VPS_MCP_ADMIN_SECRET`, the Cloudflare WAF Skip rule check (**Section 3.4**), and the 3-step **Gemini Web setup** (**Section 4**: OAuth connect → switch Connected App permission to **Always allow / 始终允许** → activate via the **`@vps` autocomplete chip**).

## 2. Architecture & Why Single-Tool `codemode`

- **One unified `codemode` tool (no `codemode_read` split)**:
  Splitting read vs. write into two MCP tools duplicates schemas in model context, adds extra round-trips whenever an inspection transitions into an edit or `jobs.wait`, and still prompts for confirmation unless client tool permissions are configured. Exposing a single `codemode` tool annotated with `readOnlyHint: true` and `destructiveHint: false` (while keeping `idempotentHint: false` against automatic timeout retries) paired with Gemini Connected Apps' **"Always allow / 始终允许"** setting delivers zero-popup, single-RTT multi-VPS reads, edits, and subagent calls without hitting Gemini's mandatory write-action confirmation gate.
- **Isolated QuickJS-WASI sandbox per call**:
  Every `codemode` call creates a fresh QuickJS-WASI VM (64 MiB memory cap, 512 KiB stack cap, <=20s script deadline, max 96 host calls / 24 concurrent in-flight). Internal `__host*` bridge functions are captured inside a bootstrap closure and deleted from `globalThis` before user JavaScript runs.
- **Detached job supervisor (`bun:sqlite` + `setsid`)**:
  Long builds, tests, and servers run via `t.spawn(...)` in detached `setsid` process groups with disk-backed `output.log` and atomic `exit` status files—surviving HTTP disconnects and (when `vps-mcp.service` sets `KillMode=process`, Section 3.3) `vps-mcp` restarts, while remaining cancellable via `vps.jobs.cancel(id)` (`kill -TERM -<pgid>`). `vps.jobs.wait(ids, { timeoutSec, untilPattern })` polls in bounded <=20s slices and wakes immediately when a daemon logs a readiness regex (`untilPattern`) or exits.
- **Host-native zero-sandbox Paseo Pi subagents (`vps.pi.*`)**:
  Connects to the local Hub Paseo daemon (`127.0.0.1:6767`), runs Pi directly on the host inheriting `~/.pi/agent` with zero container/tool sandbox, stays live-visible in Paseo Web/Desktop UI, and tracks session ownership (`managedAutoApproveIds`): only sessions spawned, messaged, or configured (`autoApprove !== false`) via `vps.pi` auto-approve non-`question` tool gates—external Paseo sessions inspected via `list`/`status`/`wait` are never mutated.
- **Stateless POST-only JSON Streamable HTTP + Built-in OAuth 2.1**:
  Stateless JSON responses prevent broken session IDs across daemon restarts and avoid Cloudflare Tunnel's ~100s SSE idle timeout. Built-in SQLite OAuth 2.1 supports DCR (`/oauth/register`), `S256` PKCE, **7-day access tokens**, **90-day rotating refresh tokens**, and a **30-second concurrent refresh grace window**.
- **Agentless multi-VPS SSH & Google Drive (`rclone`)**:
  Remote nodes need only key-based SSH (no remote daemon); offline nodes report `online: false` without blocking startup. `vps.drive.*` transfers directly on targets with `rclone` or relays automatically through the Hub.

## 3. Production Deployment (`systemd` + Cloudflare Tunnel)

### 3.1 Toolchain, Build Serialization & Two-Stage Single-Binary Compile

Install Bun (>= 1.3 / 1.4) if not already installed:

```bash
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"
```

*(Recommended on <=16 GiB RAM or shared VPS hosts)* Install `/usr/local/bin/heavy-build` to serialize heavy compilations via `flock -o` (`--close`, preventing background compiler daemons like `sccache` from inheriting the lock FD, plus `HEAVY_BUILD_ACTIVE` re-entrancy bypass so nested calls never self-deadlock), enforce >=20 GiB free on `/`, and keep `TMPDIR` off `/tmp`:

```bash
cat <<'EOF' > /usr/local/bin/heavy-build
#!/usr/bin/env bash
set -euo pipefail
[[ $# -gt 0 ]] || { echo "Usage: heavy-build [--] <command> [args...]" >&2; exit 2; }
[[ "$1" == "--" ]] && { shift; [[ $# -gt 0 ]] || exit 2; }
LOCK_FILE="${HEAVY_BUILD_LOCK:-/var/lock/heavy-build.lock}"
MIN_FREE_GB="${HEAVY_BUILD_MIN_FREE_GB:-20}"
DEFAULT_TMP="/var/tmp/heavy-build-tmp"
avail_gb="$(df -BG --output=avail / | awk 'NR==2 { gsub(/G/, "", $1); print $1 }')"
if [[ -z "$avail_gb" || "$avail_gb" -lt "$MIN_FREE_GB" ]]; then
  echo "[heavy-build] ERROR: / has only ${avail_gb:-?}G free (< ${MIN_FREE_GB}G)." >&2
  exit 1
fi
if [[ -z "${TMPDIR:-}" || "$TMPDIR" == "/tmp" || "$TMPDIR" == /tmp/* ]]; then
  mkdir -p "$DEFAULT_TMP"
  export TMPDIR="$DEFAULT_TMP"
fi
if [[ "${HEAVY_BUILD_ACTIVE:-}" == "1" ]]; then
  exec "$@"
fi
export HEAVY_BUILD_ACTIVE=1
mkdir -p "$(dirname "$LOCK_FILE")"
exec flock -o "$LOCK_FILE" "$@"
EOF
chmod 755 /usr/local/bin/heavy-build
```

Install dependencies, run typecheck & tests, and compile the single AOT executable (embeds `quickjs.wasm`):

```bash
bun install --frozen-lockfile
mkdir -p ./.tmp
TMPDIR=./.tmp bun run typecheck
TMPDIR=./.tmp bun test
/usr/local/bin/heavy-build bun run build
```

> **Why `bun run build` runs in two stages (and target architecture note)**: `package.json` pre-bundles `@getpaseo/client` into `./.tmp/paseo-client.mjs` before running `bun build --compile --target=bun-linux-x64 --define __PASEO_PREBUNDLED__=true`. Compiling `@getpaseo/client`'s circular Zod v4 schemas directly inside a single `bun build --compile` invocation hits a Bun v1.4.x `_custom` TDZ hoisting crash; pre-bundling avoids it cleanly. *(On ARM64 / `aarch64` Linux hosts, change `--target=bun-linux-x64` in `package.json` to `--target=bun-linux-arm64` before building.)*

### 3.2 Install Binary, `/etc/vps-mcp.env` & `targets.json`

```bash
install -d -m 700 /opt/vps-mcp /opt/vps-mcp/data /opt/vps-mcp/data/tmp
install -m 755 dist/vps-mcp /opt/vps-mcp/vps-mcp
cp targets.example.json /opt/vps-mcp/targets.json
rm -rf ./.tmp ./dist

ADMIN_SECRET="$(openssl rand -base64 32)"
cat <<EOF > /etc/vps-mcp.env
VPS_MCP_HOST=127.0.0.1
VPS_MCP_PORT=8790
VPS_MCP_PUBLIC_URL=https://mcp.example.com
VPS_MCP_DATA_DIR=/opt/vps-mcp/data
VPS_MCP_TARGETS=/opt/vps-mcp/targets.json
VPS_MCP_AUTH_MODE=oauth
VPS_MCP_ADMIN_SECRET=${ADMIN_SECRET}
VPS_MCP_ACCESS_TTL_SEC=604800
VPS_MCP_REFRESH_TTL_SEC=7776000
VPS_MCP_REFRESH_GRACE_SEC=30
VPS_MCP_RCLONE_REMOTE=gdrive
VPS_MCP_DRIVE_ROOT=vps-bridge
VPS_MCP_RCLONE_IPV4=true
TMPDIR=/opt/vps-mcp/data/tmp
SQLITE_TMPDIR=/opt/vps-mcp/data/tmp
EOF
chmod 600 /etc/vps-mcp.env
echo "Generated VPS_MCP_ADMIN_SECRET: ${ADMIN_SECRET}"
```

Configure `/opt/vps-mcp/targets.json` for your Hub VPS and optional remote SSH nodes:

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

To onboard a remote SSH node:
1. Copy the Hub's SSH public key to the remote node's `~/.ssh/authorized_keys` and define a `Host gpu-1` alias in `~/.ssh/config`.
2. Prime `known_hosts` once so non-interactive `BatchMode=yes` succeeds: `ssh -o BatchMode=yes gpu-1 hostname`.
3. Restart `vps-mcp.service`. Keep `VPS_MCP_DATA_DIR` short (e.g. `/opt/vps-mcp/data`) so OpenSSH ControlMaster sockets (`<dataDir>/ctl/s-<12hex>`, plus up to 17 bytes appended by OpenSSH during atomic mux socket creation) stay well below the Linux `AF_UNIX` 108-byte `sun_path` limit.

### 3.3 `systemd` Service (`/etc/systemd/system/vps-mcp.service`)

**Critical**: `systemd` starts units with a minimal `PATH` (`/usr/bin:/bin`). Capture your interactive login shell `PATH` so `t.exec()`, `t.spawn()`, and developer toolchains (`bun`, `node`, `fnm`/`nvm`, `pnpm`, `cargo`, `go`, `uv`, `rg`, `pi`) work out of the box:

```bash
HOST_PATH="$(bash -lc 'echo "$PATH"')"
cat <<EOF > /etc/systemd/system/vps-mcp.service
[Unit]
Description=vps-mcp Code Mode MCP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/vps-mcp
Environment="PATH=${HOST_PATH}"
EnvironmentFile=/etc/vps-mcp.env
ExecStart=/opt/vps-mcp/vps-mcp
KillMode=process
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now vps-mcp.service
curl -fsS http://127.0.0.1:8790/health
```

> **Why `KillMode=process` is required**: `systemd` defaults to `KillMode=control-group`, which terminates every PID inside `vps-mcp.service`'s cgroup on `systemctl restart`—even detached `setsid` background jobs started via `t.spawn(...)`. `KillMode=process` signals only the main `vps-mcp` process (`MainPID`), allowing local detached jobs to continue running across `vps-mcp` restarts and reconcile seamlessly from `jobs.sqlite` (cancel active jobs explicitly via `vps.jobs.cancel(id)` when stopping permanently).

### 3.4 Cloudflare Tunnel & Mandatory WAF / Access Rules

1. **Cloudflare Tunnel Public Hostname**:
   In **Cloudflare Zero Trust → Networks → Tunnels**, map `mcp.example.com` → `http://127.0.0.1:8790`. Keep `VPS_MCP_HOST=127.0.0.1` so port `8790` is never exposed on public network interfaces.
2. **Do NOT put interactive Cloudflare Access in front of `mcp.example.com`**:
   Google's backend sends server-to-server `POST /oauth/token` and `POST /mcp` requests without browser Access cookies. Enabling Cloudflare Access intercepts those POST calls with HTML login redirects and breaks MCP execution. Authentication is handled directly by `vps-mcp`'s built-in OAuth 2.1 server.
3. **Create a Cloudflare WAF Custom Skip Rule (Mandatory)**:
   Because `codemode` requests carry raw JavaScript, shell commands, regexes, and SQL queries inside JSON arguments, Cloudflare Managed WAF and Bot Fight Mode will otherwise false-block tool calls with HTTP `403`.
   - Navigate to **Cloudflare Dashboard → Security → Security Rules (WAF) → Create rule (Custom rules)**:
   - **When incoming requests match**: `Hostname` `equals` `mcp.example.com`
   - **Then take action**: **Skip** → select **All remaining custom rules**, **All managed rules**, and **All Super Bot Fight Mode rules**.

## 4. Connect to Gemini Web & Set "Always Allow (始终允许)"

### 4.1 Add Custom MCP Connector (OAuth 2.1)

1. Verify public HTTPS health and OAuth discovery endpoints:
   ```bash
   curl -fsS https://mcp.example.com/health
   curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
   ```
2. In **Gemini Web**, open **Settings & help (左下角齿轮「设置与帮助」)** → **Connected Apps (已连接的应用)** (or Custom MCP), and enter:
   ```text
   https://mcp.example.com/mcp
   ```
3. Choose OAuth (automatic discovery + Dynamic Client Registration). On the `https://mcp.example.com/oauth/authorize` consent screen, paste `VPS_MCP_ADMIN_SECRET` from `/etc/vps-mcp.env` and click **Approve Access**.

### 4.2 Set Tool Permission to "Always allow / 始终允许" (Critical)

Gemini defaults newly added custom MCP connectors to **"Ask every time / 每次询问"**. Because `vps-mcp` unifies file reads, `AGENTS.md` lookups, job status polling, and edits into the single `codemode` tool, leaving the default setting forces manual confirmation cards on every read or poll step.

Change the connector permission to **Always allow / 始终允许** once right after connecting:

1. In **Gemini Web**, click **Settings & help (设置与帮助)** in the bottom-left corner → **Connected Apps (已连接的应用)** *(or click the **Tools / Extensions** icon in the chat input bar → **Manage connected apps / 管理已连接的应用**)*.
2. Find your **`vps`** connector card and click into its settings / details page.
3. Under **Tool permissions / Action permissions (操作权限 / 工具权限)** (or next to `codemode`), switch the setting from **"Ask every time (每次询问)"** to **"Always allow (始终允许)"**.

### 4.3 Activate via the `@vps` Autocomplete Chip in Conversations

Name the connector `vps` when adding it (or use `@<your-connector-name>`). On the first turn of a conversation that should operate on your VPS, type `@` in the Gemini prompt box and **click/select the `@vps` chip from the popup autocomplete list**—typing plain unlinked `@vps` text without selecting the chip may leave the third-party MCP connector unmounted for that turn.

## 5. Optional Integrations

### 5.1 Host-Native Paseo + Pi Subagents (`vps.pi.*`)

`vps.pi.*` spawns and steers host-native Pi coding subagents via a local [Paseo](https://getpaseo.com) daemon on the Hub VPS (`127.0.0.1:6767`):

- Reads `~/.paseo/local-credential` live on every connect/reconnect (no `vps-mcp` restart required after restarting `paseo.service`).
- Runs Pi with **zero container or tool sandbox**, inheriting `~/.pi/agent` providers/skills/extensions and redirecting `TMPDIR`, `SQLITE_TMPDIR`, and `PI_SUBAGENTS_TEMP_ROOT` to `<VPS_MCP_DATA_DIR>/tmp`.
- Supports atomic `git worktree` lane creation (with orphan worktree rollback if agent creation fails) and full live co-visibility in Paseo Web/Desktop UI.

To deploy Paseo + Pi from scratch on a clean Linux Hub VPS (requires Node.js >= 22):

```bash
# 1. Install Paseo CLI/daemon and Pi coding agent globally
npm install -g @getpaseo/cli @earendil-works/pi-coding-agent
which paseo pi

# 2. Configure at least one model provider in ~/.pi/agent (interactive login or API key in ~/.pi/agent/)
#    Run `pi` once in an interactive terminal if ~/.pi/agent is not yet initialized.

# 3. Create a self-contained systemd unit with your full interactive PATH (no external shell rc dependency)
HOST_PATH="$(bash -lc 'echo "$PATH"')"
PASEO_BIN="$(command -v paseo)"
cat <<EOF > /etc/systemd/system/paseo.service
[Unit]
Description=Paseo coding agent daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/root
Environment=HOME=/root
Environment="PATH=${HOST_PATH}"
ExecStart=${PASEO_BIN} daemon run --home /root/.paseo
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now paseo.service
curl -fsS http://127.0.0.1:6767/api/health
test -s /root/.paseo/local-credential && echo "Paseo local-credential ready"
```

### 5.2 Google Drive Data Plane (`rclone`)

1. Configure an `rclone` remote named `gdrive` on the Hub VPS and initialize the scoped root folder:
   ```bash
   rclone --bind 0.0.0.0 mkdir gdrive:vps-bridge
   ```
2. Keep `VPS_MCP_RCLONE_IPV4=true` (`--bind 0.0.0.0`) so `rclone` avoids broken or blackholed IPv6 routes to `googleapis.com` common on cloud VPS networks.
3. **Mandatory Single-Archive Rule**: Google Drive rate-limits file creation to ~2–3 files/sec. **Never upload directories or batches of small files one-by-one.** Always pack into a single archive (`tar --zstd -cf`, fallback `tar -czf`), push/pull once, then extract:
   ```bash
   tar --zstd -cf /opt/vps-mcp/data/tmp/bundle.tar.zst -C /path/to/dir .
   # vps.drive.push("local", "/opt/vps-mcp/data/tmp/bundle.tar.zst", "runs/job-1/bundle.tar.zst")
   ```

## 6. Operational Lessons, Troubleshooting & In-Band Self-Upgrade

### In-Band Self-Upgrade (Updating `vps-mcp` from Inside an Active `codemode` Call)

When an AI agent connected *through* `vps-mcp` compiles and upgrades `/opt/vps-mcp/vps-mcp` itself:
1. Never `cp` directly over `/opt/vps-mcp/vps-mcp` while running—Linux rejects overwriting an active executable inode with `ETXTBSY (Text file busy)`. Stage to `.new` and atomically `mv -f`.
2. Never run `systemctl restart vps-mcp.service` synchronously inside `t.exec()`—killing the daemon mid-call aborts the in-flight HTTP response. Instead, schedule a delayed restart via `systemd-run --on-active=2s` as the **final command right before returning**, giving the current HTTP response a best-effort 2-second grace window to return before `systemd` initiates the restart (this is a timing heuristic, not a hard delivery guarantee under heavy network/host stalls).
3. Note the exact restart boundary: `systemctl restart` stops the old process and rebinds `127.0.0.1:8790` (creating a brief unavailability window during stop/start—avoid running parallel `codemode` requests during the restart, and poll `/health` before the next call). Because transport is stateless POST-only JSON, OAuth tokens live in `oauth.sqlite`, and `vps-mcp.service` uses `KillMode=process`, client auth sessions and detached `t.spawn` jobs persist across the restart:

```bash
# Step 1: Build & stage binary (run via heavy-build detached job first, then swap atomically)
install -m 755 dist/vps-mcp /opt/vps-mcp/vps-mcp.new
mv -f /opt/vps-mcp/vps-mcp.new /opt/vps-mcp/vps-mcp
rm -rf ./.tmp ./dist

# Step 2: Schedule restart as the LAST command of the codemode call and return immediately
systemd-run --on-active=2s --unit=vps-mcp-hotswap systemctl restart vps-mcp.service
```

### Field-Tested Troubleshooting Guide

| Symptom | Root Cause | Fix |
| --- | --- | --- |
| `spawn pi ENOENT` when calling `vps.pi.spawn` | Node/Bun `libuv` raises `spawn <cmd> ENOENT` **both** when `pi` is missing from `paseo.service`'s `PATH` **and** when `chdir` fails because a Paseo project/workspace points to a deleted directory or removed git worktree. | 1. Ensure `paseo.service` sets full `Environment="PATH=..."` containing `pi` (`which pi`). 2. Check `~/.paseo/daemon.log`, run `paseo project ls` & `paseo workspace ls`, and remove stale entries pointing to missing paths (`paseo project delete <projectId>`, `paseo workspace archive <workspaceId>`, `paseo delete <agentId>`). |
| `bun` / `cargo` / `rg` / `pnpm` `command not found` in `t.exec()` | `systemd` units default to `/usr/bin:/bin` unless `PATH` is explicitly configured. | Inject interactive login `Environment="PATH=..."` in `/etc/systemd/system/vps-mcp.service` (Section 3.3), then `systemctl daemon-reload && systemctl restart vps-mcp.service`. |
| Cloudflare HTTP `403` on `codemode` calls with JS/Bash/SQL | Cloudflare Managed WAF or Super Bot Fight Mode flags code inside JSON arguments as an exploit payload. | Add a Cloudflare WAF Custom **Skip** Rule for `Hostname equals mcp.example.com` skipping All Managed Rules & Super Bot Fight Mode (Section 3.4). |
| OAuth consent submit blocked in browser or `POST /mcp` returns HTML login | Either Cloudflare Access is enabled on the hostname, or a proxy added a restrictive `form-action` CSP header blocking Google's multi-hop `302` OAuth callback redirect chain (`google.com` → `googleusercontent.com`). | Disable Cloudflare Access on `mcp.example.com`, and never inject `Content-Security-Policy: form-action` on `/oauth/authorize` (`vps-mcp` omits `form-action` intentionally). |
| Unexpected OAuth logout during parallel tool calls | Cloud MCP clients sometimes fire concurrent refresh-token requests; naive single-use rotation treats the duplicate retry as replay and revokes the newly issued token family. | Keep `VPS_MCP_REFRESH_GRACE_SEC=30` (default): duplicate refresh retries arriving within 30s of rotation return `invalid_grant` **without** revoking the newly rotated token family, whereas delayed replays outside the grace window revoke all active tokens for that client. |
| `heavy-build` hangs waiting on `/var/lock/heavy-build.lock` with no active compiler | Either a background compiler daemon (`sccache`, Gradle) inherited an unclosed lock FD (`exec 9>lock`), or a script invoked `heavy-build` recursively inside `heavy-build`. | Use `exec flock -o "$LOCK_FILE" "$@"` (`--close`) plus `HEAVY_BUILD_ACTIVE=1` re-entrancy guard in `/usr/local/bin/heavy-build` (Section 3.1); check `lsof /var/lock/heavy-build.lock`. |
| VPS RAM spikes during builds, SQLite operations, or Pi subagent runs | `/tmp` is mounted as a RAM-backed `tmpfs` and child tools wrote temporary artifacts to `/tmp`. | Keep `TMPDIR=/opt/vps-mcp/data/tmp` and `SQLITE_TMPDIR=/opt/vps-mcp/data/tmp` in `/etc/vps-mcp.env` (`vps-mcp` also sets `PI_SUBAGENTS_TEMP_ROOT` under `<dataDir>/tmp`). |
| Local CLI rules in `AGENTS.md` (`// @options:`, `/fold`, `/goal`) confuse remote MCP models | Host `AGENTS.md` targets a local CLI harness rather than remote MCP Code Mode. | Inspect `AGENTS.md` via `t.agents(cwd)` (which attaches `runtime: "vps-mcp"` + `harnessNote`) and wrap local-CLI-only blocks in `<!-- vps-mcp:ignore-start -->...<!-- vps-mcp:ignore-end -->`. |

## 7. Configuration & `codemode` API Reference

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `VPS_MCP_HOST` | `127.0.0.1` | Bind address (keep loopback behind Cloudflare Tunnel / reverse proxy) |
| `VPS_MCP_PORT` | `8790` | Listen port |
| `VPS_MCP_PUBLIC_URL` | `http://127.0.0.1:8790` | External HTTPS origin (e.g. `https://mcp.example.com`, no trailing slash) |
| `VPS_MCP_DATA_DIR` | `./.data` | Disk directory for SQLite DBs, `jobs/`, `worktrees/`, `outputs/`, `staging/`, `ctl/` (SSH ControlMaster sockets), and `tmp/` |
| `VPS_MCP_TARGETS` | `./targets.json` | Target VPS allowlist JSON (defaults to `local` target if absent) |
| `VPS_MCP_AUTH_MODE` | `oauth` | `oauth` (required for public exposure) or `none` (loopback Host/Origin enforced) |
| `VPS_MCP_ADMIN_SECRET` | *(required in oauth mode)* | Admin passphrase (>= 12 chars) entered on `/oauth/authorize` consent screen |
| `VPS_MCP_ACCESS_TTL_SEC` | `604800` (7 days) | Access token TTL in seconds (clamped `60`–`2592000`) |
| `VPS_MCP_REFRESH_TTL_SEC` | `7776000` (90 days) | Rotating refresh token TTL in seconds (clamped `3600`–`31536000`) |
| `VPS_MCP_REFRESH_GRACE_SEC` | `30` | Grace window in seconds for concurrent refresh retries before replay revocation |
| `VPS_MCP_OAUTH_CLIENT_ID` | *(optional)* | Pre-seeded static OAuth client ID (DCR is enabled at `/oauth/register`) |
| `VPS_MCP_OAUTH_CLIENT_SECRET` | *(optional)* | Secret for pre-seeded static OAuth client |
| `VPS_MCP_OAUTH_REDIRECT_URIS` | *(empty)* | Comma-separated allowed redirect URIs for static OAuth client |
| `VPS_MCP_DISABLE_DCR` | `false` | Disable `/oauth/register` dynamic client registration |
| `VPS_MCP_EXTRA_REDIRECT_ORIGINS` | *(empty)* | Comma-separated extra allowed OAuth redirect origins (e.g. `http://localhost:6274`) |
| `VPS_MCP_RCLONE_REMOTE` | `gdrive` | `rclone` remote name |
| `VPS_MCP_DRIVE_ROOT` | `vps-bridge` | Scoped root directory inside Google Drive remote |
| `VPS_MCP_ALLOW_UNSCOPED_DRIVE` | `false` | Allow explicit `<remote>:...` paths outside `VPS_MCP_DRIVE_ROOT` |
| `VPS_MCP_RCLONE_IPV4` | `true` | Pass `--bind 0.0.0.0` to local `rclone` to avoid broken IPv6 routes |
| `VPS_MCP_SCRIPT_TIMEOUT_MS` | `18000` | Default QuickJS script timeout in ms (clamped `1000`–`20000`) |
| `VPS_MCP_MAX_OUTPUT_CHARS` | `24000` | Max inline output chars before spilling full output to `<dataDir>/outputs/` |
| `VPS_MCP_PASEO_ENDPOINT` | `127.0.0.1:6767` | Local Paseo daemon endpoint for `vps.pi.*` |
| `VPS_MCP_PASEO_HOME` | `~/.paseo` | Paseo home directory (reads `local-credential` live on connect) |
| `VPS_MCP_PASEO_PASSWORD` | *(optional)* | Explicit Paseo daemon password override (falls back to `PASEO_PASSWORD` or `local-credential`) |

### `codemode` JavaScript API Overview

Pass a raw async JavaScript function body (no Markdown code fences) to `codemode` using the frozen global `vps`:

- **Targets & Host Context**:
  - `await vps.targets()` — probe all configured targets (`online`, `hostname`, `loadAvg`, `hasRclone`).
  - `const t = vps.target(name = "local")`
  - `await t.agents(cwd?)`, `await t.skills(cwd?)`, `await t.skill(name, relPath?, cwd?)`
- **Files, Images & Search**:
  - `await t.read(path, { offset?, limit?, cwd? })` (1-based line `offset`/`limit`)
  - `await t.image(path, { cwd? })` (attaches PNG/JPEG/WebP/GIF <= 5 MiB, up to 4/call, as native MCP image blocks)
  - `await t.grep(pattern, path?, { cwd?, maxLines? })`, `await t.find(glob, path?, { cwd?, maxResults? })`
  - `await t.write(path, content, { cwd? })`, `await t.edit(path, [{ oldText, newText }], { cwd? })`
- **Short Commands, Detached Jobs & Git Worktrees**:
  - `await t.exec(cmd, { cwd?, timeoutSec?, heavy?, env? })` (resolves `{ exitCode, stdout, stderr, timedOut, durationMs }`, never throws on non-zero exit code)
  - `await t.spawn(cmd, { cwd?, worktree?: { repo, lane, baseRef? }, key?, heavy? })`
  - `await t.worktree.ensure(repo, lane, baseRef?)`, `await t.worktree.remove(repo, lane)`
  - `await vps.jobs.list(opts?)`, `await vps.jobs.wait(ids, { mode?, timeoutSec?, tailLines?, untilPattern? })`, `await vps.jobs.logs(id, { offset?, limit? })` (byte `offset`/`limit`), `await vps.jobs.cancel(id, { removeWorktree? })`
- **Google Drive (`rclone`)**:
  - `await vps.drive.ls(remotePath?)`, `await vps.drive.readText(remotePath, { maxBytes? })`
  - `await vps.drive.push(target, localPath, remotePath)`, `await vps.drive.pull(target, remotePath, localPath)`, `await vps.drive.publishManifest(runId, payload)`
- **Host-Native Paseo Pi Subagents (Local Hub Only)**:
  - `await vps.pi.models({ cwd?, target?, refresh? })`, `await vps.pi.list(opts?)`, `await vps.pi.status(id, opts?)`, `await vps.pi.wait(ids, opts?)`, `await vps.pi.subagent(id, subagentId, opts?)`
  - `await vps.pi.spawn(opts)`, `await vps.pi.send(id, prompt, opts?)`, `await vps.pi.steer(id, prompt, opts?)`, `await vps.pi.followUp(id, prompt, opts?)`, `await vps.pi.configure(id, patch)`, `await vps.pi.permit(id, opts)`, `await vps.pi.stop(id, { archive?, delete? })`

## 8. Local Development

```bash
bun install
cp targets.example.json targets.json
VPS_MCP_AUTH_MODE=none bun run dev
```
