import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { applySettings } from "../src/apply.mjs";
import { changedProperties, desiredServerProperties, passwordMark, resolveSecretRef, serverPasswordChange, UNLIMITED } from "../src/server-props.mjs";
import { serializeSettings, validateSettings } from "../src/settings.mjs";
import { loadSettings } from "../src/source.mjs";
import { createServer } from "node:http";
import { createWebQuery } from "../src/webquery.mjs";
import { iconFileProblems } from "../src/icons.mjs";

// A full example exercising every section; the repository file mirrors the live server.
const settingsPath = fileURLToPath(new URL("./fixtures/example-settings.yaml", import.meta.url));
const repoSettings = () => parse(readFileSync(settingsPath, "utf8"));
const liveSettingsPath = fileURLToPath(new URL("../../config/teamspeak/server-settings.yaml", import.meta.url));
const noGroups = { serverGroups: new Map(), channelGroups: new Map() };
// The example file reads the server password from env:TS6_SERVER_PASSWORD, as the deploy does.
process.env.TS6_SERVER_PASSWORD ??= "fixture-password";

/**
 * A stateful fake WebQuery. `state` holds server info and groups; `overrides` maps command
 * names to a fixed body, or to undefined to make the command fail. Records every call.
 */
function fakeWebQuery({ info = {}, serverGroups = [], channelGroups = [], channels = [], clients = [], overrides = {} } = {}) {
    const state = {
        info: { ...info },
        channels: channels.map((c) => ({ pid: 0, channel_order: 0, channel_flag_permanent: 1, channel_flag_semi_permanent: 0, ...c })),
        clients: clients.map((c) => ({ groups: [], ...c })),
        groups: {
            server: serverGroups.map((g) => ({ type: "1", perms: [], ...g })),
            channel: channelGroups.map((g) => ({ type: "1", perms: [], ...g })),
        },
    };
    const group = (kind, id) => state.groups[kind].find((g) => g.id === Number(id));
    const addGroup = (kind, name) => {
        const id = 100 + state.groups.server.length + state.groups.channel.length;
        state.groups[kind].push({ id, name, type: "1", perms: [] });
        return id;
    };
    const setPerm = (kind, id, { permsid, permvalue, permnegated = 0, permskip = 0 }) => {
        const perms = group(kind, id).perms.filter((p) => p.permsid !== permsid);
        perms.push({ permsid, permvalue: String(permvalue), permnegated: String(permnegated), permskip: String(permskip) });
        group(kind, id).perms = perms;
    };
    const fail = (code, message) => {
        throw Object.assign(new Error(message), { code });
    };
    const clientByDbId = (cldbid) => state.clients.find((c) => c.cldbid === Number(cldbid)) ?? fail(512, "invalid clientID");
    const copyGroup = (kind, sourceId, name) => {
        const id = addGroup(kind, name);
        group(kind, id).perms = group(kind, sourceId).perms.map((p) => ({ ...p }));
        return id;
    };
    const channel = (cid) => state.channels.find((c) => c.cid === Number(cid));
    const setDefault = (body, cid) => {
        if (String(body.channel_flag_default) === "1") state.channels.forEach((c) => (c.channel_flag_default = c.cid === cid ? 1 : 0));
    };
    const deleteChannel = (cid) => {
        state.channels.filter((c) => c.pid === cid).forEach((c) => deleteChannel(c.cid));
        state.channels = state.channels.filter((c) => c.cid !== cid);
    };
    const handlers = {
        channellist: () => state.channels.map((c) => ({
            cid: String(c.cid), pid: String(c.pid), channel_order: String(c.channel_order), channel_name: c.channel_name,
            channel_flag_permanent: String(c.channel_flag_permanent), channel_flag_semi_permanent: String(c.channel_flag_semi_permanent),
        })),
        channelinfo: ({ cid }) => [Object.fromEntries(Object.entries(channel(cid)).map(([k, v]) => [k, String(v)]))],
        channelcreate: ({ cpid, ...body }) => {
            const cid = 1000 + state.channels.length;
            state.channels.push({ ...body, cid, pid: Number(cpid) });
            setDefault(body, cid);
            return [{ cid: String(cid) }];
        },
        channeledit: ({ cid, ...body }) => Object.assign(channel(cid), body) && setDefault(body, Number(cid)) && [],
        channeldelete: ({ cid }) => deleteChannel(Number(cid)) ?? [],
        serverinfo: () => [state.info],
        serveredit: (body) => Object.assign(state.info, body) && [],
        servergrouplist: () => state.groups.server.map((g) => ({ sgid: String(g.id), name: g.name, type: g.type })),
        channelgrouplist: () => state.groups.channel.map((g) => ({ cgid: String(g.id), name: g.name, type: g.type })),
        servergroupadd: (body) => [{ sgid: String(addGroup("server", body.name)) }],
        channelgroupadd: (body) => [{ cgid: String(addGroup("channel", body.name)) }],
        servergrouppermlist: (body) => group("server", body.sgid).perms,
        channelgrouppermlist: (body) => group("channel", body.cgid).perms,
        servergroupaddperm: ({ sgid, ...perm }) => setPerm("server", sgid, perm) ?? [],
        channelgroupaddperm: ({ cgid, ...perm }) => setPerm("channel", cgid, perm) ?? [],
        servergroupcopy: (body) => [{ sgid: String(copyGroup("server", body.ssgid, body.name)) }],
        channelgroupcopy: (body) => [{ cgid: String(copyGroup("channel", body.scgid, body.name)) }],
        clientgetdbidfromuid: ({ cluid }) => {
            const found = state.clients.find((c) => c.uid === cluid) ?? fail(1281, "database empty result set");
            return [{ cluid, cldbid: String(found.cldbid) }];
        },
        servergroupsbyclientid: ({ cldbid }) => {
            const found = clientByDbId(cldbid);
            if (found.groups.length === 0) fail(1281, "database empty result set");
            return found.groups.map((sgid) => ({ sgid: String(sgid), cldbid: String(cldbid), name: group("server", sgid)?.name ?? "" }));
        },
        servergroupaddclient: ({ sgid, cldbid }) => {
            const found = clientByDbId(cldbid);
            if (found.groups.includes(Number(sgid))) fail(2561, "duplicate entry");
            found.groups.push(Number(sgid));
            return [];
        },
    };
    const calls = [];
    const fetch = async (url, options) => {
        const command = url.split("/").pop();
        const body = JSON.parse(options.body);
        calls.push({ url, command, headers: options.headers, body });
        const handler = command in overrides ? overrides[command] : handlers[command];
        if (handler === undefined) return Response.json({ status: { code: 1538, message: "invalid command" } });
        let result;
        try {
            result = typeof handler === "function" ? handler(body) : handler;
        } catch (error) {
            return Response.json({ status: { code: error.code ?? 1, message: error.message } });
        }
        return Response.json({ status: { code: 0, message: "ok" }, body: result });
    };
    const commands = (name) => calls.filter((call) => call.command === name);
    return { calls, commands, state, client: createWebQuery({ baseUrl: "http://127.0.0.1:10080/", apiKey: "test-key", fetch }) };
}

