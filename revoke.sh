#!/usr/bin/env bash
# Forget every paired phone. The access key still works for pairing.
set -euo pipefail
cd "$(dirname "$0")"

rm -f .paired-devices.json
systemctl --user restart stink-mixer.service
sleep 1
if systemctl --user is-active --quiet stink-mixer.service; then
  echo "All paired devices revoked. Pair again with the access key."
  journalctl --user -u stink-mixer.service -n 6 --no-pager -o cat
else
  echo "Restart failed:"
  systemctl --user status stink-mixer.service --no-pager -n 12
  exit 1
fi
