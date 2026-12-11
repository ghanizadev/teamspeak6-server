#!/usr/bin/env bash
# Runs on the Lightsail host as the `deploy` user, from /srv/ts6/deploy, after the workflow has
# copied docker-compose.yml, tsserver.yaml, server-settings.json, secrets/ and .env.next.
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
compose() { docker compose --profile tools "$@"; }

[ -f .env.next ] || { log ".env.next is missing"; exit 1; }
[ -f .env ] && cp .env "$STATE_DIR/env.previous"
mv .env.next .env
chmod 600 .env
set -a
# shellcheck disable=SC1091
. ./.env
set +a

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

# Never let TeamSpeak start on an empty or half-migrated database: it would create a new,
# empty virtual server. scripts/migrate-to-mariadb.sh writes state/db-ready when it finishes.
if [ ! -f "$STATE_DIR/db-ready" ]; then
    log "WARNING: state/db-ready is missing, so TeamSpeak was not started."
    log "Run the SQLite migration (README: Moving to Lightsail), or create the file to start on an empty database."
    echo "::warning::TeamSpeak not started on the Lightsail host: the database migration hasn't run yet."
    exit 0
fi

log "Starting the server and the bot"
docker compose up -d --remove-orphans

if ! wait_for_server; then
    log "TeamSpeak did not answer after the update"
    docker compose logs --tail 50 teamspeak || true
    if [ -f "$STATE_DIR/env.previous" ]; then
        log "Rolling back to the previous images and settings"
        cp "$STATE_DIR/env.previous" .env
        set -a; . ./.env; set +a
        docker compose up -d --remove-orphans
        wait_for_server && log "Rollback is serving" || log "Rollback is not answering either"
    fi
    exit 1
fi

log "Applying server settings"
compose run --rm applier
docker image prune -f >/dev/null
log "Done"
