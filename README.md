# [agent-fleet](https://github.com/Yikai-Liao/agent-fleet)

Unified pure-Bun JSON-RPC 2.0 execution and Fleet control plane for local and edge nodes.

Formerly `vps-mcp`. The rename affects the repository and package only. Keep the existing
`vps-mcp` MCP server name, `vps-mcp.service`, `/opt/vps-mcp`, `/etc/vps-mcp.env`,
configuration keys, environment variables, tool names and release filenames.

## Architecture

- **Hub data plane (`src/server.ts`)**: MCP `codemode` on `POST /mcp` and native operations on `POST /v1/operations` share OAuth bearer verification and the same schema/handlers (`src/operations.ts`). The Hub runs trusted JS in a Bun worker. Native Pi keeps its own Code Mode runtime. The RPC hub routes to Unix sockets, WebSocket edges and SSH peers. Paseo supplies provider discovery, dedicated agent sessions and observation.
- **Fleet control plane (`src/enroll.ts`, `src/llm-guard.ts`)**: Decoupled enrollment, per-node atomic JSON manifests (`<dataDir>/nodes/<nodeId>.json`), server-rendered `/fleet` admin page, and `:18317` strict allowlist LLM Guard proxy.
- **Precompiled Bun AOT executor (`src/agent.ts`, `src/agent-fs.ts`, `src/agent-jobs.ts`)**: Single standalone `bun compile --trim` binary serving `--socket` (Hub local Unix socket), `--hub` / `FLEET_UPLINKS` (Edge multi-uplink outbound WebSocket), detached process-group jobs, and `--supervise` fallback.
- **Edge installer (`scripts/enroll.sh`)**: Zero-sudo POSIX `sh` script configuring `0600` credentials under `$HOME/.config/vps-fleet/`, non-destructive Codex `[model_providers.fleet]` block, and OS user service.

## Use Code Mode

**Trusted clients only.** A Hub script has the full privileges of the service account, including file and network access. A worker deadline is not a sandbox and does not cancel work already dispatched. Keep the service on loopback or behind authenticated HTTPS. `VPS_MCP_AUTH_MODE=none` is only for isolated loopback use. Keep the Hub data directory private on local disk; it contains receipts, agent results and OAuth data. Use the same Hub and data directory for recovery, not a different replica.

