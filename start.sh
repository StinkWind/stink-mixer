#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

systemctl --user start stink-mixer.service
sleep 1
if systemctl --user is-active --quiet stink-mixer.service; then
  journalctl --user -u stink-mixer.service -n 9 --no-pager -o cat
else
  echo "STINK.MIXER failed to start:"
  systemctl --user status stink-mixer.service --no-pager -n 12
  exit 1
fi
