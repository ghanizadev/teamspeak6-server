#!/usr/bin/env bash
# One-time move of the ECS server's data onto the Lightsail host, run by the
# "Migrate ECS data to Lightsail" workflow as the `deploy` user from /srv/ts6/deploy.
#
# Expects /srv/ts6/migration/tsserver.tgz (the old /var/tsserver, with tsserver.sqlitedb and its
# -wal/-shm files) and optionally /srv/ts6/migration/roadie.tgz (the old bot data folder).
#
#  1. Lets TeamSpeak create its own MariaDB schema on an empty database, then stops it.
#  2. Copies every SQLite row into that schema (deploy/migrate/sqlite-to-mariadb.mjs).
#  3. Copies uploaded files, query lists and the bot's identity and playlists.
#  4. Writes state/db-ready and starts everything, so later deploys start the server normally.
set -euo pipefail

DEPLOY_DIR=${DEPLOY_DIR:-/srv/ts6/deploy}
WORK=/srv/ts6/migration
cd "$DEPLOY_DIR"
log() { echo "[migrate] $*"; }

if [ -f state/db-ready ] && [ "${FORCE:-}" != "1" ]; then
    log "state/db-ready exists: this host already has a live database. Rerun with FORCE=1 to overwrite it."
    exit 1
fi
[ -f "$WORK/tsserver.tgz" ] || { log "$WORK/tsserver.tgz is missing"; exit 1; }

set -a; . ./.env; set +a
maria() { docker compose exec -T mariadb mariadb -uteamspeak -p"$TS6_DB_PASSWORD" teamspeak "$@"; }

log "Unpacking the ECS data"
rm -rf "$WORK/tsserver" "$WORK/roadie"
mkdir -p "$WORK/tsserver"
tar xzf "$WORK/tsserver.tgz" -C "$WORK/tsserver"
[ -f "$WORK/tsserver/tsserver.sqlitedb" ] || { log "tsserver.sqlitedb is not in the archive"; exit 1; }

docker compose stop roadie teamspeak >/dev/null 2>&1 || true
docker compose up -d --wait mariadb

log "Dropping any tables left from an earlier attempt"
tables=$(maria -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema = 'teamspeak'")
if [ -n "$tables" ]; then
    { echo "SET FOREIGN_KEY_CHECKS = 0;"
      for table in $tables; do echo "DROP TABLE \`$table\`;"; done
    } | maria
fi

log "Letting TeamSpeak create the MariaDB schema"
docker compose up -d --no-deps teamspeak
for attempt in $(seq 1 90); do
    if curl -fsS --max-time 5 -X POST -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" \
        -d '{}' http://127.0.0.1:10080/1/serverinfo 2>/dev/null | grep -q '"code":0'; then
        break
    fi
    [ "$attempt" = 90 ] && { docker compose logs --tail 80 teamspeak; log "TeamSpeak did not come up on the empty database"; exit 1; }
    sleep 2
done
docker compose stop teamspeak

log "Reading the MariaDB schema"
maria -N -e "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'teamspeak' ORDER BY table_name, ordinal_position" > "$WORK/mariadb-columns.tsv"

log "Converting the SQLite rows"
docker run --rm --user "$(id -u):$(id -g)" \
    -v "$WORK:/work" -v "$DEPLOY_DIR/migrate:/app:ro" \
    node:22-slim node /app/sqlite-to-mariadb.mjs /work/tsserver/tsserver.sqlitedb /work/mariadb-columns.tsv \
    > "$WORK/data.sql"

log "Importing into MariaDB"
maria < "$WORK/data.sql"

log "Copying uploaded files and query lists"
sudo_copy() { docker run --rm -v "$1:/from:ro" -v "$2:/to" alpine sh -c "cp -a /from/. /to/ && chown -R $3 /to"; }
mkdir -p "$WORK/tsserver-files"
( cd "$WORK/tsserver" && find . -maxdepth 1 -mindepth 1 \
    ! -name 'tsserver.sqlitedb*' ! -name 'core*' ! -name '*.dmp' ! -name logs ! -name 'tsserver.yaml' \
    -exec cp -a {} "$WORK/tsserver-files/" \; )
sudo_copy "$WORK/tsserver-files" /srv/ts6/tsserver 9987:9987

if [ -f "$WORK/roadie.tgz" ]; then
    log "Copying the bot's identity and playlists"
    mkdir -p "$WORK/roadie"
    tar xzf "$WORK/roadie.tgz" -C "$WORK/roadie"
    rm -f "$WORK/roadie/cookies.txt" "$WORK/roadie/config.json"
    sudo_copy "$WORK/roadie" /srv/ts6/roadie 1000:1000
fi

touch state/db-ready
log "Starting the server on the migrated database"
docker compose up -d --remove-orphans
for attempt in $(seq 1 90); do
    if curl -fsS --max-time 5 -X POST -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" \
        -d '{}' http://127.0.0.1:10080/1/serverinfo 2>/dev/null | grep -q '"code":0'; then
        log "The migrated server is up"
        docker compose --profile tools run --rm applier
        rm -rf "$WORK/tsserver" "$WORK/tsserver-files" "$WORK/roadie" "$WORK/data.sql"
        exit 0
    fi
    sleep 2
done
docker compose logs --tail 80 teamspeak
log "The server did not come up on the migrated database. state/db-ready was written; remove it before retrying with FORCE=1."
exit 1
