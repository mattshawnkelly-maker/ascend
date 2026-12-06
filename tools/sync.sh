#!/usr/bin/env bash
# Daily data sync: Drive -> health.db -> summary -> the app.
# Usage: tools/sync.sh [--no-fetch] [--no-push]      (reads settings from ./.env, see .env.example)
#   1. tools/drive_fetch.py   new/changed Health Auto Export + HealthFit files -> $FIT_DATA_DIR/{hae,fit}-inbox/
#   2. tools/hae_ingest.py    merge into health.db (idempotent)      3. tools/fit_ingest.py   runs -> workouts
#   4. tools/build_summary.py -> $FIT_DATA_DIR/out/health.json       5. upload to <private dir>/data/health.json (tmp + rename)
# Downloads are untrusted: every Python step that reads them runs with -I from this tools/ directory, never from an inbox.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/../.env" ] && { set -a; . "$HERE/../.env"; set +a; }
HD="${FIT_DATA_DIR:-$HOME/health-data}"
DB="$HD/health.db"
FETCH=1; PUSH=1
for a in "$@"; do case "$a" in --no-fetch) FETCH=0;; --no-push) PUSH=0;; esac; done
mkdir -p "$HD/hae-inbox" "$HD/fit-inbox" "$HD/out"; chmod 700 "$HD" "$HD/out"
cd "$HERE"

if [ "$FETCH" = 1 ]; then
  echo "== drive"
  python3 -I "$HERE/drive_fetch.py" "$HD/hae-inbox" "$HD/fit-inbox" "$HD/drive-state.json"
fi
echo "== ingest"
shopt -s nullglob
HAE=("$HD"/hae-inbox/HealthAutoExport-*.json); FIT=("$HD"/fit-inbox/*.fit)
[ ${#HAE[@]} -gt 0 ] && python3 -I "$HERE/hae_ingest.py" "$DB" "${HAE[@]}" | grep -v '^unchanged' || true
[ ${#FIT[@]} -gt 0 ] && python3 -I "$HERE/fit_ingest.py" "$DB" "${FIT[@]}" | grep -v '^have' || true
echo "== summary"
python3 -I "$HERE/build_summary.py" "$DB" "$HD/out/health.json"

if [ "$PUSH" = 1 ]; then
  echo "== push"
  : "${FIT_FTP_HOST:?set FIT_FTP_HOST}" "${FIT_FTP_USER:?}" "${FIT_FTP_PASS:?}"
  R="${FIT_REMOTE_PRIVATE:-fit-app}"
  NETRC=$(mktemp); chmod 600 "$NETRC"; trap 'rm -f "$NETRC"' EXIT
  printf 'machine %s login %s password %s\n' "$FIT_FTP_HOST" "$FIT_FTP_USER" "$FIT_FTP_PASS" > "$NETRC"
  # Upload beside the live file, then rename: the app never reads a half-written summary.
  curl -sS --fail --ssl-reqd --netrc-file "$NETRC" --ftp-create-dirs -T "$HD/out/health.json" "ftp://$FIT_FTP_HOST/$R/data/health.json.tmp" \
    -Q "-RNFR /$R/data/health.json.tmp" -Q "-RNTO /$R/data/health.json" -Q "-SITE CHMOD 600 /$R/data/health.json"
  echo "  ↑ $R/data/health.json"
fi
echo "done."
