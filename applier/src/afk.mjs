// AFK mover: a small long-running process that moves idle, away or muted clients into the AFK
// channel, and (optionally) back to where they were once they return. It talks to the server only
// through WebQuery with the admin API key, so it never shows up as a client on the server.
//
// Rules come from the `afk` block of the settings file and are read again on every check, so a
// deploy that changes them takes effect without code changes. Command and property names follow
// TeamSpeak 3 ServerQuery (clientlist, channellist, servergrouplist, clientmove, sendtextmessage).
import { pathToFileURL } from "node:url";
import { loadSettings } from "./source.mjs";
import { createWebQuery, waitForWebQuery } from "./webquery.mjs";

export const AFK_DEFAULTS = {
    enabled: false,
    channel: "AFK",
    "idle-minutes": 30,
    "away-minutes": 5,
    "sound-muted-minutes": 10,
    "mic-muted-minutes": 0,
    "move-back": true,
    "check-seconds": 30,
    "exempt-server-groups": [],
    "exempt-channels": [],
};


/** The `afk` block with defaults filled in. */
export function afkConfig(settings) {
    return { ...AFK_DEFAULTS, ...(settings?.afk ?? {}) };
}

const flag = (value) => String(value ?? "0") === "1";
const minutes = (value) => Math.max(0, Number(value) || 0) * 60_000;

/** One clientlist row in the shape the rules use. */
export function normalizeClient(row) {
    return {
        clid: Number(row.clid),
        cid: Number(row.cid),
        nickname: row.client_nickname ?? "",
        uid: row.client_unique_identifier ?? "",
        query: String(row.client_type ?? "0") === "1",
        idleMs: row.client_idle_time === undefined ? undefined : Number(row.client_idle_time),
        away: flag(row.client_away),
        // A sound device that is switched off counts as muted too.
        soundMuted: flag(row.client_output_muted) || (row.client_output_hardware !== undefined && !flag(row.client_output_hardware)),
        talking: flag(row.client_flag_talking),
        micMuted: flag(row.client_input_muted) || (row.client_input_hardware !== undefined && !flag(row.client_input_hardware)),
        groups: String(row.client_servergroups ?? "")
            .split(",")
            .filter(Boolean)
            .map(Number),
    };
}

/**
 * Decides who to move. Pure: `state` keeps, per client, since when each condition has held
 * (`since`) and where moved clients came from (`movedFrom`); it is updated in place.
 * Returns { moves: [{ clid, cid, nickname, reason, back }], problem }.
 */
export function planAfkMoves({ clients, channels, groups, config, state, now }) {
    const result = { moves: [], problem: undefined };
    const afk = channels.find((channel) => channel.name === config.channel);
    if (!afk) {
        result.problem = `AFK channel "${config.channel}" does not exist`;
        return result;
    }
    const channelIds = new Set(channels.map((channel) => channel.cid));
    const exemptChannels = new Set(
        channels.filter((channel) => config["exempt-channels"].includes(channel.name)).map((channel) => channel.cid),
    );
    const exemptGroups = new Set(
        groups.filter((group) => config["exempt-server-groups"].includes(group.name)).map((group) => group.sgid),
    );

    const online = new Set();
    for (const client of clients) {
        if (client.query) continue;
        online.add(client.clid);
        const since = state.since.get(client.clid) ?? {};
        const conditions = {
            away: client.away,
            soundMuted: client.soundMuted,
            micMuted: client.micMuted,
        };
        for (const [name, holds] of Object.entries(conditions)) {
            if (holds) since[name] ??= now;
            else delete since[name];
        }
        state.since.set(client.clid, since);

        if (client.groups.some((sgid) => exemptGroups.has(sgid))) continue;

        if (client.cid === afk.cid) {
            const moved = state.movedFrom.get(client.clid);
            if (moved === undefined) continue;
            if (config["move-back"] && isBack(client, moved, config)) {
                state.movedFrom.delete(client.clid);
                if (channelIds.has(moved.cid)) {
                    result.moves.push({ clid: client.clid, cid: moved.cid, nickname: client.nickname, reason: "back", back: true });
                }
            } else if (client.idleMs !== undefined) {
                moved.lastIdleMs = client.idleMs;
            }
            continue;
        }
        // Left the AFK channel on their own (or was moved by someone): forget where they came from.
        state.movedFrom.delete(client.clid);
        if (exemptChannels.has(client.cid)) continue;

        const reason = afkReason(client, since, config, now);
        if (reason) {
            state.movedFrom.set(client.clid, { cid: client.cid, reason, lastIdleMs: client.idleMs });
            result.moves.push({ clid: client.clid, cid: afk.cid, nickname: client.nickname, reason, back: false });
        }
    }
    // Clients that left the server.
    for (const clid of [...state.since.keys()]) if (!online.has(clid)) state.since.delete(clid);
    for (const clid of [...state.movedFrom.keys()]) if (!online.has(clid)) state.movedFrom.delete(clid);
    return result;
}

