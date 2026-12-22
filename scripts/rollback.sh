#!/bin/sh
set -eu

backup=${1:-}
if [ -z "$backup" ]; then
  backup=$(find /opt/vps-mcp -maxdepth 1 -type d -name 'backup-*' -print |
    sort | tail -n 1)
fi
if [ -z "$backup" ] || [ ! -d "$backup" ]; then
  printf '%s\n' 'Usage: rollback.sh /opt/vps-mcp/backup-<timestamp>' >&2
  exit 2
fi
for unit in fleet-hub.service vps-agent-local.service; do
  systemctl stop "$unit"
  systemctl disable "$unit"
  if [ ! -f "$backup/$unit" ]; then
    rm -f "/etc/systemd/system/$unit"
  fi
done
for file in "$backup"/*; do
  [ -f "$file" ] || continue
  case "$(basename "$file")" in
    vps-agent-local.service|vps-mcp.service|fleet-hub.service)
      install -m 644 "$file" "/etc/systemd/system/$(basename "$file")" ;;
    *) install -m 700 "$file" "/opt/vps-mcp/$(basename "$file")" ;;
  esac
done
systemctl daemon-reload
systemctl restart vps-mcp.service
printf 'Rollback restored %s\n' "$backup"
