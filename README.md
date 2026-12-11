# TeamSpeak 6 server on Lightsail

One Amazon Lightsail instance in São Paulo (`sa-east-1`) runs the whole server with Docker Compose:

| Container | What it does |
| --- | --- |
| `teamspeak` | TeamSpeak 6 server. Voice on UDP 9987, file transfers on TCP 30033 |
| `mariadb` | The server's database (MariaDB 11.4) |
| `roadie` | TS6 Roadie music bot, connects as a normal voice client |
| `applier` | Applies `server-settings.yaml` through WebQuery, runs once per deploy and exits |

`infra/teamspeak6-lightsail.yaml` (stack `teamspeak6-server-lightsail`) creates the instance, a separate data disk mounted at `/srv/ts6` with daily snapshots, a static IP, the firewall (UDP 9987, TCP 30033, TCP 22 only), an optional Route 53 `A` record such as `ts.ghanizadev.com`, and the Secrets Manager secrets. `deploy/` holds the Compose file and the scripts that run on the host.

Expected cost is about $12/month for the 2 GB instance plus about $2 for the 20 GB disk and its snapshots, $1.20 for three secrets, and $0.50 for the hosted zone.

## How a deploy works

Every push to `master` that touches the server's files runs `.github/workflows/deploy.yml`:

1. Tests run and `server-settings.yaml` is validated and converted to `deploy/server-settings.json`.
2. The Roadie and applier images are rebuilt and pushed to ECR only when their folders changed.
3. The CloudFormation stack is deployed (usually no change).
4. The workflow reads the secrets, writes `deploy/.env.next`, logs the host in to ECR, copies `deploy/` to `/srv/ts6/deploy` over SSH and runs `deploy/deploy.sh` there.

`deploy.sh` pulls the images and runs `docker compose up -d`. Compose only recreates containers whose image or settings changed, so:

| What changed | Effect |
| --- | --- |
| `server-settings.yaml` | No restart. The applier runs and exits |
| `bot/` | Only the bot restarts |
| The TeamSpeak image (`latest` is pulled on every deploy) or `tsserver.yaml` | The server restarts, about 10–20 s; clients reconnect |
| `infra/` | CloudFormation updates the instance; most changes don't restart it |

If the server doesn't answer WebQuery within two minutes after an update, `deploy.sh` restores the previous `.env` (image tags and secrets), starts that again and fails the job. To control TeamSpeak upgrades, pin a version tag in `deploy/docker-compose.yml`.

`deploy.sh` refuses to start TeamSpeak until `/srv/ts6/deploy/state/db-ready` exists. This stops a first deploy from creating a new, empty virtual server before the old data has been migrated.

## One-time setup

1. **Deploy key.** Create an SSH key pair for the workflow, for example `ssh-keygen -t ed25519 -f ts6-deploy -C ts6-deploy -N ""`. In the repository's `Prod` environment, add the private key as the secret `LIGHTSAIL_SSH_PRIVATE_KEY` and the public key (the one line in `ts6-deploy.pub`) as the variable `LIGHTSAIL_DEPLOY_PUBLIC_KEY`. Keep the private key out of the repository.
2. **Domain.** Create a Route 53 public hosted zone for `ghanizadev.com` and point the domain's name servers at it at your registrar. Add its ID as the variable `ROUTE53_HOSTED_ZONE_ID`, and optionally `TS_DOMAIN_NAME` (default `ts.ghanizadev.com`). Without a hosted zone ID the stack skips the record and you connect by IP.
3. **IAM.** Apply `infra/teamspeak6-deploy-policy.json` to the deployment IAM user. It adds Lightsail, Route 53, reading the new secrets and `ecs:ExecuteCommand` for the migration.
4. **Bundle names.** The template defaults to bundle `small_3_1` and blueprint `ubuntu_24_04`. Check they exist in São Paulo with `aws lightsail get-bundles --region sa-east-1` and `aws lightsail get-blueprints --region sa-east-1`, and change `config/parameters.json` if not.

## Moving from ECS to Lightsail

The old ECS stack (`teamspeak6-server`, `infra/teamspeak6-ecs.yaml`) keeps running until you delete it.

1. Merge and let the deploy workflow run. It creates the Lightsail stack and starts MariaDB, but not TeamSpeak (the job shows a warning).
2. Run **Actions → Migrate ECS data to Lightsail** and type `migrate`. It copies `/var/tsserver` (database with its `-wal` file, uploaded files, query lists) and the bot's data from the running ECS task through ECS Exec. On the host, `deploy/migrate.sh` lets TeamSpeak create its own MariaDB schema, copies every SQLite row into it with `deploy/migrate/sqlite-to-mariadb.mjs`, copies the files and starts everything. The server keeps its identity, channels, groups, clients, privilege keys and bans. Changes made on the ECS server after the copy are not carried over.
3. Paste the YouTube cookies into the new secret `teamspeak6-server-lightsail-roadie-youtube-cookies` and rerun the deploy workflow.
4. Connect to `ts.ghanizadev.com` (or the `StaticIpAddress` output) and check channels, groups and the bot.
5. Delete the old stack: `aws cloudformation delete-stack --stack-name teamspeak6-server`. Its EFS file system is retained by design; delete it in the EFS console once you no longer need it as a backup. The settings bucket `teamspeak6-server-settings-<account-id>` is no longer used either.

The migration was rehearsed with TeamSpeak 6 containers: a SQLite server with a channel named with an emoji, copied while running (most data still in the `-wal` file), came up on MariaDB with the same server identity, name and channels.

## Server configuration

