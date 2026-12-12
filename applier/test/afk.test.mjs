import assert from "node:assert/strict";
import { test } from "node:test";
import { afkConfig, checkOnce, newState, normalizeClient, planAfkMoves } from "../src/afk.mjs";
import { validateSettings } from "../src/settings.mjs";

const channels = [
    { cid: 1, name: "Lobby" },
    { cid: 2, name: "Conversa 1" },
    { cid: 9, name: "AFK" },
];
const groups = [
    { sgid: 7, name: "Normal" },
    { sgid: 10, name: "Roadie" },
];
const config = afkConfig({
    afk: { enabled: true, channel: "AFK", "idle-minutes": 30, "away-minutes": 10, "sound-muted-minutes": 15, "exempt-server-groups": ["Roadie"] },
});
const MIN = 60_000;

const row = (overrides) => ({
    clid: "5",
    cid: "2",
    client_nickname: "Ana",
    client_type: "0",
    client_idle_time: "0",
    client_away: "0",
    client_output_muted: "0",
    client_input_muted: "0",
    client_servergroups: "7",
    ...overrides,
});
const plan = (rows, state, now, cfg = config) =>
    planAfkMoves({ clients: rows.map(normalizeClient), channels, groups, config: cfg, state, now });

test("moves a client idle past idle-minutes, and not before", () => {
    const state = newState();
    assert.deepEqual(plan([row({ client_idle_time: String(29 * MIN) })], state, 0).moves, []);
    const { moves } = plan([row({ client_idle_time: String(30 * MIN) })], state, 1);
    assert.deepEqual(moves, [{ clid: 5, cid: 9, nickname: "Ana", reason: "idle", back: false }]);
    assert.equal(state.movedFrom.get(5).cid, 2);
});

test("away and sound-muted count from when the mover first saw them", () => {
    const state = newState();
    assert.deepEqual(plan([row({ client_away: "1" })], state, 0).moves, []);
    assert.deepEqual(plan([row({ client_away: "1" })], state, 9 * MIN).moves, []);
    assert.equal(plan([row({ client_away: "1" })], state, 10 * MIN).moves[0].reason, "away");

    const muted = newState();
    plan([row({ client_output_muted: "1" })], muted, 0);
    assert.equal(plan([row({ client_output_muted: "1" })], muted, 15 * MIN).moves[0].reason, "sound muted");

    // Unmuting in between restarts the clock.
    const flapping = newState();
    plan([row({ client_output_muted: "1" })], flapping, 0);
    plan([row()], flapping, 10 * MIN);
    plan([row({ client_output_muted: "1" })], flapping, 11 * MIN);
    assert.deepEqual(plan([row({ client_output_muted: "1" })], flapping, 20 * MIN).moves, []);
});

test("a muted microphone alone is ignored unless mic-muted-minutes is set", () => {
    const state = newState();
    plan([row({ client_input_muted: "1" })], state, 0);
    assert.deepEqual(plan([row({ client_input_muted: "1" })], state, 120 * MIN).moves, []);

    const strict = { ...config, "mic-muted-minutes": 5 };
    const other = newState();
    plan([row({ client_input_muted: "1" })], other, 0, strict);
    assert.equal(plan([row({ client_input_muted: "1" })], other, 5 * MIN, strict).moves[0].reason, "microphone muted");
});

test("never moves bots, query clients, exempt channels or people already in AFK", () => {
    const state = newState();
    const idle = String(999 * MIN);
    const rows = [
        row({ clid: "1", client_servergroups: "10", client_idle_time: idle }),
        row({ clid: "2", client_type: "1", client_idle_time: idle }),
        row({ clid: "3", cid: "9", client_idle_time: idle }),
    ];
    assert.deepEqual(plan(rows, state, 0).moves, []);
    const exempt = { ...config, "exempt-channels": ["Conversa 1"] };
    assert.deepEqual(plan([row({ client_idle_time: idle })], newState(), 0, exempt).moves, []);
});

test("someone moved for being idle goes back once they do something", () => {
    const state = newState();
    plan([row({ client_idle_time: String(31 * MIN) })], state, 0);
    // Still idle in AFK: stays.
    assert.deepEqual(plan([row({ cid: "9", client_idle_time: String(32 * MIN) })], state, MIN).moves, []);
    // Idle time went down (they typed or talked): goes back.
    const { moves } = plan([row({ cid: "9", client_idle_time: String(5 * MIN) })], state, 2 * MIN);
    assert.deepEqual(moves, [{ clid: 5, cid: 2, nickname: "Ana", reason: "back", back: true }]);
    assert.equal(state.movedFrom.has(5), false);

    // Talking right at the check counts too.
    const talking = newState();
    plan([row({ client_idle_time: String(31 * MIN) })], talking, 0);
    assert.equal(plan([row({ cid: "9", client_idle_time: String(32 * MIN), client_flag_talking: "1" })], talking, MIN).moves[0].back, true);
});