- **Antigravity CLI**: `agy mcp add --type http fleet https://hub.example/mcp` and authenticate with the Hub. By default the only MCP tool is `codemode`.
- **Gemini app**: where custom MCP apps are [available for the account](https://support.google.com/gemini/answer/17209137), configure the public HTTPS `/mcp` URL and [OAuth](https://developers.google.com/connected-apps/mcp/oauth). Check the exact client redirect, issuer, consent, tool listing and a read-only call before enabling writes. A private hostname or a local Pi token is not an OAuth setup. This route has not been verified with a live Gemini account.
- **Pi**: use the companion extension from `pi-kit` with `PI_VPS_URL=https://hub.example` and `PI_VPS_TOKEN` set to a bearer access token. A native client posts JSON `{ "name": "catalog" }` to `/v1/operations` for schema version 1, then `{ "name": "hosts", "input": {} }` etc. No second evaluator or second MCP Code Mode tool in Pi.

### Optional shared memory on the same `POST /mcp`

Set `VPS_MCP_MEMORY_FILE=/etc/vps-mcp/memory.json` on each Hub replica and restart.
Use a regular file with mode **0600**, readable by the service user. Example structure
(replace all placeholders; keep credentials out of environment variables and source control):

```json
{
  "url": "https://nas.example:18796/mcp",
  "caFile": "/etc/vps-mcp/nas-ca.pem",
  "token": "<dedicated agent-kit memory role bearer, at least 40 characters>",
  "passphrase": "<independent random OAuth onboarding secret, at least 32 characters>"
}
```

Use the NAS certificate's DNS name or IP SAN and absolute paths. Use a private CA PEM,
not a server key. Never reuse a node token, Fleet admin secret or NAS bearer for onboarding.
Generate the passphrase from at least 32 random bytes (e.g. hex). Only isolated loopback
`VPS_MCP_AUTH_MODE=none` may omit it. Invalid configuration fails startup; removing the
setting and restarting disables memory grants and tools. Changing the passphrase alone
does not revoke existing tokens; revoke them separately before re-enabling access.

- Fleet OAuth (including existing tokens) and trusted loopback get `codemode` plus
  `memory_search`, `memory_get`, `memory_put`. Fleet scripts can read service credentials.
- For a memory-only client, connect to the **same** HTTPS `/mcp`, use a fresh OAuth
  authorization and enter **only the memory passphrase** in the password field. Requested
  scopes do not select privileges. Check that only the three memory tools appear.
  No native operations, dashboard, task or code execution privileges are granted.
- Search by query/topics, then get the returned ID and use its current version as
  `base` for a full replacement (0 for new IDs). Never store secrets. Reuse the same
  `requestId` only to retry an identical write: an 8-second timeout may hide a success.
  Discovery is local; only individual memory calls contact the fixed NAS HTTPS endpoint.

### Code Mode usage

This replaces `vps.target(...)`, `vps.help(...)` and the positional SDK. Upgrade the Hub and agents before relying on workspace, job receipts or summaries. An old agent can still answer `hostname` but reject `job.submit`. Never retry via an unkeyed fallback.

Use the same JS body on both hosts. `return await api('vps.exec','ops')` gives focused help. `tools.vps.hosts({})` reads inventory without contacting every peer; `probe:true` checks live health. `local` always means **the Hub machine**. Batch results preserve order, including offline targets and nonzero exits.

```js
const {items} = await tools.vps.exec({targets:['edge-a','edge-b'], argv:['hostname']})
return items.map(r => [r.target, r.exit_code, r.error ?? r.stdout.trim()])
```

Hub-only JS can use Bun APIs, frozen `inputs`, `text()` and `console.log()`. Return small JSON projections. The MCP worker defaults to 30 seconds, 96 operation calls and 24 KiB of text. Larger results include a truncation notice. `tools.vps.image` attaches the image on MCP; in Pi use `image(result.image)`.

### Reuse scripts and run project checks

Set `VPS_MCP_RECIPES_FILE` to a trusted JSON file on the Hub and restart. Nothing is loaded from project directories automatically. Use physical paths (`pwd -P`), not symlink aliases. Example:

```json
{
  "gpuTargets": ["edge-a", "edge-b"],
  "scripts": {
    "versions": {"file":"/srv/fleet/versions.js", "description":"Bun versions; args.targets is a list of nodes"}
  },
  "suites": {
    "verify": {
      "description":"Run project tests against a dirty checkout",
      "source":"local", "repo":"/home/dev/code/demo", "destRepo":"/data/code/demo",
      "targets":["edge-a","edge-b"], "argv":["bun","test"]
    }
  }
}
```

The `scripts` files are JS function bodies like MCP input, not shell commands or modules. They are read once at startup (64 KiB each), run on the Hub, and cannot call another saved script. For example `/srv/fleet/versions.js`:

```js
const {items} = await tools.vps.exec({targets: inputs.targets, argv:['bun','--version']})
return items.map(r => [r.target, r.error ?? r.stdout.trim()])
```

Call `tools.ops.recipes({})` to list names, `tools.ops.script({name:'versions',args:{targets:['edge-a']}})` for `{value}` or a truncation report, and `tools.ops.gpu({})` for configured GPUs. Keep larger project logic in normal versioned TypeScript, e.g. `argv: ["bun", "scripts/verify.ts"]`.

```js
return tools.ops.check({suite:'verify', key:'demo-042', timeoutSec:12})
// If still running, even after reconnect:
// return tools.ops.collect({key:'demo-042', timeoutSec:12})
```

`check` captures one version, verifies private detached copies on the configured targets and submits independent jobs. Omit `timeoutSec` for just the launch receipt. Reusing the same key and suite returns the original receipt, not a fresh snapshot. Use a new key only for a deliberate new run. `collect` reconciles the original IDs and includes failure excerpts. Check `ok`, not just `done`. Missing evidence or a lost transport is not proof that work never started.

- Source: Linux Git checkout or linked worktree. Captures current tracked file contents (not a second staged version); explicitly list new files in suite `include`, including new staged files. Ignored additions, sensitive patterns, submodules, symlinks, binary changes and changing inputs are rejected. Review what is sent; pattern checks cannot identify every secret. Max 512 changed paths (256 explicit additions), 1 MiB of change JSON, 120 KiB compressed including base64. No stash, commit, push or fetch.
- Destination: ordinary Git clone with the exact base objects already present; `destRepo` defaults to `repo`. The separate `<destRepo>-wt/snapshot-*` borrows those objects. Keep them reachable while using it. Install dependencies within your own verification command if needed. Heavy suites require executable `heavy-build` and disk-backed job storage; each gets a private `TMPDIR`. Only set `heavy:false` for light work.
- `tools.vps.prepare` exposes capture and fanout separately. After inspecting results, `tools.vps.cleanup({target,repo,cwd,snapshot})` uses the **destination** repo, returned cwd and snapshot. Only an unchanged, idle, owned copy can be removed. Build artifacts may require manual inspection. `tools.vps.worktree` manages named Git lanes separately and never deletes their branch.
- `tools.vps.spawn({target,key,argv,heavy:true})` starts a detached command; `lookup({target,key})` recovers its ID. `wait` expiring does not stop the command. `summary({target,id})` preserves small logs and excerpts larger ones. RTK views (`filter:'pytest'`, `'cargo-test'`, `'git-log'`, `'grep'`) are opt-in; check `lossy`, `truncated` and `fallback`. Page original UTF-8 logs with `logs({target,id,offset})` until `nextOffset === -1`. No filter changes exit status.

### Agent tasks

Use `tools.vps.providers({target})` and `tools.vps.models({target,provider})` first. `agent_start({target,provider,model,cwd,prompt,key})` creates a dedicated session; `model` and `cwd` are optional. Each submission can cost money. Both Paseo host flags `tools.enabled` and `mcp.injectIntoAgents` must be explicitly `false`. The Hub never edits them, automatically grants a permission, or sends another prompt, steer or synthetic user message. A live tool in the projected timeline prevents a partial answer from being frozen as complete.

Fleet creates the agent and its dedicated workspace in the background, outside Paseo's
default lists. Hosts without background support reject new runs. For Antigravity use
`model: "gemini-helium:xhigh"` or another effort from that model's `thinkingOptions`.
A literal model ID takes priority. Omit the suffix for provider defaults. The receipt
distinguishes the requested `thinkingOptionId` from Paseo's `effectiveThinkingOptionId`.
An unconfirmed selection blocks completion rather than counting as the requested effort.

Recover by `agent_lookup({key})`, then use `agent_status({id})` and `agent_result({id})`. Inspect `blocked` rather than blindly submitting again. `agent_stop({id})` explicitly requests cancellation; check observed settlement. Disconnecting a caller is not cancellation. The Pi external-job bridge is optional and uses native completion notifications. No cloud background wake is assumed.

## Fleet dashboard

Open **`/fleet/dashboard` on the MCP hub** or follow the link from `/fleet`. The HTML and
`GET /fleet/api/dashboard` require the existing Fleet admin login. The summary contains no raw
RPC output, proxy names, subscription URLs, commands or Pi conversations. Readings refresh
every 30 seconds while visible. Manual refresh and per-connection filters work on mobile.

- Connection tests the execution agent, not ICMP or Pi. A disconnected agent is not proof
  that its machine is powered off. Missing telemetry stays unknown.
- Modern agents report Mihomo controller reachability, mode, TUN, the inferred AI group
  region when recognized, and the maximum of the latest recorded group delays. This is
  neither an active speed test nor independent confirmation of the public egress IP.
- Only for an exact legacy `method not found`, `net.audit` checks the user unit
  `vps-fleet-mihomo.service` using a fixed `systemctl show` argv. It cannot verify routing.
  Network warnings count distinct categories, not occurrences. For a laptop, set
  `FLEET_NET_PROFILE=roaming` on its agent and optional viewer to skip EasyTier absence and
  high-rate group alerts. Listener exposure and AI region warnings stay enabled.
  The TCP-only setting applies to fixed Mihomo
  tunnel listeners generated by the policy, not to every packet on the host.
- Pi counts open, unarchived Paseo Pi agents separately, including background agents on
  supported hosts. An unconfigured or unreachable Paseo is not a count of zero.

For a **single-user workstation** running an older hub, a separate optional viewer can read
`~/.config/vps-fleet/{agent.sock,peers.json,mcp-data}` without upgrading it:

```sh
mkdir -p "$HOME/code/.tmp"
TMPDIR="$HOME/code/.tmp" bun bin/fleet-dashboard.ts
# http://127.0.0.1:8792/fleet/dashboard  (override with FLEET_VIEW_PORT)
```

The viewer only serves the page and summary, does not load the admin API and binds to IPv4
loopback. It rejects foreign Hosts, cross-site browser requests and non-GETs. **Local processes
can read these counts without a password**; do not reverse proxy or forward this port. It
reads the local controller directly and can open SSH forwards for configured peers. Prefer the
admin-authenticated hub on shared hosts. No polls run while the page is closed.

## Peer migration and waiting for Pi

`VPS_MCP_PEERS_FILE` accepts `localSocket`, `endpoints`, or legacy `sshHosts` +
`remoteSocket` entries. SSH requires an existing trusted host key. The hub probes a new
forward before dispatch, and does not replay a submitted write when the connection breaks.
Inspect the original job/agent before retrying.

`tools.vps.session_wait` returns `ready` on settlement, a pending decision (`attentionIds`), or unknown
state (`unknownIds`). `done` only describes the requested any/all settlement condition, not
success. Check `agents[].status` and `lastError` even when `done` is true. Existing sessions are observed, not controlled.

```sh
TMPDIR="$HOME/code/.tmp" bun bin/vps-pi-wait.ts --target local --timeout 300 --notify AGENT_ID
```

`--timeout 0` takes one snapshot. Exit 0 means settled, 3 needs input, 1 unknown/error,
2 invalid arguments, 124 expired. `--notify` optionally uses `notify-send` without passing
conversation text. Stopping the observer does not stop the job. This does not resume a chat.

## Environment Variables

- `VPS_MCP_HOST`, `VPS_MCP_PORT`, `VPS_MCP_PUBLIC_URL`, `VPS_MCP_AUTH_MODE` (`oauth` | `none`)
- `VPS_MCP_DATA_DIR`, `VPS_AGENT_SOCKET`, `VPS_DEFAULT_CWD`, `VPS_HEAVY_BUILD_CMD`
- `VPS_MCP_ADMIN_SECRET`, `PASEO_ENDPOINT`, `VPS_MCP_RECIPES_FILE`, `VPS_MCP_PEERS_FILE`
- `FLEET_HUB_HOST`, `FLEET_HUB_PORT`, `FLEET_LLM_GUARD_PORT`, `VPS_MCP_CLIPROXY_ENDPOINT`, `CLIPROXY_MGMT_SECRET`

## Release process

Push a matching `v<package.json version>` tag only after the main workflow passes. The
Fleet binaries workflow builds with Bun 1.5.0, exercises both packaged variants, and
passes the exact files to a separate tag-only release job. Local builds are for debugging,
not release uploads. From [GitHub Releases](https://github.com/Yikai-Liao/agent-fleet/releases),
validate the downloaded `SHA256SUMS`, compare `COMMIT` with the tag,
and verify the extracted files with `BINARIES.sha256` before deploying. The signed-in
Paseo integration test remains a workstation check, not a hosted-runner dependency.

## Verification & Local Build

```sh
export TMPDIR="$HOME/code/.tmp"
mkdir -p "$TMPDIR"
bun run typecheck
bun test --timeout 30000 $(find tests -name '*.test.ts' ! -name pi-live.test.ts | sort)
# On a signed-in workstation: bun test tests/pi-live.test.ts
shellcheck scripts/{enroll,cutover,rollback,verify-release}.sh
bun run budget   # src: 6,000-line design target; 7,000 hard ceiling
bun run build
bun run build:bin
bash scripts/verify-release.sh
```

Outputs land in `dist/vps-mcp.js`, `dist/fleet-hub.js`, and AOT-trimmed `dist/fleet-agent`.
