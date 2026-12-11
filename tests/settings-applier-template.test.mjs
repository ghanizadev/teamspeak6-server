import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const template = readFileSync(new URL("../infra/teamspeak6-ecs.yaml", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
const sidecar = template.split("          - Name: settings-applier\n")[1]?.split("          - !Ref AWS::NoValue")[0];

test("settings applier sidecar is conditional, non-essential and reads WebQuery on loopback", () => {
    assert.ok(sidecar, "settings-applier container must exist");
    assert.match(template, /HasApplier: !And\n\s+- !Not \[!Equals \[!Ref ApplierImage, ""\]\]\n\s+- !Not \[!Equals \[!Ref ServerSettingsBucket, ""\]\]/);
    assert.match(sidecar, /Essential: false/);
    assert.match(sidecar, /ContainerName: teamspeak6\n\s+Condition: START/);
    assert.match(sidecar, /Name: TS6_SETTINGS_S3_VERSION\n\s+Value: !Ref ServerSettingsVersion/);
    assert.match(sidecar, /Value: http:\/\/127\.0\.0\.1:10080/);
    assert.match(sidecar, /Name: TSSERVER_QUERY_ADMIN_API_KEY\n\s+ValueFrom: !Ref TeamSpeakQueryApiKey/);
    assert.doesNotMatch(sidecar, /RestartPolicy/, "the applier runs once and must not be restarted");
});

test("the task role may read only the settings object", () => {
    assert.match(template, /PolicyName: ReadServerSettings[\s\S]+?- s3:GetObjectVersion\n\s+Resource: !Sub "arn:\$\{AWS::Partition\}:s3:::\$\{ServerSettingsBucket\}\/\$\{ServerSettingsKey\}"/);
});

test("deploy workflow passes the settings version and applier image", () => {
    assert.match(workflow, /"ApplierImage=\$\{\{ steps\.applier\.outputs\.image \}\}"/);
    assert.match(workflow, /"ServerSettingsVersion=\$\{\{ steps\.upload\.outputs\.version \}\}"/);
    assert.match(workflow, /if \[ "\$CURRENT_SHA" = "\$SHA256" \]/, "unchanged settings must not create a new S3 version");
    assert.match(workflow, /- "config\/teamspeak\/server-settings\.yaml"/);
    assert.doesNotMatch(workflow, /tsserver\.yaml\)" +mapfile/, "each shell command needs its own line");
});