test("the repository and example settings files are valid and serialize to stable JSON", () => {
    assert.deepEqual(validateSettings(parse(readFileSync(liveSettingsPath, "utf8"))), []);
    assert.deepEqual(validateSettings(repoSettings()), []);
    const first = serializeSettings(repoSettings());
    assert.deepEqual(JSON.parse(first.json), repoSettings());
    assert.equal(serializeSettings(repoSettings()).sha256, first.sha256, "same content, same hash");
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
});

test("settings are read from the local file", async () => {
    assert.deepEqual(await loadSettings({ TS6_SETTINGS_FILE: settingsPath }), repoSettings());
    await assert.rejects(loadSettings({}), /TS6_SETTINGS_FILE is required/);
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
    assert.equal(properties.virtualserver_upload_quota, "4294967295", "quotas use the 32-bit unlimited value");
    assert.equal(properties.virtualserver_weblist_enabled, 0);
    assert.equal(properties.virtualserver_log_query, 0);
    assert.equal(properties.virtualserver_log_client, 1);
    assert.equal(properties.virtualserver_password, undefined, "the password is handled by serverPasswordChange");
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

test("server password comes from env:NAME and is sent only when it differs", () => {
    const server = { "password-secret-ref": "env:TS_PW" };
    const env = { TS_PW: "s3cret pass$" };
    assert.deepEqual(serverPasswordChange(server, {}, env), { virtualserver_password: "s3cret pass$" });
    // TeamSpeak stores base64(SHA-1(password)).
    const hashed = "uVcRPV1t9BKdC+Cv5/dzKZdo3LM=";
    assert.equal(createHash("sha1").update("s3cret pass$").digest("base64"), hashed);
    assert.deepEqual(serverPasswordChange(server, { virtualserver_password: hashed }, env), {});
    assert.deepEqual(serverPasswordChange(server, { virtualserver_password: "old-hash" }, env), { virtualserver_password: "s3cret pass$" });
    assert.deepEqual(serverPasswordChange({}, {}, env), {}, "no reference leaves the password alone");
    assert.throws(() => resolveSecretRef("env:TS_PW", {}), /set TS_PW/);
    assert.throws(() => resolveSecretRef("env:TS_PW", { TS_PW: "" }), /set TS_PW/);
    assert.throws(() => resolveSecretRef("secret://x", env), /expected env:NAME/);
});

test("a saved mark stops the salted TeamSpeak 6 hash from looking like a new password", () => {
    const server = { "password-secret-ref": "env:TS_PW" };
    const env = { TS_PW: "s3cret pass$" };
    const current = { virtualserver_password: "tFFnvlj/CMHgral720jBbv9A+kU=" };
    assert.deepEqual(serverPasswordChange(server, current, env), { virtualserver_password: "s3cret pass$" }, "no mark: sent again");
    const mark = passwordMark(current.virtualserver_password, "s3cret pass$");
    assert.deepEqual(serverPasswordChange(server, current, env, mark), {});
    assert.deepEqual(serverPasswordChange(server, current, { TS_PW: "rotated" }, mark), { virtualserver_password: "rotated" }, "a rotated secret is sent");
    assert.deepEqual(serverPasswordChange(server, { virtualserver_password: "changed-by-hand" }, env, mark), { virtualserver_password: "s3cret pass$" }, "a password changed on the server is put back");
    assert.deepEqual(serverPasswordChange(server, { virtualserver_password: "" }, env, passwordMark("", "s3cret pass$")), { virtualserver_password: "s3cret pass$" }, "no password on the server");
});

test("the password is sent once, then remembered in the state folder", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "applier-state-"));
    const overrides = {};
    const fake = fakeWebQuery({ info: { virtualserver_name: "Example Community Server" }, overrides });
    // Like TeamSpeak 6: serverinfo returns a salted hash, not the password.
    overrides.serveredit = (body) => {
        const { virtualserver_password: password, ...rest } = body;
        Object.assign(fake.state.info, rest);
        if (password !== undefined) fake.state.info.virtualserver_password = createHash("sha1").update(`salt${password}`).digest("base64");
        return [];
    };
    const env = { TS6_SERVER_PASSWORD: "hunter2-secret", TS6_STATE_DIR: stateDir };
    const run = () => applySettings(repoSettings(), fake.client, { log: () => {}, env });
    assert.ok("virtualserver_password" in (await run()));
    const saved = readFileSync(join(stateDir, "server-password.mark"), "utf8");
    assert.ok(!saved.includes("hunter2-secret"));
    assert.ok(!("virtualserver_password" in (await run())), "second run leaves the password alone");
    env.TS6_SERVER_PASSWORD = "rotated-secret";
    assert.ok("virtualserver_password" in (await run()), "a rotated secret is sent");
    assert.ok(!("virtualserver_password" in (await run())));
    rmSync(stateDir, { recursive: true, force: true });
});

