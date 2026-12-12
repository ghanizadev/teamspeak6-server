# TeamSpeak 6 server

A TeamSpeak 6 server for Ghaniza LAN BR, hosted in Brazil on one Amazon Lightsail instance in São Paulo (`sa-east-1`). Everything is code: the infrastructure, the server settings, the music bot and the deploy. A push to `master` deploys it.

Connect with `ts.ghanizadev.com` (voice UDP 9987, file transfer TCP 30033). Banner images are served at `https://ts.ghanizadev.com/assets/`.

## Contents

1. [What runs where](#what-runs-where)
2. [Repository layout](#repository-layout)
3. [How a deploy works](#how-a-deploy-works)
4. [Common changes, by example](#common-changes-by-example)
5. [Administrative access, step by step](#administrative-access-step-by-step)
6. [Server settings file](#server-settings-file)
7. [AFK mover](#afk-mover)
8. [Music bot (Roadie)](#music-bot-roadie)
9. [Public web server and CVE alarm](#public-web-server-and-cve-alarm)
10. [Maintenance](#maintenance)
11. [Backups and recovery](#backups-and-recovery)
12. [First-time setup](#first-time-setup)
13. [Lifecycle: create, update, delete](#lifecycle-create-update-delete)
14. [Known issues and lessons learned](#known-issues-and-lessons-learned)

## What runs where

One Lightsail instance (Ubuntu 24.04, 2 GB RAM, bundle `small_3_1`) runs six containers with Docker Compose:

| Container | What it does |
| --- | --- |
| `teamspeak` | The TeamSpeak 6 server (`teamspeaksystems/teamspeak6-server`, pinned version) |
| `mariadb` | The server's database (MariaDB 11.4) |
| `roadie` | The music bot. Joins the server as a normal client |
| `applier` | Applies `server-settings.yaml` through WebQuery. Runs once per deploy, then exits |
| `afk-mover` | Moves idle, away or muted people to the `AFK` channel through WebQuery. Not a client, so it is invisible on the server. See [AFK mover](#afk-mover) |
| `caddy` | Public web server for the banner images in `assets/public`. Locked down, see [Public web server and CVE alarm](#public-web-server-and-cve-alarm) |

The CloudFormation stack `teamspeak6-server-lightsail` (`infra/teamspeak6-lightsail.yaml`) creates:

| Resource | Name |
| --- | --- |
| Instance | `teamspeak6-server-lightsail-host` |
| Data disk (20 GB, mounted at `/srv/ts6`, daily snapshots) | `teamspeak6-server-lightsail-data` |
| Static IP | `teamspeak6-server-lightsail-ip` |
| Firewall | UDP 9987, TCP 30033, TCP 22, and TCP 80 and 443 for Caddy. Nothing else is open |
| DNS record | `ts.ghanizadev.com` → static IP (Route 53) |
| Secret: WebQuery API key | `teamspeak6-server-lightsail-query-admin-api-key` |
| Secret: MariaDB password | `teamspeak6-server-lightsail-mariadb-password` |
| Secret: server password | `teamspeak6-server-lightsail-server-password` |
| Secret: serveradmin query password | `teamspeak6-server-lightsail-query-admin-password` |
| Secret: YouTube cookies | `teamspeak6-server-lightsail-roadie-youtube-cookies` |

All data lives on the data disk:

| Path on the host | Contents |
| --- | --- |
| `/srv/ts6/mariadb` | Database |
| `/srv/ts6/tsserver` | TeamSpeak files (uploads, logs) |
| `/srv/ts6/roadie` | Bot identity, playlists, state |
| `/srv/ts6/deploy` | Compose file, scripts, `.env` (written by each deploy) |

WebQuery (the HTTP admin API) listens on port 10080, published on the host's `127.0.0.1` only. It is never reachable from the internet. You reach it over SSH.

The SSH query (port 10022) is only for icon uploads, because WebQuery refuses file transfer. It listens on `127.0.0.1` inside the TeamSpeak container and isn't published at all: only the applier, which shares the container's network, reaches it. It logs in as `serveradmin` with the password from Secrets Manager.

## Repository layout

| Path | What it is |
| --- | --- |
| `.github/workflows/deploy.yml` | The deploy pipeline |
| `.github/workflows/security-scan.yml` | Daily CVE scan of the server images |
| `.github/dependabot.yml` | Update PRs for images, npm packages and actions |
| `assets/public/` | Banner and host button images (public) |
| `assets/icons/` | Icons the applier uploads into TeamSpeak (`icon-file`) |
| `infra/teamspeak6-lightsail.yaml` | CloudFormation stack |
| `infra/teamspeak6-deploy-policy.json` | IAM policy for the deploy user |
| `config/parameters.json` | Stack parameters (zone, bundle, disk size, web server kill switch) |
| `config/teamspeak/tsserver.yaml` | TeamSpeak process settings (ports) |
| `config/teamspeak/server-settings.yaml` | Server name, groups, channels, clients |
| `config/teamspeak/*.schema.json` | Schemas for the two YAML files |
| `deploy/docker-compose.yml` | The containers |
| `deploy/deploy.sh` | Runs on the host on every deploy |
| `deploy/web/Caddyfile` | Caddy's configuration |
| `applier/` | The settings applier (Node.js) |
| `bot/` | Roadie image (`Dockerfile`, `config.json`, `entrypoint.sh`) |
| `api/*.http` | Ready-made WebQuery requests for the VS Code REST Client |
| `tests/` | Checks on the template, Compose file and workflow |

## How a deploy works

Any push to `master` that touches `infra/`, `config/`, `deploy/`, `bot/`, `applier/`, `assets/public/`, `assets/icons/` or the workflow runs **Deploy TeamSpeak 6 to Lightsail**. You can also run it by hand: **Actions → Deploy TeamSpeak 6 to Lightsail → Run workflow**.

The workflow:

1. Runs the tests and validates `server-settings.yaml`, converting it to `deploy/server-settings.json`. An invalid file stops the deploy here.
2. Builds the Roadie and applier images and pushes them to ECR (`teamspeak6-server-roadie`, `teamspeak6-server-settings-applier`). The tag is the git hash of the folder, so an image is only rebuilt when its folder changed.
3. Deploys the CloudFormation stack (usually "no changes").
4. Reads the secrets, writes `deploy/.env.next`, copies `deploy/` to `/srv/ts6/deploy` over SSH and runs `deploy.sh`.

`deploy.sh` pulls the images, starts MariaDB, runs `docker compose up -d`, waits for WebQuery to answer, checks that Roadie joined and then runs the applier. Compose only recreates containers whose image or settings changed:

| You changed | What restarts |
| --- | --- |
| `server-settings.yaml` | Nothing. The applier runs and exits |
| `bot/` or the cookies secret | Only the bot |
| `tsserver.yaml`, or a new TeamSpeak image was pulled | The server, for 10 to 20 seconds. Clients reconnect on their own |
| `infra/` | CloudFormation updates the resources. Most changes don't restart the instance |

**Rollback.** If TeamSpeak doesn't answer WebQuery within two minutes, `deploy.sh` puts back the previous `.env` (image tags and secrets), starts that again and fails the job.

**Upgrades.** The TeamSpeak image is pinned by version and digest in `deploy/docker-compose.yml` (`6.0.0-beta15`), so a deploy never upgrades it by surprise. Dependabot opens a PR when a new version is published, and the daily security scan opens the issue **TeamSpeak: a newer server image is available** when `latest` moves past the pin (in case Dependabot doesn't jump from a beta to a final release). Merge the PR, or change the tag and digest yourself, to upgrade.

## Common changes, by example

Edit, commit, push to `master`. The deploy does the rest. Check the result in the workflow log.

**Rename the server.** In `config/teamspeak/server-settings.yaml`:

```yaml
server:
  name: "Ghaniza LAN BR"
  welcome-message: "Bem-vindo!"
```

**Add a channel.** Add it to `channels`. The list is in display order:

```yaml
channels:
  - name: "Jogo 3"
    type: "permanent"
```

**Delete or rename a channel.** Remove it from the list (or change its name). The deploy deletes every permanent channel not in the file and moves anyone inside to the default channel. A rename creates a new channel and deletes the old one.

**Create a group with permissions.**

```yaml
groups:
  server:
    - name: "Helper"
      copy-from: "Normal"
      permissions:
        - { name: "i_client_poke_power", value: 50 }
```

**Make someone a moderator.** Put their unique ID in `clients` with the `Moderator` group (example below), or create a privilege key for it ([same steps as Server Admin](#7-become-server-admin-privilege-key), with the `Moderator` group's `sgid`). Moderators can:

- Move people between rooms, and join any room (even full or with a password).
- Kick people from a room or from the server, and poke them.
- Ban for up to one day, see the ban list and lift their own bans.
- Silence someone: add them to `Muted` (no voice, no text). Remove the group to undo. Moving someone to `Lobby` also silences them.
- Invite: give people `Normal` or `Muted` (directly or with a privilege key) and take it away.

They can't act on other moderators or admins, give anyone `Moderator` or `Server Admin`, or change the server, rooms, groups or permissions.

**Give someone a server group.** Find their unique ID (TeamSpeak client: **Tools → Identities**, or ask Roadie `!whoami`), then:

```yaml
clients:
  - identity: "dkSZSqD4XYuZIDWI/CikwQpsRIsH2i1uevOwmNZn2s4="
    server-groups:
      - "Moderator"
```

The person must have connected to the server once. Until then, the applier skips them.

**Set or change the server password.** The password is the Secrets Manager secret `teamspeak6-server-lightsail-server-password` (region `sa-east-1`). The stack creates it with 24 random letters and digits. To see it: **AWS console → Secrets Manager → teamspeak6-server-lightsail-server-password → Retrieve secret value**. The settings file only points at it:

```yaml
server:
  password-secret-ref: "env:TS6_SERVER_PASSWORD"
```

To change the password, **Edit** the secret value in the console (CloudFormation never overwrites it) and run the deploy workflow (**Actions → Deploy → Run workflow**). Letters and digits keep it safe in an invite link. People already connected stay connected. Roadie gets the same password automatically. The deploy fails if the secret is empty or contains a single quote or a line break. Removing the line from the file leaves the current password on the server.

Members of `Normal`, `Moderator`, `Server Admin` and `Roadie` never need the password (`b_virtualserver_join_ignore_password`). Only people still in `Guest` type it.

**Invite someone new.** A new person has no group yet, so they need the password the first time. Nothing in TeamSpeak lets an unknown identity skip it. Two ways:

1. Send a link that carries the password, so they don't type it: `https://tmspk.gg/s/ts.ghanizadev.com?password=<password>`. Encode special characters in the password (a space is `%20`, `&` is `%26`).
2. Or tell them the address `ts.ghanizadev.com` and the password.

Once they are in, give them `Normal` (a moderator can do it in the client, or use a privilege key: [step 7](#7-become-server-admin-privilege-key) with the `Normal` group's `sgid`). From then on they connect without the password, so you can change it after each invite.

**Change the server icon.** Put a PNG in `assets/icons/` (at most 8 KB; 64x64 works well) and point the server at it:

```yaml
server:
  icon-file: "server.png"
```

The applier uploads it into TeamSpeak's file storage and sets it. An unchanged file isn't uploaded again. If the upload fails, the deploy log shows a warning and the deploy carries on.

**Add a banner.** Put the image in `assets/public/` (630x236 fits TeamSpeak 6 best) and point the server at it:

```yaml
server:
  host-banner:
    image-url: "https://ts.ghanizadev.com/assets/banner.png"
    click-through-url: "https://ghanizadev.com"
    mode: "keep-aspect"
```

**Preview without changing anything.** Run the applier in dry-run mode on the host (see [step 5](#5-run-commands-on-the-host)).

**Check the file locally before pushing:**

```sh
npm ci --prefix applier
npm test --prefix applier
node --test tests/*.test.mjs
node applier/src/prepare.mjs config/teamspeak/server-settings.yaml /tmp/server-settings.json
```

**Change a TeamSpeak port.** Edit `config/teamspeak/tsserver.yaml`. If you change 9987 or 30033, also change the Lightsail firewall in `infra/teamspeak6-lightsail.yaml` and the port mapping in `deploy/docker-compose.yml`.

## Administrative access, step by step

There are two levels of access:

- **SSH** to the host: containers, logs, files.
- **WebQuery** (TeamSpeak's HTTP query API): everything the TeamSpeak admin can do, such as privilege keys, server edits and kicks.

The examples use the AWS CLI with the deploy IAM user (the `default` profile on Jean's PC) and region `sa-east-1`.

### 1. Find the server address

```sh
aws cloudformation describe-stacks --stack-name teamspeak6-server-lightsail \
  --region sa-east-1 --query "Stacks[0].Outputs" --output table
```

`StaticIpAddress` is the IP; `ServerAddress` is `ts.ghanizadev.com`. Both work for SSH.

### 2. Get an SSH key

Pick one:

- **Deploy key (recommended).** The private half of the key in the GitHub secret `LIGHTSAIL_SSH_PRIVATE_KEY`, saved as `~/.ssh/ts6-deploy` (on Windows `C:\Users\<you>\.ssh\ts6-deploy`). It logs in as user `deploy`, who can run Docker. If you lost it, make a new pair and follow [Replace the deploy key](#replace-the-deploy-key).
- **Lightsail console.** Lightsail → Instances → `teamspeak6-server-lightsail-host` → **Connect using SSH**. A browser terminal opens as `ubuntu`. Switch to the deploy user with `sudo -iu deploy`. No key needed.

Password logins are turned off on the host.

### 3. Connect with SSH

```sh
ssh -i ~/.ssh/ts6-deploy deploy@ts.ghanizadev.com
```

To shorten this, add to `~/.ssh/config`:

```
Host ts6
  HostName ts.ghanizadev.com
  User deploy
  IdentityFile ~/.ssh/ts6-deploy
```

Then `ssh ts6` is enough. Windows 10 and 11 have `ssh` built in; the same commands work in PowerShell.

### 4. Look around

```sh
cd /srv/ts6/deploy
docker compose ps                       # what is running
docker compose logs -f teamspeak        # server log (Ctrl+C to stop)
docker compose logs --tail 50 roadie    # bot log
docker compose restart roadie           # restart one container
```

### 5. Run commands on the host

The API key is in `/srv/ts6/deploy/.env`, readable by `deploy`. On the host, load it and call WebQuery directly:

```sh
cd /srv/ts6/deploy
export TS6_QUERY_API_KEY=$(grep '^TS6_QUERY_API_KEY=' .env | cut -d= -f2-)

curl -s -X POST http://127.0.0.1:10080/1/serverinfo \
  -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" -d '{}'
```

A good answer has `"status":{"code":0,...}` and the data in `body`. The `1` in the URL is the virtual server ID.

Preview what the settings applier would change, without changing anything:

```sh
docker compose --profile tools run --rm applier --dry-run
```

### 6. Or open WebQuery on your own PC

Open a tunnel and leave the window open:

```sh
ssh -i ~/.ssh/ts6-deploy -N -L 10080:127.0.0.1:10080 deploy@ts.ghanizadev.com
```

In a second terminal, get the API key from Secrets Manager:

```sh
export TS6_QUERY_API_KEY=$(aws secretsmanager get-secret-value --region sa-east-1 \
  --secret-id teamspeak6-server-lightsail-query-admin-api-key \
  --query SecretString --output text --no-cli-pager)

curl -s -X POST http://127.0.0.1:10080/1/serverinfo \
  -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" -d '{}'
```

The same in PowerShell:

```powershell
$env:TS6_QUERY_API_KEY = aws secretsmanager get-secret-value --region sa-east-1 `
  --secret-id teamspeak6-server-lightsail-query-admin-api-key `
  --query SecretString --output text --no-cli-pager

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:10080/1/serverinfo `
  -ContentType application/json -Headers @{ "x-api-key" = $env:TS6_QUERY_API_KEY } -Body '{}'
```

With the tunnel open and `TS6_QUERY_API_KEY` set, the requests in `api/*.http` work from VS Code (REST Client extension). Restart VS Code after setting the variable so it sees it.

You can also run the applier from your PC through the tunnel:

```sh
npm ci --prefix applier
TS6_SETTINGS_FILE=config/teamspeak/server-settings.yaml \
TSSERVER_QUERY_ADMIN_API_KEY=$TS6_QUERY_API_KEY \
node applier/src/apply.mjs --dry-run
```

Leave out `--dry-run` to apply for real.

### 7. Become Server Admin (privilege key)

Every WebQuery request is a `POST` to `http://127.0.0.1:10080/1/<command>` with the two headers above and a JSON body. To save typing, define a small helper once per session (on the host, or on your PC with the tunnel open). `Q <command> '<json>'` sends the request; the body defaults to `{}`:

```sh
Q() {
  local body=${2:-'{}'}
  curl -s -X POST "http://127.0.0.1:10080/1/$1" \
    -H "content-type: application/json" -H "x-api-key: $TS6_QUERY_API_KEY" -d "$body"
  echo
}
```

1. Find the group's ID. Look for `"name":"Server Admin"` with `"type":"1"` and note its `sgid`:

   ```sh
   Q servergrouplist
   ```

2. Create a key for that group (`tokenid1` is the `sgid`, `tokentype` 0 means server group):

   ```sh
   Q privilegekeyadd '{"tokentype":0,"tokenid1":6,"tokenid2":0,"tokendescription":"Admin key for Jean"}'
   ```

   The key is in the `token` field of the answer.

3. In the TeamSpeak client, connect to the server and use **Permissions → Use Privilege Key**. Paste the key. Each key works once.

Keep keys private. To give someone a group without a key, use `clients` in `server-settings.yaml` instead.

On a brand-new database, TeamSpeak also prints a Server Admin key in its first log. You can find it with `docker compose logs teamspeak | grep -i token`.

### 8. Other useful WebQuery commands

```sh
Q serveredit '{"virtualserver_name":"Ghaniza LAN BR"}'   # one-off edit (the next deploy reapplies the file)
Q clientlist                                             # who is online
Q channellist                                            # channels
```

Changes made by hand or in the TeamSpeak client to anything the settings file covers are overwritten on the next deploy.

## Server settings file

`config/teamspeak/server-settings.yaml` is the source of truth for the virtual server. The schema next to it (`server-settings.schema.json`) validates it, and VS Code shows errors while you type. `applier/test/fixtures/example-settings.yaml` shows every field.

What the applier does today:

| Section | Behavior |
| --- | --- |
| `server` | Sets the listed properties. `password-secret-ref: "env:NAME"` sets the server password from environment variable `NAME` (the deploy fills `TS6_SERVER_PASSWORD` from Secrets Manager). `icon-file` uploads a PNG from `assets/icons/` and sets it as the server icon |
| `groups` | Matched by name. Missing groups are created (as a copy of `copy-from`, if given). Listed permissions are added or updated. Unlisted permissions are kept. `grant` is not applied yet |
| `channels` | The file owns the list. Missing channels are created, changed ones edited, order follows the file. **Permanent and semi-permanent channels not in the file are deleted.** Temporary channels are left alone. An empty list changes nothing. Exactly one channel must be `default: true`. Channel `permissions`, `password-secret-ref` and `icon-file` are not applied yet |
| `clients` | Matched by unique ID. Added to the listed server groups, never removed. `nickname` and `channel-groups` are not applied yet |
| `moderation` | Validated, not applied yet |
| `afk` | Not applied by the applier. Read by the AFK mover, see [AFK mover](#afk-mover) |

Rules to remember:

- Built-in group names must match exactly: `Guest`, `Normal`, `Server Admin`, `Channel Admin`. A different spelling creates a new group.
- A client in any server group loses the default `Guest` group. That is why bot groups start with `copy-from: "Guest"`.
- `Lobby` has `needed-talk-power: 1000`, so nobody speaks there; text chat still works.
- Keep passwords and keys out of this file. It is public in the repository. Use `password-secret-ref` for the server password.

`config/teamspeak/tsserver.yaml` holds the TeamSpeak process settings (ports). The database settings come from environment variables in `deploy/docker-compose.yml`; don't add a `database` section to the file.

## AFK mover

The `afk-mover` container moves people who are away into the `AFK` channel, and back to their room when they return. It uses the applier's image and talks to the server through WebQuery with the API key, so it never shows up as a client. It checks every 10 seconds and uses about 50 MB of memory (capped at 128 MB).

The rules live in the `afk` block of `config/teamspeak/server-settings.yaml`. Each one is in minutes, and `0` turns it off:

| Setting | Moves someone when |
| --- | --- |
| `idle-minutes` | They haven't talked or typed for this long |
| `away-minutes` | Their away status has been on this long |
| `sound-muted-minutes` | Their speakers or headphones have been muted (or switched off) this long |
| `mic-muted-minutes` | Their microphone has been muted this long. Off by default, since many people mute just to listen |

With `move-back: true`, someone the mover put in AFK goes back to their old room once the reason is gone: they clear away, or unmute their sound. Someone moved for being idle goes back once they talk or type. Nobody goes back while still away or with the sound muted. People who walk into AFK themselves stay there. Members of `exempt-server-groups` (Roadie) and people in `exempt-channels` (Lobby, where nobody can talk, so everyone looks idle) are never moved. `message` is sent privately when someone is moved. Set `enabled: false` to switch the mover off.

To change a rule, edit the file and open a PR. The deploy recreates the mover so it reads the new file. Its log: `docker compose logs afk-mover` on the host.

The `AFK` channel itself is listed under `channels` like any other room; renaming it means changing `afk.channel` too (validation catches a mismatch).

## Music bot (Roadie)

The `roadie` container runs [TS6 Roadie](https://github.com/knkwebservices/ts6-roadie). It shares the `teamspeak` container's network and connects to `127.0.0.1:9987`. It starts in `Conversa 1` and joins whichever channel calls it.

| What | Where |
| --- | --- |
| Roadie and yt-dlp versions | Build arguments in `bot/Dockerfile` (`ROADIE_VERSION`, `YTDLP_VERSION`) |
| Bot settings (nickname, home channel, admins, cogs) | `bot/config.json`, baked into the image |
| Identity, playlists, state | `/srv/ts6/roadie` on the data disk |
| Permissions | The `Roadie` group in `server-settings.yaml` |

**Update Roadie.** Change `ROADIE_VERSION` in `bot/Dockerfile` and push. Only the bot restarts.

**Add yourself as bot admin.** Send `!whoami` to the bot, put the ID in `admins` in `bot/config.json` and push.

**Keep `identity.json`.** It is the bot's TeamSpeak account. If it is lost, the bot gets a new unique ID; the deploy log prints it (`Roadie identity UID: ...`) so you can update `clients` in `server-settings.yaml`.

### YouTube cookies

YouTube often blocks downloads from cloud addresses ("Sign in to confirm you're not a bot"). Radio streams are not affected. The bot uses a cookies file from the secret `teamspeak6-server-lightsail-roadie-youtube-cookies`. Use a throwaway Google account, never a personal one, and never commit the cookies.

1. Sign in to YouTube in a private window, open `https://www.youtube.com/robots.txt` in the same tab, export the cookies with the "Get cookies.txt LOCALLY" extension, then close the window without signing out ([yt-dlp FAQ](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp)).
2. Save the file in the secret, either in the console (**Secrets Manager → the secret → Retrieve secret value → Edit → Plaintext**) or with:

   ```sh
   aws secretsmanager put-secret-value --region sa-east-1 \
     --secret-id teamspeak6-server-lightsail-roadie-youtube-cookies \
     --secret-string file://cookies.txt
   ```

3. Run the deploy workflow by hand. Only the bot restarts.

Windows line endings are fixed on startup. While the secret holds `none`, the bot runs without cookies.

## Public web server and CVE alarm

Caddy serves the files in `assets/public` at `https://ts.ghanizadev.com/assets/<file>`, and nothing else. It gets and renews its Let's Encrypt certificate by itself. Everything in that folder is public.

**How it is locked down.** If Caddy were broken into, the attacker would only reach those images:

- Image pinned by version and digest (`deploy/docker-compose.yml`). Updates come as reviewed PRs.
- Read-only container, user 10001 (not root), no Linux capabilities, `no-new-privileges`, 128 MB of memory, a quarter of a CPU.
- Its own Docker network. It can't reach TeamSpeak, MariaDB, WebQuery or the bot, and it gets no secrets.
- Only `deploy/web` is mounted, read-only. No directory listing, no admin API, GET and HEAD only.

**CVE alarm.** **Security scan (CVE alarm)** runs every day at 06:00 UTC (and on **Actions → Run workflow**). It scans every image the server runs with Trivy. A CVE that has a fix opens or updates the issue **Security scan: fixable CVEs in the server images** (label `security`, assigned to you, so GitHub emails you), when it is HIGH or CRITICAL in our own images (Roadie, the applier) or CRITICAL in a third-party image (TeamSpeak, Caddy, MariaDB). Lower findings in third-party images only go away when their maintainers rebuild them, so they don't raise the alarm. A clean scan closes the issue. The alarm is informational: the scan never fails, so it never blocks a merge or a deploy. Accepted exceptions live in `.github/trivy/` (see its README), each with an expiry date. Dependabot opens weekly update PRs for the image tags (TeamSpeak, Caddy, MariaDB), npm packages and actions.

**When the alarm fires:**

1. A fix exists: merge the Dependabot PR (or bump the tag and digest in `deploy/docker-compose.yml`). The deploy rolls it out.
2. Caddy is affected and there's no fix yet: use the kill switch.
3. The CVE can't affect us (for example, code Caddy doesn't use for static files): say so on the issue and close it.

**Kill switch.** In `config/parameters.json`, set `PublicWebServer` to `Disabled` and push. The deploy closes ports 80 and 443 and removes the Caddy container. Voice keeps working; only the banner images disappear. Set it back to `Enabled` to turn Caddy on again.

## Maintenance

**Check health.** `docker compose ps` on the host (all `Up`, MariaDB `healthy`; `caddy-init` shows `Exited (0)`, which is normal). The `serverinfo` call in [step 5](#5-run-commands-on-the-host) must return `code 0`.

**Read logs.** `docker compose logs --tail 100 <container>`. Logs are rotated (3 files of 10 MB per container). Host setup logs are in `/var/log/ts6-bootstrap.log`.

**Restart.** `docker compose restart teamspeak` (clients reconnect), or `docker compose restart roadie`. Don't run `docker compose down`: the deploy is the normal way to bring things up, and it also runs the applier.

**Disk space.** `df -h /srv/ts6` and `docker system df`. Each deploy removes unused images.

**OS updates.** Ubuntu installs security updates on its own (`unattended-upgrades`). To reboot: `sudo reboot` from the Lightsail console as `ubuntu`. All containers start again on their own.

**Change instance size or disk size.** Edit `config/parameters.json` (`BundleId`, `DataDiskSizeGb`) and push. List what São Paulo offers with `aws lightsail get-bundles --region sa-east-1`. Changing the bundle may replace the instance; the data disk and static IP stay.

**Don't change the MariaDB password secret.** MariaDB sets the password only when the database is first created, so a new secret value would lock TeamSpeak out.

### Replace the deploy key

1. Make a new pair: `ssh-keygen -t ed25519 -f ts6-deploy -C ts6-deploy -N ""`.
2. In GitHub (**Settings → Environments → Prod**), replace the secret `LIGHTSAIL_SSH_PRIVATE_KEY` with the content of `ts6-deploy` and the variable `LIGHTSAIL_DEPLOY_PUBLIC_KEY` with the line in `ts6-deploy.pub`.
3. The host only reads the key on first boot, so also install it there. Connect with the Lightsail console and run `sudo tee /home/deploy/.ssh/authorized_keys`, paste the public key line, press Enter, then Ctrl+D.

## Backups and recovery

The data disk (database, TeamSpeak files, bot data) is snapshotted every day at 07:00 UTC. Lightsail keeps the last 7. The disk is kept even if the stack is deleted.

**List snapshots:**

```sh
aws lightsail get-auto-snapshots --region sa-east-1 \
  --resource-name teamspeak6-server-lightsail-data
```

**Restore** (for example, after a bad change or a lost instance):

1. Create a disk from a snapshot:

   ```sh
   aws lightsail create-disk-from-snapshot --region sa-east-1 \
     --disk-name ts6-restore --availability-zone sa-east-1a --size-in-gbs 20 \
     --source-disk-name teamspeak6-server-lightsail-data --restore-date 2026-12-11
   ```

2. In the Lightsail console, stop the instance, then under **Instances → Storage** detach the current data disk and attach `ts6-restore`.
3. Start the instance. The disk is found by its label `ts6-data` and mounted at `/srv/ts6`.
4. Run the deploy workflow.

## First-time setup

Only needed for a new AWS account or a rebuilt environment.

1. **Deploy key.** `ssh-keygen -t ed25519 -f ts6-deploy -C ts6-deploy -N ""`. In the repository's `Prod` environment add the secret `LIGHTSAIL_SSH_PRIVATE_KEY` (content of `ts6-deploy`) and the variable `LIGHTSAIL_DEPLOY_PUBLIC_KEY` (the line in `ts6-deploy.pub`). Keep the private key out of the repository.
2. **AWS access.** Create an IAM user, attach `infra/teamspeak6-deploy-policy.json` as its policy, and add its keys as secrets `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus the variable `AWS_REGION` = `sa-east-1`.
3. **Domain.** Create a Route 53 hosted zone for `ghanizadev.com` and point the registrar's name servers at it. Add its ID as the variable `ROUTE53_HOSTED_ZONE_ID`. `TS_DOMAIN_NAME` is optional (default `ts.ghanizadev.com`). Without a zone ID, there is no DNS record and you connect by IP.
4. **Deploy.** Run the workflow. A new instance takes a few minutes to install Docker and mount the disk; the workflow waits for it.
5. **Admin.** Get a Server Admin key ([step 7](#7-become-server-admin-privilege-key)).
6. **Cookies.** Add the YouTube cookies ([YouTube cookies](#youtube-cookies)).
7. **Security alerts.** In **Settings → Code security**, turn on Dependabot alerts and Dependabot security updates. On GitHub, open `caddyserver/caddy` and choose **Watch → Custom → Security alerts**, so Caddy advisories reach you the day they are published.

## Lifecycle: create, update, delete

| Action | How |
| --- | --- |
| Create | [First-time setup](#first-time-setup) |
| Update | Push to `master`. See [How a deploy works](#how-a-deploy-works) |
| Redeploy without changes | **Actions → Deploy TeamSpeak 6 to Lightsail → Run workflow** |
| Stop the server | On the host: `docker compose stop` (the next deploy starts it again) |
| Delete | `aws cloudformation delete-stack --region sa-east-1 --stack-name teamspeak6-server-lightsail`. Deleting needs an admin profile; the deploy policy doesn't allow it. The data disk stays; delete it separately when sure. ECR repositories are not part of the stack |

To delete the kept data disk, its snapshot add-on must go too:

```sh
aws lightsail delete-disk --region sa-east-1 \
  --disk-name teamspeak6-server-lightsail-data --force-delete-add-ons
```

## Known issues and lessons learned

- **Roadie is re-added to its group on every deploy.** The applier doesn't see the existing membership. It is harmless.
- **Lightsail in São Paulo only has `*_3_1` bundles.** `small_3_1` is the 2 GB plan. Older bundle names fail.
- **UserData runs once.** Changing the host setup script in the template doesn't rerun it on an existing instance.
- **Files TeamSpeak reads must be readable by uid 9987.** A `tsserver.yaml` with mode 600 made the server fail with "config parse failed: bad file".
- **The MariaDB SQL path must be absolute** (`/opt/tsserver/sql/create_mariadb/`).
- **Roadie must connect to `127.0.0.1:9987`.** Its TeamSpeak library treats a dotless host name such as `teamspeak` as a myTeamSpeak nickname.
- **`fetch()` can't call port 10080.** It is on the browser blocked-port list, so the applier uses `node:http`.
- **WebQuery answers are strings.** Even numbers come back as `"6"`, inside `body`.
- **The IAM managed-policy size limit is 6,144 characters.** Keep `infra/teamspeak6-deploy-policy.json` short.
- **WebQuery can't transfer files.** `ftinitupload` and the other `ft*` commands answer "command not in api key scope", even with a `manage` key. Icon uploads use the SSH query instead.
- **An icon is `icon_<CRC32>` in channel 0's file storage.** The server may report the ID as a signed number; compare IDs as unsigned.
- **Hosting must stay in Brazil.** The server and all its resources stay in `sa-east-1`.
