import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { applySettings } from "../src/apply.mjs";
import { changedProperties, desiredServerProperties, UNLIMITED } from "../src/server-props.mjs";
import { decodeSettings, encodeSettings, MAX_ENCODED_LENGTH, validateSettings } from "../src/settings.mjs";
import { createWebQuery } from "../src/webquery.mjs";

const settingsPath = fileURLToPath(new URL("../../config/teamspeak/server-settings.yaml", import.meta.url));
const repoSettings = () => parse(readFileSync(settingsPath, "utf8"));
const noGroups = { serverGroups: new Map(), channelGroups: new Map() };

/** A fake WebQuery: `handlers` maps command names to the body they return. Records every call. */
function fakeWebQuery(handlers) {
    const calls = [];
    const fetch = async (url, options) => {
        const command = url.split("/").pop();
        calls.push({ url, command, headers: options.headers, body: JSON.parse(options.body) });
        const handler = handlers[command];
        if (!handler) return Response.json({ status: { code: 1538, message: "invalid command" } });
        const body = typeof handler === "function" ? handler(JSON.parse(options.body)) : handler;
        return Response.json({ status: { code: 0, message: "ok" }, body });
    };
    return { calls, client: createWebQuery({ baseUrl: "http://127.0.0.1:10080/", apiKey: "test-key", fetch }) };
}

test("the repository settings file is valid and fits in a CloudFormation parameter", () => {
    assert.deepEqual(validateSettings(repoSettings()), []);
    const encoded = encodeSettings(repoSettings());
    assert.ok(encoded.length <= MAX_ENCODED_LENGTH, `${encoded.length} characters`);
    assert.deepEqual(decodeSettings(encoded), repoSettings());
});

test("validation reports schema errors and unknown group references", () => {
    const settings = repoSettings();
    settings.server["max-clients"] = 0;
    settings.server["default-groups"].server = "Nobody";
    settings.clients[0]["server-groups"] = ["Ghosts"];
    const schemaProblems = validateSettings(settings);
    assert.ok(schemaProblems.some((p) => p.includes("/server/max-clients")), schemaProblems.join("\n"));

    settings.server["max-clients"] = 64;
    const referenceProblems = validateSettings(settings);
    assert.ok(referenceProblems.some((p) => p.includes('"Nobody"')));
    assert.ok(referenceProblems.some((p) => p.includes('"Ghosts"')));
});

test("server block maps to virtualserver properties", () => {
    const properties = desiredServerProperties(repoSettings().server, noGroups);
    assert.equal(properties.virtualserver_name, "Example Community Server");
    assert.equal(properties.virtualserver_maxclients, 64);
    assert.equal(properties.virtualserver_codec_encryption_mode, 0);
    assert.equal(properties.virtualserver_hostmessage_mode, 2);
    assert.equal(properties.virtualserver_hostbanner_mode, 2);
    assert.equal(properties.virtualserver_max_upload_total_bandwidth, UNLIMITED);
    assert.equal(properties.virtualserver_weblist_enabled, 0);
    assert.equal(properties.virtualserver_log_query, 0);
    assert.equal(properties.virtualserver_log_client, 1);
    assert.equal(properties.virtualserver_password, undefined, "secrets are never sent in phase 1");
});

test("default groups resolve by name and are skipped with a warning when missing", () => {
    const warnings = [];
    const properties = desiredServerProperties(
        repoSettings().server,
        { serverGroups: new Map([["Guests", 8]]), channelGroups: new Map([["Voice", 4]]) },
        (message) => warnings.push(message),
    );
    assert.equal(properties.virtualserver_default_server_group, 8);
    assert.equal(properties.virtualserver_default_channel_group, 4);
    assert.equal(properties.virtualserver_default_channel_admin_group, undefined);
    assert.match(warnings.join("\n"), /Channel Operators/);
});

test("only changed properties are sent", () => {
    const changes = changedProperties(
        { virtualserver_name: "A", virtualserver_maxclients: 64, virtualserver_weblist_enabled: 0 },
        { virtualserver_name: "A", virtualserver_maxclients: "32", virtualserver_weblist_enabled: "0" },
    );
    assert.deepEqual(changes, { virtualserver_maxclients: 64 });
});

test("apply sends one serveredit with the differences, authenticated with the API key", async () => {
    const { calls, client } = fakeWebQuery({
        serverinfo: [{ virtualserver_name: "Old name", virtualserver_maxclients: "64" }],
        servergrouplist: [{ sgid: "8", name: "Guests" }],
        channelgrouplist: [{ cgid: "4", name: "Voice" }, { cgid: "5", name: "Channel Operators" }],
        serveredit: [],
    });
    const changes = await applySettings(repoSettings(), client, { log: () => {} });

    assert.equal(changes.virtualserver_name, "Example Community Server");
    assert.equal(changes.virtualserver_maxclients, undefined);
    const edits = calls.filter((call) => call.command === "serveredit");
    assert.equal(edits.length, 1);
    assert.equal(edits[0].url, "http://127.0.0.1:10080/1/serveredit");
    assert.equal(edits[0].headers["x-api-key"], "test-key");
    assert.deepEqual(edits[0].body, changes);
});

test("dry run and unchanged settings send no serveredit", async () => {
    const settings = { version: 1, server: { name: "Same" }, groups: { server: [], channel: [] }, channels: [] };
    const { calls, client } = fakeWebQuery({ serverinfo: [{ virtualserver_name: "Same" }] });
    assert.deepEqual(await applySettings(settings, client, { log: () => {} }), {});

    settings.server.name = "Different";
    await applySettings(settings, client, { dryRun: true, log: () => {} });
    assert.equal(calls.filter((call) => call.command === "serveredit").length, 0);
});

test("apply waits for WebQuery, then fails if it never answers", async () => {
    let attempts = 0;
    const fetch = async () => {
        attempts++;
        throw new Error("connection refused");
    };
    const client = createWebQuery({ baseUrl: "http://127.0.0.1:10080", apiKey: "k", fetch });
    await assert.rejects(
        applySettings(repoSettings(), client, { log: () => {}, waitOptions: { attempts: 3, delayMs: 0 } }),
        /did not become available/,
    );
    assert.equal(attempts, 3);
});

test("a non-zero WebQuery status fails the apply", async () => {
    const { client } = fakeWebQuery({
        serverinfo: [{}],
        servergrouplist: [],
        channelgrouplist: [],
        serveredit: undefined,
    });
    await assert.rejects(applySettings(repoSettings(), client, { log: () => {} }), /serveredit failed with code 1538/);
});

test("encode CLI prints the parameter value and rejects invalid files", () => {
    const script = fileURLToPath(new URL("../src/encode.mjs", import.meta.url));
    const ok = spawnSync(process.execPath, [script, settingsPath], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(decodeSettings(ok.stdout), repoSettings());

    const bad = spawnSync(process.execPath, [script, fileURLToPath(new URL("../package.json", import.meta.url))], { encoding: "utf8" });
    assert.equal(bad.status, 1);
});
