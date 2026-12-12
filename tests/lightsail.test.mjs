import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const template = read("infra/teamspeak6-lightsail.yaml");
const compose = read("deploy/docker-compose.yml");
const deployScript = read("deploy/deploy.sh");
const workflow = read(".github/workflows/deploy.yml");

test("the host only exposes voice, file transfer and SSH", () => {
    const ports = [...template.matchAll(/- Protocol: (\w+)\n\s+FromPort: (\d+)/g)].map((m) => `${m[1]}/${m[2]}`);
    assert.deepEqual(ports, ["udp/9987", "tcp/30033", "tcp/22"]);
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
    assert.match(workflow, /prepare\.mjs config\/teamspeak\/server-settings\.yaml deploy\/server-settings\.json/);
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