test("a missing password secret stops the apply before anything changes", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Old name" } });
    await assert.rejects(applySettings(repoSettings(), fake.client, { log: () => {}, env: {} }), /TS6_SERVER_PASSWORD/);
    assert.equal(fake.commands("serveredit").length, 0);
});

test("the password goes out in serveredit but never in the log", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Example Community Server" } });
    const lines = [];
    await applySettings(repoSettings(), fake.client, { log: (line) => lines.push(line), env: { TS6_SERVER_PASSWORD: "hunter2-secret" } });
    assert.equal(fake.commands("serveredit")[0].body.virtualserver_password, "hunter2-secret");
    assert.ok(lines.some((line) => line.includes("virtualserver_password")));
    assert.ok(!lines.join("\n").includes("hunter2-secret"));
});

test("only changed properties are sent", () => {
    const changes = changedProperties(
        { virtualserver_name: "A", virtualserver_maxclients: 64, virtualserver_weblist_enabled: 0 },
        { virtualserver_name: "A", virtualserver_maxclients: "32", virtualserver_weblist_enabled: "0" },
    );
    assert.deepEqual(changes, { virtualserver_maxclients: 64 });
});

test("apply sends one serveredit with the differences, authenticated with the API key", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Old name", virtualserver_maxclients: "64" } });
    const changes = await applySettings(repoSettings(), fake.client, { log: () => {} });

    assert.equal(changes.virtualserver_name, "Example Community Server");
    assert.equal(changes.virtualserver_maxclients, undefined);
    const edits = fake.commands("serveredit");
    assert.equal(edits.length, 1);
    assert.equal(edits[0].url, "http://127.0.0.1:10080/1/serveredit");
    assert.equal(edits[0].headers["x-api-key"], "test-key");
    assert.deepEqual(edits[0].body, changes);
});

