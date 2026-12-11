import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const template = readFileSync(new URL("../infra/teamspeak6-ecs.yaml", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
const sidecar = template.split("          - Name: settings-applier\n")[1]?.split("          - !Ref AWS::NoValue")[0];

test("settings applier sidecar is conditional, non-essential and reads WebQuery on loopback", () => {
    assert.ok(sidecar, "settings-applier container must exist");
    assert.match(template, /HasApplier: !Not \[!Equals \[!Ref ApplierImage, ""\]\]/);
    assert.match(sidecar, /Essential: false/);
    assert.match(sidecar, /ContainerName: teamspeak6\n\s+Condition: START/);
    assert.match(sidecar, /Value: !Ref ServerSettingsGzipBase64/);
    assert.match(sidecar, /Value: http:\/\/127\.0\.0\.1:10080/);
    assert.match(sidecar, /Name: TSSERVER_QUERY_ADMIN_API_KEY\n\s+ValueFrom: !Ref TeamSpeakQueryApiKey/);
    assert.doesNotMatch(sidecar, /RestartPolicy/, "the applier runs once and must not be restarted");
});

test("settings parameter is capped at the CloudFormation limit", () => {
    assert.match(template, /ServerSettingsGzipBase64:\n\s+Type: String\n\s+Default: ""\n\s+MaxLength: 4096/);
});

test("deploy workflow passes the encoded settings and applier image", () => {
    assert.match(workflow, /"ApplierImage=\$\{\{ steps\.applier\.outputs\.image \}\}"/);
    assert.match(workflow, /"ServerSettingsGzipBase64=\$\{\{ steps\.settings\.outputs\.encoded \}\}"/);
    assert.match(workflow, /- "config\/teamspeak\/server-settings\.yaml"/);
    assert.doesNotMatch(workflow, /tsserver\.yaml\)" +mapfile/, "each shell command needs its own line");
});
