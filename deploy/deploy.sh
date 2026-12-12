#!/usr/bin/env bash
# Runs on the Lightsail host as the `deploy` user, from /srv/ts6/deploy, after the workflow has
# copied docker-compose.yml, tsserver.yaml, server-settings.json, secrets/, web/ and .env.next.
#
# Compose only recreates containers whose image or settings changed, so:
#   - settings-only changes: no container restarts; the applier runs and exits
#   - bot changes: only the roadie container restarts
#   - TeamSpeak image or tsserver.yaml changes: the server restarts (clients reconnect)
# If the server doesn't answer WebQuery after an update, the previous .env is restored.
set -euo pipefail

DEPLOY_DIR=${DEPLOY_DIR:-/srv/ts6/deploy}
STATE_DIR="$DEPLOY_DIR/state"
HEALTH_ATTEMPTS=${HEALTH_ATTEMPTS:-60}
cd "$DEPLOY_DIR"
mkdir -p "$STATE_DIR"

log() { echo "[deploy] $*"; }
# Includes the web server's profile when it is enabled (set below, after .env is read).
compose() { docker compose --profile tools ${COMPOSE_PROFILES:+--profile "$COMPOSE_PROFILES"} "$@"; }

[ -f .env.next ] || { log ".env.next is missing"; exit 1; }
[ -f .env ] && cp .env "$STATE_DIR/env.previous"
mv .env.next .env
chmod 600 .env
# Containers run as other users (TeamSpeak uid 9987, the applier) and only read these.
chmod 644 tsserver.yaml server-settings.json
# Caddy runs as uid 10001 and only reads these.
chmod -R a+rX web
# The applier (user node) reads the icons.
[ -d icons ] && chmod -R a+rX icons
set -a
# shellcheck disable=SC1091
. ./.env
set +a

# The public web server (Caddy) runs only while PublicWebServer is Enabled in config/parameters.json.
if [ "${TS6_PUBLIC_WEB:-Disabled}" = "Enabled" ]; then
    export COMPOSE_PROFILES=web
else
    unset COMPOSE_PROFILES
fi

# Kill switch: with the web server disabled, remove its container (Compose leaves it running otherwise).
stop_web_if_disabled() {
    if [ "${TS6_PUBLIC_WEB:-Disabled}" != "Enabled" ]; then
        docker compose --profile web rm --stop --force caddy caddy-init >/dev/null 2>&1 || true
    fi
}

server_answers() {
    curl -fsS --max-time 5 -X POST \
        -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" \
        -d '{}' http://127.0.0.1:10080/1/serverinfo 2>/dev/null | grep -q '"code":0'
}

wait_for_server() {
    for attempt in $(seq 1 "$HEALTH_ATTEMPTS"); do
        if server_answers; then
            log "TeamSpeak answers WebQuery (attempt $attempt)"
            return 0
        fi
        sleep 2
    done
    return 1
}

log "Pulling images"
compose pull --quiet

log "Starting MariaDB"
docker compose up -d --wait mariadb

log "Starting the server and the bot"
docker compose up -d --remove-orphans
stop_web_if_disabled

if ! wait_for_server; then
    log "TeamSpeak did not answer after the update"
    docker compose logs --tail 50 teamspeak || true
    if [ -f "$STATE_DIR/env.previous" ]; then
        log "Rolling back to the previous images and settings"
        cp "$STATE_DIR/env.previous" .env
        set -a; . ./.env; set +a
        docker compose up -d --remove-orphans
        stop_web_if_disabled
        wait_for_server && log "Rollback is serving" || log "Rollback is not answering either"
    fi
    exit 1
fi

# The bot retries on its own, so a failed connection doesn't stop it. Show its log if it hasn't
# joined, so the problem is visible in the workflow instead of only on the host.
bot_joined() {
    docker compose logs --no-log-prefix roadie 2>/dev/null \
        | grep -E "connected to |connection attempt failed|reconnecting in" | tail -n 1 | grep -q "connected to "
}
for attempt in $(seq 1 30); do
    bot_joined && break
    sleep 2
done
if bot_joined; then
    log "Roadie joined the server"
    # The unique ID to list under `clients` in server-settings.yaml (it is public, not a secret).
    uid=$(docker compose logs --no-log-prefix roadie 2>/dev/null | grep -o "Bot identity UID: [^ ]*" | tail -n 1 || true)
    if [ -n "$uid" ]; then log "Roadie ${uid#Bot }"; fi
else
    log "WARNING: Roadie has not joined the server. Its recent log:"
    docker compose logs --tail 40 roadie || true
    echo "::warning::Roadie did not join the TeamSpeak server; see the deploy log."
fi

if [ "${TS6_PUBLIC_WEB:-Disabled}" = "Enabled" ]; then
    if [ "$(docker compose ps --status running --quiet caddy)" ]; then
        log "Caddy is serving https://${TS6_ASSETS_DOMAIN}/assets/"
    else
        log "WARNING: Caddy is not running. Its recent log:"
        docker compose logs --tail 40 caddy || true
        echo "::warning::Caddy is not running; the banner images are not served. See the deploy log."
    fi
fi

# After the bot, so a bot with a new identity has connected once and the applier can find it
# under `clients`.
log "Applying server settings"
compose run --rm applier

# The AFK mover reads the settings file; recreate it so it sees the copy this deploy wrote (and
# the AFK channel the applier may have just created). It holds no state worth keeping.
log "Restarting the AFK mover"
docker compose up -d --no-deps --force-recreate afk-mover

docker image prune -f >/dev/null
log "Done"
