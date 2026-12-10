import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../scripts/forward-webquery.sh", import.meta.url);

function runScript(t, overrides = {}) {
    const dir = mkdtempSync(join(tmpdir(), "webquery-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "session-manager-plugin"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "aws"), `#!/bin/sh
case "$1 $2" in
  "ecs list-tasks") printf '%s\\n' "$MOCK_TASKS" ;;
  "ecs describe-tasks") printf '%s\\n' "$MOCK_RUNTIME" ;;
  "ssm start-session") printf '%s\\n' "$@" > "$CALL_FILE" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });

    const callFile = join(dir, "call");
    const result = spawnSync("bash", [script.pathname], {
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            MOCK_TASKS: "arn:aws:ecs:region:account:task/cluster/task-id",
            MOCK_RUNTIME: "runtime-id",
            CALL_FILE: callFile,
            ...overrides,
        },
    });
    return { result, callFile };
}

test("forwards WebQuery to the running container", (t) => {
    const { result, callFile } = runScript(t);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(callFile, "utf8").split("\n");
    assert.ok(args.includes("ecs:teamspeak6-server-cluster_task-id_runtime-id"));
    assert.ok(args.includes("AWS-StartPortForwardingSession"));
    assert.deepEqual(JSON.parse(args[args.indexOf("--parameters") + 1]), {
        portNumber: ["10080"],
        localPortNumber: ["10080"],
    });
});

test("refuses to choose between multiple service tasks", (t) => {
    const { result } = runScript(t, { MOCK_TASKS: "task-one\ttask-two" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Expected exactly one running service task, found 2/);
});

test("reports a missing task or container runtime", (t) => {
    const noTask = runScript(t, { MOCK_TASKS: "" }).result;
    assert.notEqual(noTask.status, 0);
    assert.match(noTask.stderr, /found 0/);

    const noRuntime = runScript(t, { MOCK_RUNTIME: "None" }).result;
    assert.notEqual(noRuntime.status, 0);
    assert.match(noRuntime.stderr, /runtime ID is unavailable/);
});