test("missing groups are created with their permissions, and default groups point at them", async () => {
    const fake = fakeWebQuery({
        serverGroups: [{ id: 8, name: "Guests" }, { id: 2, name: "Guests", type: "0" }],
        channelGroups: [{ id: 4, name: "Voice" }],
    });
    const changes = await applySettings(repoSettings(), fake.client, { log: () => {} });

    assert.deepEqual(fake.commands("servergroupadd").map((c) => c.body), [{ name: "Administrators", type: 1 }]);
    assert.deepEqual(fake.commands("channelgroupadd").map((c) => c.body), [{ name: "Channel Operators", type: 1 }]);
    const admins = fake.state.groups.server.find((g) => g.name === "Administrators");
    assert.deepEqual(
        admins.perms.map((p) => [p.permsid, p.permvalue]).sort(),
        [["b_virtualserver_modify_name", "1"], ["i_client_kick_from_server_power", "75"], ["i_group_sort_id", "100"]],
    );
    const operators = fake.state.groups.channel.find((g) => g.name === "Channel Operators");
    assert.ok(fake.commands("channelgroupaddperm").every((c) => !("permnegated" in c.body)), "channel groups take no negate/skip");
    assert.equal(changes.virtualserver_default_server_group, 8, "the regular group wins over a query group of the same name");
    assert.equal(changes.virtualserver_default_channel_admin_group, operators.id);
});

test("a second run changes nothing", async () => {
    const fake = fakeWebQuery({ serverGroups: [{ id: 8, name: "Guests" }], channelGroups: [{ id: 4, name: "Voice" }] });
    await applySettings(repoSettings(), fake.client, { log: () => {} });
    const callsAfterFirstRun = fake.calls.length;

    const changes = await applySettings(repoSettings(), fake.client, { log: () => {} });
    assert.deepEqual(changes, {});
    const writes = fake.calls.slice(callsAfterFirstRun).filter((c) => /add|edit/.test(c.command));
    assert.deepEqual(writes, []);
});

test("changed permission values are updated and unlisted permissions are left alone", async () => {
    const fake = fakeWebQuery({
        serverGroups: [{ id: 8, name: "Guests", perms: [
            { permsid: "i_client_max_channel_subscriptions", permvalue: "5", permnegated: "0", permskip: "0" },
            { permsid: "b_unlisted", permvalue: "1", permnegated: "0", permskip: "0" },
        ] }],
    });
    await applySettings(repoSettings(), fake.client, { log: () => {} });
    const guests = fake.state.groups.server.find((g) => g.id === 8);
    assert.equal(guests.perms.find((p) => p.permsid === "i_client_max_channel_subscriptions").permvalue, "10");
    assert.ok(guests.perms.some((p) => p.permsid === "b_unlisted"), "additive: nothing is removed");
});