/**
 * Whether a client the mover put in AFK has returned. Nobody returns while away or with the sound
 * muted (or the microphone, when that rule is on). Beyond that, someone moved for being away or
 * muted is back as soon as that is undone; someone moved for being idle is back once they do
 * something: they are talking, or their idle time went down since the last check.
 */
export function isBack(client, moved, config) {
    if (client.away || client.soundMuted) return false;
    if (minutes(config["mic-muted-minutes"]) > 0 && client.micMuted) return false;
    if (moved.reason !== "idle") return true;
    if (client.talking) return true;
    return client.idleMs !== undefined && moved.lastIdleMs !== undefined && client.idleMs < moved.lastIdleMs;
}

function afkReason(client, since, config, now) {
    const rules = [
        ["away", "away", since.away],
        ["sound-muted", "sound muted", since.soundMuted],
        ["mic-muted", "microphone muted", since.micMuted],
    ];
    for (const [key, label, start] of rules) {
        const limit = minutes(config[`${key}-minutes`]);
        if (limit > 0 && start !== undefined && now - start >= limit) return label;
    }
    const idleLimit = minutes(config["idle-minutes"]);
    if (idleLimit > 0 && client.idleMs !== undefined && client.idleMs >= idleLimit) return "idle";
    return undefined;
}

/** Reads the server once and returns what planAfkMoves needs. */
export async function readServer(client) {
    const [clientRows, channelRows, groupRows] = await Promise.all([
        client.call("clientlist", { "-uid": "", "-away": "", "-voice": "", "-times": "", "-groups": "" }),
        client.call("channellist"),
        client.call("servergrouplist"),
    ]);
    return {
        clients: clientRows.map(normalizeClient),
        channels: channelRows.map((row) => ({ cid: Number(row.cid), name: row.channel_name })),
        groups: groupRows.map((row) => ({ sgid: Number(row.sgid), name: row.name })),
    };
}

/** One check: read the server, move whoever the rules pick. Returns the moves made. */
export async function checkOnce(client, config, state, { now = Date.now(), log = console.log } = {}) {
    const server = await readServer(client);
    // TeamSpeak 6's clientlist fields are not verified yet; say so once instead of failing quietly.
    if (!state.warnedIdle && server.clients.some((c) => !c.query && c.idleMs === undefined)) {
        log("::warning::clientlist did not return client_idle_time; the idle rule and moving back cannot work.");
        state.warnedIdle = true;
    }
    const { moves, problem } = planAfkMoves({ ...server, config, state, now });
    if (problem) {
        if (state.lastProblem !== problem) log(`::warning::${problem}; nobody is moved until it does.`);
        state.lastProblem = problem;
        return [];
    }
    state.lastProblem = undefined;
    for (const move of moves) {
        try {
            await client.call("clientmove", { clid: move.clid, cid: move.cid });
            log(move.back
                ? `Moved "${move.nickname}" back from AFK`
                : `Moved "${move.nickname}" to AFK (${move.reason})`);
            if (!move.back && config.message) {
                await client.call("sendtextmessage", { targetmode: 1, target: move.clid, msg: config.message })
                    .catch((error) => log(`Could not message "${move.nickname}": ${error.message}`));
            }
        } catch (error) {
            // Undo the bookkeeping so the next check tries again.
            if (!move.back) state.movedFrom.delete(move.clid);
            log(`Could not move "${move.nickname}": ${error.message}`);
        }
    }
    return moves;
}

export function newState() {
    return { since: new Map(), movedFrom: new Map(), lastProblem: undefined };
}

async function main() {
    const client = createWebQuery({
        baseUrl: process.env.TS6_WEBQUERY_URL ?? "http://127.0.0.1:10080",
        apiKey: process.env.TSSERVER_QUERY_ADMIN_API_KEY,
        serverId: Number(process.env.TS6_VIRTUAL_SERVER_ID ?? 1),
    });
    const state = newState();
    let wasEnabled;
    await waitForWebQuery(client, { attempts: 1_000_000, delayMs: 5000 });
    console.log("AFK mover connected to WebQuery");
    for (;;) {
        let config = afkConfig({});
        try {
            config = afkConfig(await loadSettings());
            if (config.enabled !== wasEnabled) {
                console.log(config.enabled
                    ? `AFK mover on: channel "${config.channel}", idle ${config["idle-minutes"]} min, away ${config["away-minutes"]} min, sound muted ${config["sound-muted-minutes"]} min, mic muted ${config["mic-muted-minutes"]} min (0 = off)`
                    : "AFK mover off (afk.enabled is false)");
                wasEnabled = config.enabled;
            }
            if (config.enabled) await checkOnce(client, config, state);
        } catch (error) {
            console.error(`AFK check failed: ${error.message}`);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.max(5, Number(config["check-seconds"]) || 30) * 1000));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.on("SIGTERM", () => process.exit(0));
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
