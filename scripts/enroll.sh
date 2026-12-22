#!/bin/sh
set -eu

base=${FLEET_URL:-https://mcp.lyk-ai.com}
config="$HOME/.config/vps-fleet"
umask 077
mkdir -p "$config"
chmod 700 "$config"
os=$(uname -s)
arch=$(uname -m)
host=$(uname -n)
case "$os:$arch" in
  Linux:x86_64) slug=linux-amd64 ;;
  Linux:aarch64) slug=linux-arm64 ;;
  Darwin:x86_64) slug=darwin-amd64 ;;
  Darwin:arm64) slug=darwin-arm64 ;;
  *) echo "Unsupported platform: $os $arch" >&2; exit 1 ;;
esac
command -v curl >/dev/null 2>&1 || { echo "curl required" >&2; exit 1; }
[ -e /dev/fuse ] && fuse=yes || fuse=no
command -v systemctl >/dev/null 2>&1 &&
  systemctl --user show-environment >/dev/null 2>&1 && user_service=yes || user_service=no
command -v launchctl >/dev/null 2>&1 && launch=yes || launch=no
token=${FLEET_ENROLLMENT_TOKEN:?Set FLEET_ENROLLMENT_TOKEN}
printf "%s" "$token" > "$config/enrollment-token"
chmod 600 "$config/enrollment-token"

echo "[fleet] 1/4 Claiming node credentials..."
claim_body=$(printf '{"enrollmentToken":"%s","os":"%s","arch":"%s","hostname":"%s",' \
  "$token" "$os" "$arch" "$host")
claim_body="${claim_body}$(printf '"defaultCwd":"%s"}' "$HOME")"
curl -fsSL -X POST "$base/enroll/claim" -H "content-type: application/json" \
  --data "$claim_body" > "$config/claim.json"
node_id=$(sed -n 's/.*"nodeId":"\([^"]*\)".*/\1/p' "$config/claim.json")
node_token=$(sed -n 's/.*"nodeToken":"\([^"]*\)".*/\1/p' "$config/claim.json")
gateway_key=$(sed -n 's/.*"gatewayKey":"\([^"]*\)".*/\1/p' "$config/claim.json")
hub_ws=$(sed -n 's/.*"hubWsUrl":"\([^"]*\)".*/\1/p' "$config/claim.json")
printf "NODE_ID=%s\nNODE_TOKEN=%s\nFLEET_HUB_WS=%s\n" \
  "$node_id" "$node_token" "$hub_ws" >> "$config/node.env"
printf "FLEET_UPLINKS=%s\nGATEWAY_KEY=%s\n" \
  "a=http://127.0.0.1:21004,b=http://127.0.0.1:21005" \
  "$gateway_key" >> "$config/node.env"
chmod 600 "$config/node.env"
rm -f "$config/claim.json"

echo "[fleet] 2/4 Downloading fleet-agent ($slug)..."
curl -fsSL "$base/enroll/bin/fleet-agent-$slug" -o "$config/fleet-agent.tmp"
chmod 700 "$config/fleet-agent.tmp" && mv -f "$config/fleet-agent.tmp" "$config/fleet-agent"

if curl -fsSL -H "Authorization: Bearer $node_token" \
  "$base/enroll/sub.yaml" -o "$config/sub.yaml" 2>/dev/null; then
  echo "[fleet] 3/4 Configuring Mihomo local proxy (127.0.0.1:21003)..."
  curl -fsSL -H "Authorization: Bearer $node_token" \
    "$base/enroll/mihomo.yaml" -o "$config/mihomo.yaml"
  if [ ! -x "$config/mihomo" ]; then
    curl -fsSL "$base/enroll/bin/mihomo-$slug" -o "$config/mihomo.tmp"
    chmod 700 "$config/mihomo.tmp" && mv -f "$config/mihomo.tmp" "$config/mihomo"
  fi
  for dat in geosite.dat geoip.dat; do
    if [ ! -s "$config/$dat" ]; then
      curl -fsSL "$base/enroll/bin/$dat" -o "$config/$dat.tmp"
      mv -f "$config/$dat.tmp" "$config/$dat"
    fi
  done
  if [ "$os" = Linux ] && [ "$user_service" = yes ]; then
    mkdir -p "$HOME/.config/systemd/user"
    {
      printf "%s\n" "[Unit]" "Description=VPS Fleet Mihomo Proxy" "[Service]"
      printf "ExecStart=%s/mihomo -d %s -f %s/mihomo.yaml\n" "$config" "$config" "$config"
      printf "%s\n" "Restart=always" "RestartSec=3" "[Install]" "WantedBy=default.target"
    } > "$HOME/.config/systemd/user/vps-fleet-mihomo.service"
    systemctl --user daemon-reload
    systemctl --user enable vps-fleet-mihomo.service
    systemctl --user restart vps-fleet-mihomo.service
  elif [ "$os" = Darwin ] && [ "$launch" = yes ]; then
    mkdir -p "$HOME/Library/LaunchAgents"
    plist="$HOME/Library/LaunchAgents/vps.fleet.mihomo.plist"
    {
      printf "%s\n" '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>'
      printf "%s\n" '<key>Label</key><string>vps.fleet.mihomo</string><key>RunAtLoad</key><true/>'
      printf "%s\n" '<key>KeepAlive</key><true/><key>ProgramArguments</key><array>'
      printf "<string>%s/mihomo</string><string>-d</string>\n" "$config"
      printf "<string>%s</string>\n" "$config"
      printf "<string>-f</string><string>%s/mihomo.yaml</string></array></dict></plist>\n" "$config"
    } > "$plist"
    launchctl unload "$plist" >/dev/null 2>&1 || true
    launchctl load -w "$plist"
  else
    "$config/mihomo" -d "$config" -f "$config/mihomo.yaml" >/dev/null 2>&1 &
  fi
  {
    printf "HTTPS_PROXY=http://127.0.0.1:21003\nHTTP_PROXY=http://127.0.0.1:21003\n"
    printf "NO_PROXY=127.0.0.1,localhost,10.0.0.0/8\n"
  } >> "$config/node.env"