test("someone moved for muted sound goes back on unmuting, even with a high idle time", () => {
    const state = newState();
    plan([row({ client_output_muted: "1" })], state, 0);
    assert.equal(plan([row({ client_output_muted: "1" })], state, 15 * MIN).moves[0].reason, "sound muted");
    // Still muted in AFK: stays.
    assert.deepEqual(plan([row({ cid: "9", client_output_muted: "1", client_idle_time: String(16 * MIN) })], state, 16 * MIN).moves, []);
    // Unmuted, still quiet: back.
    const { moves } = plan([row({ cid: "9", client_idle_time: String(17 * MIN) })], state, 17 * MIN);
    assert.deepEqual(moves, [{ clid: 5, cid: 2, nickname: "Ana", reason: "back", back: true }]);
});

test("someone moved for being away stays while away, and goes back when it is cleared", () => {
    const state = newState();
    plan([row({ client_away: "1" })], state, 0);
    plan([row({ client_away: "1" })], state, 10 * MIN);
    assert.deepEqual(plan([row({ cid: "9", client_away: "1" })], state, 11 * MIN).moves, []);
    assert.equal(plan([row({ cid: "9" })], state, 12 * MIN).moves[0].back, true);
});

test("does not move back people who went to AFK on their own, or when move-back is off", () => {
    assert.deepEqual(plan([row({ cid: "9" })], newState(), 0).moves, []);
    const off = { ...config, "move-back": false };
    const state = newState();
    plan([row({ client_idle_time: String(31 * MIN) })], state, 0, off);
    assert.deepEqual(plan([row({ cid: "9" })], state, MIN, off).moves, []);
});

test("forgets clients that leave, and reports a missing AFK channel", () => {
    const state = newState();
    plan([row({ client_away: "1" })], state, 0);
    plan([], state, MIN);
    assert.equal(state.since.size, 0);
    const missing = planAfkMoves({ clients: [], channels: [], groups, config, state, now: 0 });
    assert.match(missing.problem, /AFK channel "AFK" does not exist/);
});

test("checkOnce reads the server through WebQuery and moves with clientmove", async () => {
    const calls = [];
    const client = {
        async call(command, parameters) {
            calls.push([command, parameters]);
            if (command === "clientlist") return [row({ client_idle_time: String(40 * MIN) })];
            if (command === "channellist") return channels.map((c) => ({ cid: String(c.cid), channel_name: c.name }));
            if (command === "servergrouplist") return groups.map((g) => ({ sgid: String(g.sgid), name: g.name }));
            return [];
        },
    };
    const logs = [];
    await checkOnce(client, { ...config, message: "bye" }, newState(), { now: 0, log: (line) => logs.push(line) });
    assert.deepEqual(calls.find(([c]) => c === "clientmove")[1], { clid: 5, cid: 9 });
    assert.deepEqual(calls.find(([c]) => c === "sendtextmessage")[1], { targetmode: 1, target: 5, msg: "bye" });
    assert.deepEqual(logs, ['Moved "Ana" to AFK (idle)']);
});

test("settings validation checks the afk block's names", () => {
    const settings = {
        version: 1,
        server: { name: "x" },
        groups: { server: [{ name: "Roadie", permissions: [] }], channel: [] },
        channels: [{ name: "Lobby", type: "permanent", default: true }, { name: "AFK", type: "permanent" }],
        afk: { enabled: true, channel: "AFK", "exempt-server-groups": ["Roadie"] },
    };
    assert.deepEqual(validateSettings(settings), []);
    settings.afk = { enabled: true, channel: "Nope", "exempt-server-groups": ["Bots"], "exempt-channels": ["Lobby"] };
    assert.deepEqual(validateSettings(settings), [
        '/afk/channel names unknown channel "Nope"',
        '/afk/exempt-server-groups names unknown server group "Bots"',
    ]);
    settings.afk = { enabled: true, channel: "Lobby" };
    assert.deepEqual(validateSettings(settings), ["/afk/channel must not be the default channel"]);
});
