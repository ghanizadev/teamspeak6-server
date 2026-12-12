import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const template = read("infra/teamspeak6-lightsail.yaml");
const compose = read("deploy/docker-compose.yml");
const deployScript = read("deploy/deploy.sh");
const workflow = read(".github/workflows/deploy.yml");

test("the host only exposes voice, file transfer, SSH and the web server", () => {
    const ports = [...template.matchAll(/- Protocol: (\w+)\n\s+FromPort: (\d+)/g)].map((m) => `${m[1]}/${m[2]}`);
    assert.deepEqual(ports, ["udp/9987", "tcp/30033", "tcp/22", "tcp/80", "tcp/443"]);
});

test("ports 80 and 443 close when the web server kill switch is off", () => {
    assert.match(template, /WebEnabled: !Equals \[!Ref PublicWebServer, Enabled\]/);
    const web = [...template.matchAll(/- !If\n\s+- WebEnabled\n\s+- Protocol: tcp\n\s+FromPort: (\d+)[\s\S]*?- !Ref AWS::NoValue/g)].map((m) => m[1]);
    assert.deepEqual(web, ["80", "443"]);
    const parameters = JSON.parse(read("config/parameters.json"));
    assert.ok(parameters.some((p) => p.ParameterKey === "PublicWebServer"), "PublicWebServer must be in config/parameters.json");
    assert.match(workflow, /TS6_PUBLIC_WEB=\$\(jq -r .*PublicWebServer/);
    assert.match(deployScript, /docker compose --profile web rm --stop --force caddy caddy-init/);
});

test("Caddy is locked down", () => {
    const caddy = compose.split("  caddy:\n")[1].split("\n\n")[0];
    assert.match(caddy, /image: caddy:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}/);
    assert.match(caddy, /profiles: \["web"\]/);
    assert.match(caddy, /user: "10001:10001"/);
    assert.match(caddy, /read_only: true/);
    assert.match(caddy, /cap_drop: \[ALL\]/);
    assert.doesNotMatch(caddy, /cap_add/);
    assert.match(caddy, /no-new-privileges:true/);
    assert.match(caddy, /networks: \[web\]/);
    assert.doesNotMatch(caddy, /network_mode|secrets|TS6_QUERY|PASSWORD/);
    // Only the Caddyfile and the public images, read-only, plus its certificate volume.
    const mounts = [...caddy.split("    volumes:\n")[1].split("    tmpfs:")[0].matchAll(/^      - (\S+)$/gm)].map((m) => m[1]);
    assert.deepEqual(mounts, ["./web/Caddyfile:/etc/caddy/Caddyfile:ro", "./web:/srv/web:ro", "caddy-data:/data"]);
    const caddyfile = read("deploy/web/Caddyfile");
    assert.match(caddyfile, /admin off/);
    assert.match(caddyfile, /root \* \/srv\/web\/public/);
    assert.doesNotMatch(caddyfile, /browse/);
});

test("caddy-init can rerun once Caddy owns its certificate folders", () => {
    // Without DAC_READ_SEARCH, root can't walk Caddy's 0700 folders and every deploy after the first fails.
    const init = compose.split("\n  caddy-init:\n")[1];
    assert.match(init, /cap_add: \[CHOWN, DAC_READ_SEARCH\]/);
    assert.match(init, /network_mode: none/);
});

test("the deploy ships a fresh copy of the public images", () => {
    assert.match(workflow, /cp -R assets\/public deploy\/web\/public/);
    assert.match(workflow, /rm -rf \/srv\/ts6\/deploy\/web\/public \/srv\/ts6\/deploy\/icons && tar xzf/);
    assert.match(workflow, /cp -R assets\/icons deploy\/icons/);
    assert.match(workflow, /"assets\/public\/\*\*"/);
});

test("data lives on a retained disk with daily snapshots", () => {
    assert.match(template, /DataDisk:\n\s+Type: AWS::Lightsail::Disk\n\s+DeletionPolicy: Retain/);
    assert.match(template, /AddOnType: AutoSnapshot/);
    assert.match(template, /- DiskName: !Ref DataDisk/);
});

test("the DNS record is optional and points at the static IP", () => {
    assert.match(template, /HasDnsRecord: !Not \[!Equals \[!Ref HostedZoneId, ""\]\]/);
    assert.match(template, /DnsRecord:\n\s+Type: AWS::Route53::RecordSet\n\s+Condition: HasDnsRecord/);
    assert.match(template, /- !GetAtt StaticIp\.IpAddress/);
});

test("every third-party image is pinned by version and digest", () => {
    for (const name of ["teamspeaksystems/teamspeak6-server", "caddy"]) {
        assert.match(compose, new RegExp(`image: ${name}:[0-9][^@\\s]*@sha256:[0-9a-f]{64}`), name);
    }
    assert.doesNotMatch(compose, /:latest/);
});

