#!/bin/sh
# Copies the bot config (bot/config.json, baked into the image) into the data folder,
# writes the YouTube cookies file, then starts the bot. Everything else in $TSBOT_DATA
# (identity.json, playlists, state) stays on EFS between restarts.
set -eu

mkdir -p "$TSBOT_DATA"
cp /app/default-config.json "$TSBOT_DATA/config.json"

# YTDLP_COOKIES comes from Secrets Manager. yt-dlp needs a Netscape cookies file with
# Unix line endings; files exported on Windows have CRLF, so strip the CRs.
# Without real cookies, write an empty cookie file so --cookies still works.
COOKIES_FILE="$TSBOT_DATA/cookies.txt"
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
