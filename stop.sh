#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

systemctl --user stop stink-mixer.service
echo "STINK.MIXER stopped"
