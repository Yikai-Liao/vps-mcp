#!/bin/sh
set -eu
HOME="${HOME:-/root}"
PATH="/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export HOME PATH

if [ "${1:-}" != "--apply" ] || [ "$#" -ne 1 ]; then
  printf '%s\n' 'Dry run: cutover would back up live files, install dist artifacts,' \
    'reload systemd, restart vps-agent-local and vps-mcp, and verify health/socket.' \
    'Run with --apply to execute.'
  exit 0
fi

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
source_dir=$root/dist
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup=/opt/vps-mcp/backup-$stamp
install -d -m 700 "$backup"
for path in /opt/vps-mcp/index.js /opt/vps-mcp/vps-mcp.js \
  /opt/vps-mcp/fleet-hub.js /opt/vps-mcp/fleet-agent \
  /opt/vps-mcp/quickjs-*.wasm /opt/vps-mcp/targets.json \
  /etc/systemd/system/vps-agent-local.service \
  /etc/systemd/system/vps-mcp.service /etc/systemd/system/fleet-hub.service; do
  for file in $path; do
    [ -e "$file" ] || continue
    cp -p "$file" "$backup/$(basename "$file")"
  done
done

install_atomic() {
  source=$1
  destination=$2
  temp=$destination.cutover-$$
  install -m 700 "$source" "$temp"
  mv -f "$temp" "$destination"
}

host_os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$(uname -m)" in
  x86_64|amd64) host_arch=amd64 ;;
  aarch64|arm64) host_arch=arm64 ;;
  *) host_arch=unknown ;;
esac

deps=/opt/vps-mcp/data/deps
tmp_build=/opt/vps-mcp/data/tmp
install -d -m 755 "$deps" "$tmp_build"
for platform in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
  os=${platform%/*}
  arch=${platform#*/}
  case "$arch" in
    amd64) bun_arch=x64 ;;
    *) bun_arch=$arch ;;
  esac
  output="$deps/fleet-agent-$os-$arch"
  if [ "$os" = "$host_os" ] && [ "$arch" = "$host_arch" ]; then
    TMPDIR="$tmp_build" bun compile --trim --trim-locales=en \
      --no-compile-function-source --sourcemap=none \
      "$root/src/agent.ts" --outfile "$output.tmp-$$"
  else
    TMPDIR="$tmp_build" bun compile --no-aot --trim --minify \
      --target="bun-$os-$bun_arch" "$root/src/agent.ts" --outfile "$output.tmp-$$"
  fi
  chmod 755 "$output.tmp-$$"
  mv -f "$output.tmp-$$" "$output"
done

install_atomic "$source_dir/vps-mcp.js" /opt/vps-mcp/vps-mcp.js
install_atomic "$source_dir/fleet-hub.js" /opt/vps-mcp/fleet-hub.js
install_atomic "$source_dir/fleet-agent" /opt/vps-mcp/fleet-agent
install_atomic "$root/scripts/enroll.sh" /opt/vps-mcp/enroll.sh
if [ -f /root/.config/rrclone/rrclone.conf ] && [ ! -f /opt/vps-mcp/data/gdrive-rrclone.conf ]; then
  install -m 600 /root/.config/rrclone/rrclone.conf /opt/vps-mcp/data/gdrive-rrclone.conf
fi
install -m 644 "$root/deploy/vps-agent-local.service" \
  /etc/systemd/system/vps-agent-local.service
install -m 644 "$root/deploy/vps-mcp.service" /etc/systemd/system/vps-mcp.service
install -m 644 "$root/deploy/fleet-hub.service" /etc/systemd/system/fleet-hub.service
systemctl daemon-reload
systemctl enable vps-agent-local.service vps-mcp.service fleet-hub.service
systemctl restart vps-agent-local.service
systemctl restart vps-mcp.service
systemctl restart fleet-hub.service
wait_ok() {
  i=0
  while [ "$i" -lt 25 ]; do
    if "$@"; then return 0; fi
    i=$((i + 1))
    sleep 0.2
  done
  return 1
}
wait_ok test -S /opt/vps-mcp/data/agent.sock
wait_ok curl --fail --silent -o /dev/null http://127.0.0.1:8790/health
wait_ok curl --fail --silent -o /dev/null http://127.0.0.1:8791/enroll.sh
printf 'Cutover complete. Backup: %s\n' "$backup"
