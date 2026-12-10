import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

const template = readFileSync(new URL("../infra/teamspeak6-ecs.yaml", import.meta.url), "utf8");
const script = readFileSync(new URL("../scripts/apply-server-settings.mjs", import.meta.url));
const sidecar = template.replace(/^        # /gm, "        ").split("        - Name: apply-server-settings\n")[1];
assert.ok(sidecar, "settings sidecar must exist");
const commandBlock = sidecar.match(/          Command:\n            - -c\n            - \|\n((?:              .*\n)+)/);
assert.ok(commandBlock, "settings sidecar must have a shell command");
const command = commandBlock[1].replace(/^              /gm, "").replace("exec sleep infinity", "exit 0");

test("settings sidecar is disabled in the task definition", () => {
    assert.doesNotMatch(template, /^        - Name: apply-server-settings$/m);
});

test("sidecar executes the deployed script and applies settings", () => {
    const encoded = gzipSync(script).toString("base64");
    assert.ok(encoded.length > 0 && encoded.length <= 4096);
    const preload = `
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        fs.writeFile = async (path, data) => {
            if (path !== "/tmp/ts6-config-applier-ready" || data !== "ready\\n") throw new Error("Unexpected readiness marker");
        };
        syncBuiltinESMExports();
        globalThis.fetch = async (url, options) => {
            if (url !== "http://127.0.0.1:10080/1/serveredit" ||
                options.headers["x-api-key"] !== "test-key" ||
                options.body !== JSON.stringify({ virtualserver_name: "Test server", virtualserver_welcomemessage: "Welcome!" })) {
                throw new Error("Unexpected WebQuery request");
            }
            return new Response(JSON.stringify({ status: { code: 0 } }), { status: 200 });
        };
    `;
    const result = spawnSync("sh", ["-c", command], {
        encoding: "utf8",
        timeout: 5000,
        env: {
            ...process.env,
            NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
            TS6_SETTINGS_SCRIPT_GZIP_BASE64: encoded,
            TS6_SERVER_NAME: "Test server",
            TS6_WELCOME_MESSAGE_BASE64: Buffer.from("Welcome!\n").toString("base64"),
            TSSERVER_QUERY_ADMIN_API_KEY: "test-key",
        },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Successfully applied repository-managed TeamSpeak server name and welcome message/);
});

test("sidecar fails if the deployed script cannot be decompressed", () => {
    const result = spawnSync("sh", ["-c", command], {
        encoding: "utf8",
        env: {
            ...process.env,
            TS6_SETTINGS_SCRIPT_GZIP_BASE64: Buffer.from("invalid gzip").toString("base64"),
        },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /incorrect header check/i);
});

test("settings applier exits unsuccessfully when WebQuery never becomes available", () => {
    const preload = `
        globalThis.fetch = async () => { throw new Error("WebQuery unavailable"); };
        globalThis.setTimeout = (callback) => queueMicrotask(callback);
    `;
    const result = spawnSync(process.execPath, [new URL("../scripts/apply-server-settings.mjs", import.meta.url).pathname], {
        encoding: "utf8",
        timeout: 5000,
        env: {
            ...process.env,
            NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
            TS6_SERVER_NAME: "Test server",
            TS6_WELCOME_MESSAGE_BASE64: Buffer.from("Welcome!").toString("base64"),
            TSSERVER_QUERY_ADMIN_API_KEY: "test-key",
        },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Could not apply TeamSpeak server settings after 30 attempts/);
});
