#!/bin/bash
# Exercise the exact binaries and bundled JS, not an in-process import of the source.
set -euo pipefail
: "${TMPDIR:?Set TMPDIR to a short, disk-backed path}"
root=$(pwd)
run=$(mktemp -d "$TMPDIR/fleet.XXXXXXXX")
pids=()
cleanup() {
  if ((${#pids[@]})); then
    kill "${pids[@]}" 2>/dev/null || :
    wait || :
  fi
  rm -rf "$run"
}
trap cleanup EXIT
cd "$run"
export HOME="$run" VPS_MCP_DATA_DIR="$run/data" VPS_AGENT_SOCKET="$run/agent.sock"
export VPS_DEFAULT_CWD="$run" VPS_MCP_AUTH_MODE=none VPS_MCP_HOST=127.0.0.1
export VPS_MCP_PORT=28890 FLEET_HUB_PORT=28891 FLEET_LLM_GUARD_PORT=28892
export PASEO_ENDPOINT=http://127.0.0.1:1 VPS_MCP_CLIPROXY_API_KEY=unused
export VPS_MCP_ADMIN_SECRET=release-test-only
for format in bin js; do
  "$root/dist/fleet-agent" --socket "$VPS_AGENT_SOCKET" --jobs-dir "$run/jobs" &
  pids=($!)
  for name in fleet-hub vps-mcp; do
    if [[ $format == bin ]]; then
      "$root/dist/$name-bin" &
    else
      bun "$root/dist/$name.js" &
    fi
    pids+=("$!")
  done
  api=http://127.0.0.1:$VPS_MCP_PORT
  for _ in {1..80}; do
    if [[ -S $VPS_AGENT_SOCKET ]] && curl -fs "$api/health" >/dev/null &&
        curl -fs -H "Authorization: Bearer $VPS_MCP_ADMIN_SECRET" \
          "http://127.0.0.1:$FLEET_HUB_PORT/fleet/dashboard" >/dev/null; then break; fi
    sleep .1
  done
  kill -0 "${pids[@]}"
  curl --max-time 15 -fsS -H "Authorization: Bearer $VPS_MCP_ADMIN_SECRET" \
    "$api/fleet/api/dashboard" | jq -e '.nodes[0].online == true'
  curl --max-time 15 -fsS -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' "$api/mcp" --data-binary @- <<'JSON' |
{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"codemode","arguments":{
  "code":"return tools.vps.exec({targets:['local'],argv:['printf','smoke-ok']})"
}}}
JSON
    jq -e '.result | (.isError != true and (.content[0].text | contains("smoke-ok")))'
  kill "${pids[@]}"
  wait || :
  pids=()
done
