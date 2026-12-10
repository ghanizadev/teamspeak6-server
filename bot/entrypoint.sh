#!/bin/sh
# Copies the bot config (bot/config.json, baked into the image) into the data folder,
# then starts the bot. Everything else in $TSBOT_DATA (identity.json, playlists, state)
# stays on EFS between restarts.
set -eu

mkdir -p "$TSBOT_DATA"
cp /app/default-config.json "$TSBOT_DATA/config.json"

exec node /app/dist/index.js