test("the SSH query (icon uploads) stays inside the TeamSpeak container", () => {
    const teamspeak = compose.split("\n  teamspeak:\n")[1].split("\n\n")[0];
    assert.match(teamspeak, /TSSERVER_QUERY_SSH_ENABLED: "1"/);
    assert.match(teamspeak, /TSSERVER_QUERY_SSH_IP: 127\.0\.0\.1/);
    assert.match(teamspeak, /TSSERVER_QUERY_SSH_ALLOW_GUEST: "0"/);
    assert.doesNotMatch(compose, /10022:10022/);
    assert.match(template, /QueryAdminPassword:\n    Type: AWS::SecretsManager::Secret/);
    assert.match(workflow, /::add-mask::\$QUERY_ADMIN_PASSWORD/);
    const applier = compose.split("\n  applier:\n")[1];
    assert.match(applier, /network_mode: service:teamspeak/);
    assert.match(applier, /\.\/icons:\/icons:ro/);
});

test("WebQuery is published on host loopback only", () => {
    assert.match(compose, /"127\.0\.0\.1:10080:10080\/tcp"/);
    assert.doesNotMatch(compose, /"10080:10080/);
});

test("TeamSpeak uses MariaDB and waits for it", () => {
    assert.match(compose, /TSSERVER_DATABASE_PLUGIN: mariadb/);
    assert.match(compose, /TSSERVER_DATABASE_SQL_CREATE_PATH: \/opt\/tsserver\/sql\/create_mariadb\//);
    assert.match(compose, /depends_on:\n\s+mariadb:\n\s+condition: service_healthy/);
});

test("the applier runs on demand inside the TeamSpeak network", () => {
    const applier = compose.split("  applier:\n")[1];
    assert.match(applier, /profiles: \["tools"\]/);
    assert.match(applier, /network_mode: service:teamspeak/);
    assert.match(applier, /TS6_WEBQUERY_URL: http:\/\/127\.0\.0\.1:10080/);
});

test("deploys start MariaDB before TeamSpeak", () => {
    const db = deployScript.indexOf("docker compose up -d --wait mariadb");
    const start = deployScript.indexOf("docker compose up -d --remove-orphans");
    assert.ok(db > 0 && start > db, "MariaDB must be up before the server starts");
    assert.doesNotMatch(deployScript, /db-ready/);
});

test("the workflow never prints secrets and ships the settings as a file", () => {
    assert.match(workflow, /::add-mask::\$QUERY_KEY/);
    assert.match(workflow, /::add-mask::\$DB_PASSWORD/);
    assert.match(workflow, /prepare\.mjs --icons assets\/icons config\/teamspeak\/server-settings\.yaml deploy\/server-settings\.json/);
    assert.match(workflow, /ssh ts6 \/srv\/ts6\/deploy\/deploy\.sh/);
});

test("the mounted config files stay readable by the container users", () => {
    assert.match(deployScript, /chmod 644 tsserver\.yaml server-settings\.json/);
    assert.match(workflow, /chmod 644 deploy\/tsserver\.yaml/);
});

test("the bot reaches the server on loopback and the deploy checks that it joined", () => {
    const roadie = compose.split("  roadie:\n")[1].split("\n\n")[0];
    assert.match(roadie, /network_mode: service:teamspeak/);
    assert.match(roadie, /TSBOT_SERVER_ADDRESS: 127\.0\.0\.1:9987/);
    assert.match(deployScript, /Roadie joined the server/);
});

test("a new cookies value restarts the bot", () => {
    assert.match(workflow, /ROADIE_COOKIES_SHA=\$\(sha256sum deploy\/secrets\/youtube-cookies\.txt/);
    assert.match(compose, /YTDLP_COOKIES_SHA: \$\{ROADIE_COOKIES_SHA:-\}/);
});

test("the server password comes from Secrets Manager and reaches the applier and Roadie", () => {
    assert.match(template, /ServerPassword:\n    Type: AWS::SecretsManager::Secret/);
    assert.match(workflow, /TS6_SERVER_PASSWORD="\$\(secret "\$\(output ServerPasswordSecretName\)"\)"/);
    assert.match(workflow, /::add-mask::\$TS6_SERVER_PASSWORD/);
    assert.match(workflow, /prepare\.mjs --check-secrets/);
    assert.match(workflow, /echo "TS6_SERVER_PASSWORD='\$\{TS6_SERVER_PASSWORD\}'"/);
    const applier = compose.split("  applier:\n")[1];
    assert.match(applier, /TS6_SERVER_PASSWORD: \$\{TS6_SERVER_PASSWORD:-\}/);
    const roadie = compose.split("  roadie:\n")[1].split("\n\n")[0];
    assert.match(roadie, /TSBOT_SERVER_PASSWORD: \$\{TS6_SERVER_PASSWORD:-\}/);
});

test("the applier keeps its password mark in a volume the node user owns", () => {
    const applier = compose.split("  applier:\n")[1].split("\n\n")[0];
    assert.match(applier, /TS6_STATE_DIR: \/state/);
    assert.match(applier, /- applier-state:\/state\n/);
    assert.match(compose, /\n  applier-state: \{\}\n/);
    assert.match(read("applier/Dockerfile"), /mkdir \/state && chown node:node \/state\nUSER node/);
});