test("dry run and unchanged settings send no writes", async () => {
    const settings = { version: 1, server: { name: "Same" }, groups: { server: [], channel: [] }, channels: [] };
    const fake = fakeWebQuery({ info: { virtualserver_name: "Same" } });
    assert.deepEqual(await applySettings(settings, fake.client, { log: () => {} }), {});

    settings.server.name = "Different";
    settings.groups.server = [{ name: "New", "sort-order": 5, permissions: [] }];
    const log = [];
    await applySettings(settings, fake.client, { dryRun: true, log: (m) => log.push(m) });
    assert.deepEqual(fake.calls.filter((c) => /add|edit/.test(c.command)), []);
    assert.match(log.join("\n"), /Would create server group "New"/);
    assert.match(log.join("\n"), /Would change 1 server property/);
});

const lobbySettings = () => ({
    version: 1,
    server: { name: "Same" },
    groups: { server: [], channel: [] },
    channels: [
        { name: "Lobby", type: "permanent", default: true, "needed-talk-power": 1000 },
        { name: "Conversa 1", type: "permanent", children: [{ name: "Sub", type: "semi-permanent" }] },
        { name: "Jogo 1", type: "permanent", "max-clients": 5 },
    ],
});

test("channels are created in order, unlisted permanent channels are deleted, and temporary ones kept", async () => {
    const fake = fakeWebQuery({
        info: { virtualserver_name: "Same" },
        channels: [
            { cid: 1, channel_name: "Default Channel", channel_flag_default: 1 },
            { cid: 2, channel_name: "Jogo 1", channel_order: 1, channel_flag_maxclients_unlimited: 1 },
            { cid: 3, channel_name: "Old child", pid: 2 },
            { cid: 4, channel_name: "Someone's room", channel_flag_permanent: 0 },
        ],
    });
    const log = [];
    await applySettings(lobbySettings(), fake.client, { log: (m) => log.push(m) });

    const byName = (name) => fake.state.channels.find((c) => c.channel_name === name);
    assert.deepEqual(fake.state.channels.map((c) => c.channel_name).sort(), ["Conversa 1", "Jogo 1", "Lobby", "Someone's room", "Sub"]);
    assert.equal(byName("Lobby").channel_flag_default, 1);
    assert.equal(byName("Lobby").channel_needed_talk_power, 1000);
    assert.equal(byName("Lobby").channel_order, 0);
    assert.equal(byName("Conversa 1").channel_order, byName("Lobby").cid);
    assert.equal(byName("Sub").pid, byName("Conversa 1").cid);
    assert.equal(byName("Jogo 1").cid, 2, "an existing channel is edited, not recreated");
    assert.equal(byName("Jogo 1").channel_order, byName("Conversa 1").cid);
    assert.equal(byName("Jogo 1").channel_maxclients, 5);
    assert.deepEqual(fake.commands("channeldelete").map((c) => c.body), [{ cid: 1, force: 1 }, { cid: 3, force: 1 }]);
    assert.match(log.join("\n"), /Deleting channel "Default Channel"/);

    const callsAfterFirstRun = fake.calls.length;
    await applySettings(lobbySettings(), fake.client, { log: () => {} });
    const writes = fake.calls.slice(callsAfterFirstRun).filter((c) => /create|edit|delete/.test(c.command));
    assert.deepEqual(writes, [], "a second run changes nothing");
});

test("an empty channels list never deletes, and a dry run only reports", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Same" }, channels: [{ cid: 1, channel_name: "Default Channel", channel_flag_default: 1 }] });
    await applySettings({ ...lobbySettings(), channels: [] }, fake.client, { log: () => {} });
    const log = [];
    await applySettings(lobbySettings(), fake.client, { dryRun: true, log: (m) => log.push(m) });
    assert.deepEqual(fake.calls.filter((c) => /create|edit|delete/.test(c.command)), []);
    assert.match(log.join("\n"), /Would create channel "Sub"/);
    assert.match(log.join("\n"), /Would delete channel "Default Channel"/);
});