fi

codex="$HOME/.codex/config.toml"
mkdir -p "$HOME/.codex"
touch "$codex"
if ! grep -q "# BEGIN VPS FLEET" "$codex"; then
  {
    printf "\n# BEGIN VPS FLEET\n[model_providers.fleet]\n"
    printf "name = \"Fleet\"\nbase_url = \"%s/v1\"\nenv_key = \"GATEWAY_KEY\"\n" \
      "${FLEET_LLM_URL:-$base/fleet/llm}"
    printf "# END VPS FLEET\n"
  } >> "$codex"
fi

rrclone_dir="$HOME/.config/rrclone"
rrclone_config="$rrclone_dir/rrclone.conf"
mkdir -p "$rrclone_dir"
if curl -fsSL -H "Authorization: Bearer $node_token" \
  "$base/enroll/rrclone.conf" -o "$rrclone_config" 2>/dev/null; then
  chmod 600 "$rrclone_config"
  if ! command -v rrclone >/dev/null 2>&1; then
    mkdir -p "$HOME/.local/bin"
    rr_url="$base/enroll/bin/rrclone-$slug"
    if curl -fsSL "$rr_url" -o "$HOME/.local/bin/rrclone.tmp" 2>/dev/null; then
      chmod 700 "$HOME/.local/bin/rrclone.tmp"
      mv -f "$HOME/.local/bin/rrclone.tmp" "$HOME/.local/bin/rrclone"
      PATH="$HOME/.local/bin:$PATH"
      export PATH
    fi
  fi
  if command -v rrclone >/dev/null 2>&1 && [ "$os" = Linux ] &&
    [ "$fuse" = yes ] && [ "$user_service" = yes ]; then
    mkdir -p "$HOME/gdrive"
    rr_bin=$(command -v rrclone)
    {
      printf "%s\n" "[Unit]" "Description=VPS Fleet Google Drive" "[Service]"
      printf "EnvironmentFile=%s/node.env\n" "$config"
      printf "ExecStart=%s mount gdrive: %s/gdrive --config %s --vfs-cache-mode full\n" \
        "$rr_bin" "$HOME" "$rrclone_config"
      printf "%s\n" "Restart=on-failure" "RestartSec=5" "[Install]" "WantedBy=default.target"
    } > "$HOME/.config/systemd/user/vps-fleet-gdrive.service"
    systemctl --user daemon-reload
    systemctl --user enable --now vps-fleet-gdrive.service >/dev/null 2>&1 || true
  fi
fi

echo "[fleet] 4/4 Starting fleet-agent ($node_id)..."
mkdir -p "$config/jobs"
if [ "$os" = Linux ] && [ "$user_service" = yes ]; then
  mkdir -p "$HOME/.config/systemd/user"
  {
    printf "%s\n" "[Unit]" "Description=VPS Fleet Agent"
    printf "%s\n" "After=vps-fleet-mihomo.service" "Wants=vps-fleet-mihomo.service" "[Service]"
    printf "EnvironmentFile=%s/node.env\n" "$config"
    printf "ExecStart=%s/fleet-agent --env-file %s/node.env --jobs-dir %s/jobs\n" \
      "$config" "$config" "$config"
    printf "%s\n" "Restart=always" "RestartSec=3" "[Install]" "WantedBy=default.target"
  } > "$HOME/.config/systemd/user/fleet-agent.service"
  systemctl --user daemon-reload
  systemctl --user enable fleet-agent.service
  systemctl --user restart fleet-agent.service
elif [ "$os" = Darwin ] && [ "$launch" = yes ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  plist="$HOME/Library/LaunchAgents/vps.fleet.plist"
  {
    printf "%s\n" '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>'
    printf "%s\n" '<key>Label</key><string>vps.fleet</string><key>RunAtLoad</key><true/>'
    printf "%s\n" '<key>KeepAlive</key><true/><key>ProgramArguments</key><array>'
    printf "<string>%s/fleet-agent</string><string>--env-file</string>\n" "$config"
    printf "<string>%s/node.env</string><string>--jobs-dir</string>\n" "$config"
    printf "<string>%s/jobs</string></array></dict></plist>\n" "$config"
  } > "$plist"
  launchctl unload "$plist" >/dev/null 2>&1 || true
  launchctl load -w "$plist"
else
  "$config/fleet-agent" --supervise --env-file "$config/node.env" \
    --jobs-dir "$config/jobs" >"$config/agent.log" 2>&1 &
fi
echo "[fleet] Enrolled node $node_id successfully."
