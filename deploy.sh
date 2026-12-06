#!/usr/bin/env bash
# Deploy over FTPS to shared PHP hosting. Settings come from ./.env (see .env.example).
#   <FIT_REMOTE_PRIVATE>/  fit.php, plan.json, verses.json, vendor/, config.php   (outside the web root)
#   <FIT_REMOTE_PUBLIC>/   index.php, api.php, assets                             (served at FIT_ORIGIN + /fit/)
# Point index.php/api.php at the private dir by setting FIT_PRIVATE_DIR for PHP (e.g. SetEnv in .htaccess),
# or keep the default layout (public/../private).
# Never touches <private>/data (logs, passkeys, health.json): live data survives redeploys.
# config.php is generated with tools/make_config.php and uploaded once; only the bcrypt hash leaves this machine.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
: "${FIT_FTP_HOST:?}" "${FIT_FTP_USER:?}" "${FIT_FTP_PASS:?}"
PRIV="${FIT_REMOTE_PRIVATE:-fit-app}"; PUB="${FIT_REMOTE_PUBLIC:-public_html/fit}"
NETRC=$(mktemp); chmod 600 "$NETRC"; trap 'rm -f "$NETRC"' EXIT
printf 'machine %s login %s password %s\n' "$FIT_FTP_HOST" "$FIT_FTP_USER" "$FIT_FTP_PASS" > "$NETRC"
ftp() { curl -sS --fail --ssl-reqd --netrc-file "$NETRC" "$@"; }
put() { ftp --ftp-create-dirs -T "$1" "ftp://$FIT_FTP_HOST/$2" && echo "  ↑ $2"; }

for f in src/private/fit.php src/public/index.php src/public/api.php; do php -l "$f" >/dev/null; done
node --check src/public/app.js; node --check src/public/sw.js

if ! ftp -o /dev/null "ftp://$FIT_FTP_HOST/$PRIV/config.php" 2>/dev/null; then
  [ -f src/private/config.php ] || { echo "run: php tools/make_config.php > src/private/config.php"; exit 1; }
  put src/private/config.php "$PRIV/config.php"
fi
( cd src/private && find vendor -type f | sort ) | while read -r f; do put "src/private/$f" "$PRIV/$f" </dev/null; done
for f in verses.json plan.json fit.php; do put "src/private/$f" "$PRIV/$f"; done
for f in .htaccess app.css app.js progress.js sw.js manifest.webmanifest icons/icon-192.png icons/icon-512.png icons/maskable-512.png icons/apple-touch-icon.png api.php index.php; do
  put "src/public/$f" "$PUB/$f"
done
echo "done. ${FIT_ORIGIN:-}/fit/"