test("codec and quality are set on existing channels and left alone once they match", async () => {
    const fake = fakeWebQuery({
        info: { virtualserver_name: "Same" },
        channels: [{ cid: 1, channel_name: "Lobby", channel_flag_default: 1, channel_needed_talk_power: 1000, channel_codec: 4, channel_codec_quality: 6 }],
    });
    const settings = { ...lobbySettings(), channels: [{ name: "Lobby", type: "permanent", default: true, "needed-talk-power": 1000, codec: "opus-voice", "codec-quality": 10 }] };
    const log = [];
    await applySettings(settings, fake.client, { log: (m) => log.push(m) });
    assert.deepEqual(fake.commands("channeledit").map((c) => c.body), [{ cid: 1, channel_codec_quality: 10 }]);
    assert.match(log.join("\n"), /Changing channel_codec_quality on channel "Lobby"/);

    const callsAfterFirstRun = fake.calls.length;
    await applySettings(settings, fake.client, { log: () => {} });
    assert.deepEqual(fake.calls.slice(callsAfterFirstRun).filter((c) => /edit/.test(c.command)), []);
});

test("validation requires exactly one permanent default channel", () => {
    const settings = lobbySettings();
    settings.channels[0].default = false;
    assert.ok(validateSettings(settings).some((p) => p.includes("exactly one channel as default")));
    settings.channels[0].default = true;
    settings.channels[0].type = "semi-permanent";
    assert.ok(validateSettings(settings).some((p) => p.includes("must be permanent")));
});

// A minimal settings object with one copied server group and one client in it.
const botSettings = (identity = "bot-uid=") => ({
    version: 1,
    server: { name: "Same" },
    groups: {
        server: [
            { name: "Guest", permissions: [] },
            { name: "Bot", "copy-from": "Guest", permissions: [{ name: "i_client_talk_power", value: 75 }] },
        ],
        channel: [],
    },
    channels: [],
    clients: [{ identity, nickname: "Bot", "server-groups": ["Bot"] }],
});
const guestPerm = { permsid: "b_virtualserver_client_list", permvalue: "1", permnegated: "0", permskip: "0" };

test("copy-from creates the group as a copy of another, then sets its listed permissions", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Same" }, serverGroups: [{ id: 8, name: "Guest", perms: [guestPerm] }] });
    await applySettings(botSettings(), fake.client, { log: () => {} });

    assert.deepEqual(fake.commands("servergroupcopy").map((c) => c.body), [{ ssgid: 8, tsgid: 0, name: "Bot", type: 1 }]);
    assert.deepEqual(fake.commands("servergroupadd"), []);
    const bot = fake.state.groups.server.find((g) => g.name === "Bot");
    assert.deepEqual(bot.perms.map((p) => [p.permsid, p.permvalue]).sort(), [["b_virtualserver_client_list", "1"], ["i_client_talk_power", "75"]]);

    await applySettings(botSettings(), fake.client, { log: () => {} });
    assert.equal(fake.commands("servergroupcopy").length, 1, "an existing group is not copied again");
});

test("clients are added to their server groups by unique identity, once", async () => {
    const fake = fakeWebQuery({
        info: { virtualserver_name: "Same" },
        serverGroups: [{ id: 8, name: "Guest" }],
        clients: [{ uid: "bot-uid=", cldbid: 5 }],
    });
    const log = [];
    await applySettings(botSettings(), fake.client, { log: (m) => log.push(m) });
    const botGroup = fake.state.groups.server.find((g) => g.name === "Bot").id;
    assert.deepEqual(fake.commands("servergroupaddclient").map((c) => c.body), [{ sgid: botGroup, cldbid: 5 }]);
    assert.deepEqual(fake.state.clients[0].groups, [botGroup]);
    assert.match(log.join("\n"), /Adding client "Bot" \(bot-uid=\) to server group "Bot"/);
    assert.match(log.join("\n"), /Not applied: nickname/);

    await applySettings(botSettings(), fake.client, { log: () => {} });
    assert.equal(fake.commands("servergroupaddclient").length, 1, "a member is not added again");
});

test("an identity the server has not seen is skipped, and a dry run adds nobody", async () => {
    const fake = fakeWebQuery({ info: { virtualserver_name: "Same" }, serverGroups: [{ id: 8, name: "Guest" }] });
    const log = [];
    await applySettings(botSettings("never-connected="), fake.client, { log: (m) => log.push(m) });
    assert.deepEqual(fake.commands("servergroupaddclient"), []);
    assert.match(log.join("\n"), /Skipped client "Bot" \(never-connected=\): the server has not seen this identity/);

    const dry = fakeWebQuery({ info: { virtualserver_name: "Same" }, serverGroups: [{ id: 8, name: "Guest" }], clients: [{ uid: "bot-uid=", cldbid: 5 }] });
    const dryLog = [];
    await applySettings(botSettings(), dry.client, { dryRun: true, log: (m) => dryLog.push(m) });
    assert.deepEqual(dry.calls.filter((c) => /add|edit|copy/.test(c.command)), []);
    assert.match(dryLog.join("\n"), /Would create server group "Bot" as a copy of "Guest"/);
    assert.match(dryLog.join("\n"), /Would add client "Bot" \(bot-uid=\) to new server group "Bot"/);
});

