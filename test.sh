#!/usr/bin/env bash
# Read-only checks against a running STINK.MIXER. Does not move a fader.
set -euo pipefail
cd "$(dirname "$0")"

BASE="${1:-}"
if [[ -z "$BASE" ]]; then
  echo "usage: $0 http://your-workstation.local:8791"
  exit 2
fi
KEY=$(tr -d '\n' < .access-key)
fail=0

check() {
  local name="$1" want="$2" got="$3"
  if [[ "$got" == "$want" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name (wanted $want, got $got)"
    fail=1
  fi
}

contains() {
  local name="$1" needle="$2" haystack="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name (missing $needle)"
    fail=1
  fi
}

check "state without a key is refused" 401 \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/state")"
check "state with the key is served" 200 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" "$BASE/api/v1/state")"
check "mixer is reachable through the bridge" 200 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" "$BASE/api/ping")"
check "recording is not exposed" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" -H 'X-STINK-MIXER: 1' \
     -H 'Content-Type: application/json' \
     --data '{"cmd":"set","path":"/recorder/recording","value":true}' \
     "$BASE/api/v1/command")"
check "POST without the same-origin header is refused" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" \
     -H 'Content-Type: application/json' \
     --data '{"cmd":"set","path":"/strips/1/gain_db","value":0}' \
     "$BASE/api/v1/command")"
check "pairing without the same-origin header is refused" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
     --data '{"key":"X"}' "$BASE/api/auth")"
check "Spotify state requires pairing" 401 \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/spotify")"
check "Spotify state is readable when paired" 200 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" "$BASE/api/spotify")"
check "Spotify artwork requires pairing" 401 \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/spotify/art")"
check "unsupported Spotify action is refused" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" -H 'X-STINK-MIXER: 1' \
     -H 'Content-Type: application/json' --data '{"action":"stop"}' "$BASE/api/spotify")"
check "Spotify action without same-origin header is refused" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" \
     -H 'Content-Type: application/json' --data '{"action":"playpause"}' "$BASE/api/spotify")"
check "wrong artwork key is refused" 404 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" \
     "$BASE/api/spotify/art?v=bogus")"

check "soundboard panel requires pairing" 401 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-STINK-MIXER: 1' \
     -H 'Content-Type: application/json' --data '{"op":"panel"}' "$BASE/api/soundboard")"
check "soundboard operations require the same-origin header" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" \
     -H 'Content-Type: application/json' --data '{"op":"panel"}' "$BASE/api/soundboard")"
check "unsupported soundboard operation is refused" 403 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" -H 'X-STINK-MIXER: 1' \
     -H 'Content-Type: application/json' --data '{"op":"save"}' "$BASE/api/soundboard")"
check "pad trigger without a revision is refused" 400 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" -H 'X-STINK-MIXER: 1' \
     -H 'Content-Type: application/json' --data '{"op":"pad","number":1}' "$BASE/api/soundboard")"
check "soundboard artwork requires pairing" 401 \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/soundboard/art?v=0000000000000000")"
check "unknown soundboard artwork is refused" 404 \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "X-STINK-MIXER-Key: $KEY" \
     "$BASE/api/soundboard/art?v=0000000000000000")"

PANEL=$(curl -s -H "X-STINK-MIXER-Key: $KEY" -H 'X-STINK-MIXER: 1' \
  -H 'Content-Type: application/json' --data '{"op":"panel"}' "$BASE/api/soundboard")
contains "soundboard panel has a revision" '"revision"' "$PANEL"
if [[ "$PANEL" == *'"file"'* ]]; then
  echo "FAIL soundboard panel exposes file names"
  fail=1
else
  echo "ok   soundboard panel does not expose files"
fi
PADS=$(printf '%s' "$PANEL" | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("pads",[])))')
check "soundboard exposes twelve pads" 12 "$PADS"

PAGE=$(curl -s "$BASE/")
MANIFEST=$(curl -s "$BASE/manifest.webmanifest")
contains "standalone manifest" '"display": "standalone"' "$MANIFEST"
contains "skull icon is declared" '/icon-180.png' "$MANIFEST"
contains "Apple standalone metadata" 'apple-mobile-web-app-capable' "$PAGE"
contains "viewport fit cover" 'viewport-fit=cover' "$PAGE"

if [[ "$fail" -eq 0 ]]; then
  echo "all checks passed"
else
  exit 1
fi