`config/teamspeak/tsserver.yaml` controls TeamSpeak process settings such as ports. It is mounted read-only into the container. The database settings are passed as environment variables in `deploy/docker-compose.yml`; don't add a `database` section to the file.

`config/teamspeak/server-settings.yaml` holds the declarative virtual-server settings: server details, groups and permissions, channels, clients, moderation, and assets. It is validated by `server-settings.schema.json` next to it, a curated subset of TeamSpeak 6 API-backed settings rather than a complete catalog of every editable property. `tsserver.yaml` has its own `tsserver.schema.json`. Each deploy copies the validated settings to the host, and the `applier` container applies them through WebQuery on the TeamSpeak container's loopback address and logs what it changed.

The applier only creates and updates values; it never deletes anything the file does not list. Values in the file replace changes made in the TeamSpeak client on the next deployment. Currently the `server` block (except `password-secret-ref` and `icon-file`) and `groups` are applied. Groups are matched by name among regular groups (type 1); a missing group is created, and its listed permissions and `sort-order` (`i_group_sort_id`) are added or updated. Permissions a group already has but the file does not list are kept, and `grant` is not applied yet. `channels`, `clients` and `moderation` are validated but not applied yet.

TeamSpeak's built-in groups are named `Guest`, `Normal`, `Server Admin`, `Channel Admin` and so on. A name in the file that does not match one exactly creates a new group.

To check the file locally:

```sh
npm ci --prefix applier
npm test --prefix applier
node --test tests/*.test.mjs
node applier/src/prepare.mjs config/teamspeak/server-settings.yaml /tmp/server-settings.json
```

## Administrative access

SSH in as `deploy` with the deploy key: `ssh -i ts6-deploy deploy@ts.ghanizadev.com`. From `/srv/ts6/deploy`:

```sh
docker compose ps
docker compose logs -f teamspeak
docker compose --profile tools run --rm applier --dry-run
```

WebQuery listens on the host's `127.0.0.1:10080` only. To use it from your machine, open a tunnel and keep it running:

```sh
ssh -i ts6-deploy -N -L 10080:127.0.0.1:10080 deploy@ts.ghanizadev.com
```

Read the API key from Secrets Manager (`secretsmanager:GetSecretValue`):

```sh
aws secretsmanager get-secret-value \
  --secret-id teamspeak6-server-lightsail-query-admin-api-key \
  --query SecretString --output text --no-cli-pager
```

Send a `POST` to `http://127.0.0.1:10080/1/serveredit`, with `content-type: application/json`, the secret as the `x-api-key` header, and a JSON body such as `{"virtualserver_name":"My Server"}`. A successful response has a status code of `0`.

To create a server-group privilege key, send a `POST` to `http://127.0.0.1:10080/1/privilegekeyadd` with the same headers and a body like:

```json
{
  "tokentype": 0,
  "tokenid1": 6,
  "tokenid2": 0,
  "tokendescription": "Invite key"
}
```

Replace `tokenid1` with the ID of the server group to grant. On success, the response includes the generated token. Keep it private.

## Backups and recovery

The data disk (`/srv/ts6`: MariaDB, TeamSpeak files, bot data) has daily automatic snapshots at 07:00 UTC, Lightsail keeps the last 7. If the instance is lost, create a disk from the latest snapshot, attach it to a new instance (or redeploy the stack with that disk), and move the static IP to it. The disk is retained if the stack is deleted.

## Music bot (TS6 Roadie)

The `roadie` container runs [TS6 Roadie](https://github.com/knkwebservices/ts6-roadie). It connects to the server as `teamspeak:9987` on the Compose network (`TSBOT_SERVER_ADDRESS` overrides the address in `bot/config.json`), so it needs no query access.

- `bot/Dockerfile` builds the image (Roadie version and yt-dlp version are build arguments). `bot/config.json` is baked into the image.
- The deploy workflow builds and pushes the image to the ECR repository `teamspeak6-server-roadie`, tagged with the git hash of the `bot/` folder, so it is rebuilt only when something in `bot/` changes.
- The container restarts on its own if it crashes; the server keeps running.
- Bot data (`identity.json`, playlists, state) is stored in `/srv/ts6/roadie`. Keep `identity.json`: it is the bot's TeamSpeak account.

After the bot joins, give it a server group with `i_channel_join_power`, `i_client_talk_power` and `i_channel_subscribe_power`. Add your TeamSpeak unique ID (send `!whoami` to the bot) to `admins` in `bot/config.json`.

### YouTube cookies

YouTube often blocks downloads from cloud addresses ("Sign in to confirm you're not a bot"). Radio streams are not affected. The bot passes a cookies file to yt-dlp, taken from the Secrets Manager secret `teamspeak6-server-lightsail-roadie-youtube-cookies`. Use a throwaway Google account, never a personal one, and never commit the cookies.

1. Export the cookies as described in the [yt-dlp FAQ](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp): sign in to YouTube in a private window, open `https://www.youtube.com/robots.txt` in the same tab, export with the "Get cookies.txt LOCALLY" extension, then close the private window without signing out.
2. In the Secrets Manager console, open the secret, choose **Retrieve secret value → Edit → Plaintext**, replace the value with the whole file and save.
3. Rerun the deploy workflow (Actions → Deploy TeamSpeak 6 to Lightsail → Run workflow). Only the bot restarts.

The startup script converts Windows line endings. While the secret holds the placeholder `none`, the bot runs without cookies.

## Legacy ECS stack

`infra/teamspeak6-ecs.yaml` and `scripts/forward-webquery.*` belong to the old ECS deployment. They stay until the old stack is deleted, because the migration reads from it. The deploy workflow no longer deploys them.