test("copy-from must name another group of the same kind in the file", () => {
    const settings = botSettings();
    settings.groups.server[1]["copy-from"] = "Admins";
    assert.deepEqual(validateSettings(settings), ['/groups/server/1 copies unknown server group "Admins"']);
    settings.groups.server[1]["copy-from"] = "Bot";
    assert.deepEqual(validateSettings(settings), ["/groups/server/1 copies itself"]);
});

test("the repository file puts Roadie in its own group, copied from Guest", () => {
    const live = parse(readFileSync(liveSettingsPath, "utf8"));
    const roadie = live.groups.server.find((g) => g.name === "Roadie");
    assert.equal(roadie["copy-from"], "Guest");
    const perms = new Map(roadie.permissions.map((p) => [p.name, p.value]));
    assert.equal(perms.get("i_channel_join_power"), 75);
    assert.ok(perms.get("i_client_talk_power") < 1000, "Roadie must not be able to talk in Lobby");
    const bot = live.clients.find((c) => c["server-groups"]?.includes("Roadie"));
    assert.match(bot.identity, /^[A-Za-z0-9+/]+=*$/, "a base64 TeamSpeak unique ID");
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
    const fake = fakeWebQuery({ overrides: { serveredit: undefined } });
    await assert.rejects(applySettings(repoSettings(), fake.client, { log: () => {} }), /serveredit failed with code 1538/);
});

test("prepare CLI writes minified JSON, prints its hash, and rejects invalid files", (t) => {
    const script = fileURLToPath(new URL("../src/prepare.mjs", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "prepare-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "settings.json");

    const ok = spawnSync(process.execPath, [script, settingsPath, output], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const json = readFileSync(output, "utf8");
    assert.deepEqual(JSON.parse(json), repoSettings());
    assert.equal(ok.stdout, serializeSettings(repoSettings()).sha256);

    const bad = spawnSync(process.execPath, [script, fileURLToPath(new URL("../package.json", import.meta.url)), output], { encoding: "utf8" });
    assert.equal(bad.status, 1);
});

test("prepare CLI checks icon files with --icons", (t) => {
    const script = fileURLToPath(new URL("../src/prepare.mjs", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "prepare-icons-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "settings.json");
    const icons = fileURLToPath(new URL("./fixtures/icons", import.meta.url));
    const ok = spawnSync(process.execPath, [script, "--icons", icons, settingsPath, output], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const missing = spawnSync(process.execPath, [script, "--icons", dir, settingsPath, output], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /server\.png not found in assets\/icons/);
});

test("the live settings file's icons exist and fit TeamSpeak's limit", () => {
    const icons = fileURLToPath(new URL("../../assets/icons", import.meta.url));
    assert.deepEqual(iconFileProblems(parse(readFileSync(liveSettingsPath, "utf8")), icons), []);
});

test("the default transport reaches WebQuery on port 10080, which fetch() refuses", async (t) => {
    const received = [];
    const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
            received.push({ url: request.url, key: request.headers["x-api-key"], body: JSON.parse(body) });
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ status: { code: 0, message: "ok" }, body: [{ virtualserver_name: "Live" }] }));
        });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(10080, "127.0.0.1", resolve));
    t.after(() => server.close());

    await assert.rejects(fetch("http://127.0.0.1:10080/1/serverinfo", { method: "POST" }), /fetch failed/);
    const client = createWebQuery({ baseUrl: "http://127.0.0.1:10080", apiKey: "test-key" });
    assert.deepEqual(await client.call("serverinfo"), [{ virtualserver_name: "Live" }]);
    assert.deepEqual(received, [{ url: "/1/serverinfo", key: "test-key", body: {} }]);
});
