#!/bin/sh
# Copies the bot config (bot/config.json, baked into the image) into the data folder,
# writes the YouTube cookies file, then starts the bot. Everything else in $TSBOT_DATA
# (identity.json, playlists, state) stays on the data disk (/srv/ts6/roadie) between restarts.
set -eu

mkdir -p "$TSBOT_DATA"
cp /app/default-config.json "$TSBOT_DATA/config.json"

# TSBOT_SERVER_ADDRESS overrides server.address from bot/config.json (on the Lightsail host the
# server is the `teamspeak` Compose service, not 127.0.0.1).
if [ -n "${TSBOT_SERVER_ADDRESS:-}" ]; then
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.server.address = process.env.TSBOT_SERVER_ADDRESS;
    fs.writeFileSync(file, JSON.stringify(config, null, 2));
  ' "$TSBOT_DATA/config.json"
  echo "[roadie-startup] Server address set to $TSBOT_SERVER_ADDRESS"
fi

# TSBOT_SERVER_PASSWORD (from the Secrets Manager server password) is the server password. It goes
# into the copied config only, never into bot/config.json or the image.
if [ -n "${TSBOT_SERVER_PASSWORD:-}" ]; then
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.server.password = process.env.TSBOT_SERVER_PASSWORD;
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  ' "$TSBOT_DATA/config.json"
  chmod 600 "$TSBOT_DATA/config.json"
  echo "[roadie-startup] Server password set"
fi
unset TSBOT_SERVER_PASSWORD

# YTDLP_COOKIES (or the file named by YTDLP_COOKIES_FILE) comes from Secrets Manager. yt-dlp needs a Netscape cookies file with
# Unix line endings; files exported on Windows have CRLF, so strip the CRs.
# Without real cookies, write an empty cookie file so --cookies still works.
COOKIES_FILE="$TSBOT_DATA/cookies.txt"
if [ -z "${YTDLP_COOKIES:-}" ] && [ -n "${YTDLP_COOKIES_FILE:-}" ] && [ -r "$YTDLP_COOKIES_FILE" ]; then
  YTDLP_COOKIES="$(cat "$YTDLP_COOKIES_FILE")"
fi
case "${YTDLP_COOKIES:-}" in
  "# "*)
    printf '%s\n' "$YTDLP_COOKIES" | tr -d '\r' > "$COOKIES_FILE"
    echo "[roadie-startup] YouTube cookies written"
    ;;
  *)
    printf '# Netscape HTTP Cookie File\n' > "$COOKIES_FILE"
    echo "[roadie-startup] No YouTube cookies set; YouTube may ask the bot to sign in"
    ;;
esac
chmod 600 "$COOKIES_FILE"
unset YTDLP_COOKIES

exec node /app/dist/index.js
