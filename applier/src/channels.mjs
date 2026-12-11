// Makes the server's permanent and semi-permanent channels match the `channels` block.
// Unlike groups, channels are fully owned by the file: a permanent or semi-permanent channel that
// the file does not list is deleted (with force, so anyone inside moves to the default channel).
// Temporary channels that users create are left alone. An empty `channels` list changes nothing,
// so a missing block can never wipe the server.
//
// Channels are matched by name under the same parent. Renaming a channel in the file therefore
// creates a new channel and deletes the old one. Command and property names follow TeamSpeak 3
// ServerQuery (channellist, channelinfo, channelcreate, channeledit, channeldelete).

const CODECS = { "opus-voice": 4, "opus-music": 5 };
const TYPE_FLAGS = {
    permanent: { channel_flag_permanent: 1, channel_flag_semi_permanent: 0 },
    "semi-permanent": { channel_flag_permanent: 0, channel_flag_semi_permanent: 1 },
    temporary: { channel_flag_permanent: 0, channel_flag_semi_permanent: 0 },
};
const DEFERRED_FIELDS = {
    "password-secret-ref": "channel passwords are not implemented yet",
    "icon-file": "icons are not implemented yet",
};

/** Siblings in the order they should appear: by sort-order when given, otherwise file order. */
export function orderedSiblings(channels) {
    return channels
        .map((channel, index) => ({ channel, index }))
        .sort((a, b) => (a.channel["sort-order"] ?? a.index) - (b.channel["sort-order"] ?? b.index) || a.index - b.index)
        .map(({ channel }) => channel);
}

/** The channel_* properties the file sets for one channel, excluding name, parent and order. */
export function desiredChannelProperties(channel, warn = () => {}) {
    const properties = { ...TYPE_FLAGS[channel.type] };
    if (channel.topic !== undefined) properties.channel_topic = channel.topic;
    if (channel.description !== undefined) properties.channel_description = channel.description;
    if (channel.default) properties.channel_flag_default = 1;
    if (channel.codec !== undefined) properties.channel_codec = CODECS[channel.codec];
    if (channel["codec-quality"] !== undefined) properties.channel_codec_quality = channel["codec-quality"];
    if (channel["needed-talk-power"] !== undefined) properties.channel_needed_talk_power = channel["needed-talk-power"];
    if (channel["max-clients"] !== undefined) {
        const unlimited = channel["max-clients"] === 0;
        properties.channel_flag_maxclients_unlimited = unlimited ? 1 : 0;
        if (!unlimited) properties.channel_maxclients = channel["max-clients"];
    }
    if (channel["max-family-clients"] !== undefined) {
        const unlimited = channel["max-family-clients"] === 0;
        properties.channel_flag_maxfamilyclients_unlimited = unlimited ? 1 : 0;
        properties.channel_flag_maxfamilyclients_inherited = 0;
        if (!unlimited) properties.channel_maxfamilyclients = channel["max-family-clients"];
    }
    for (const [field, reason] of Object.entries(DEFERRED_FIELDS)) {
        if (channel[field] !== undefined) warn(`Not applied: ${field} on channel "${channel.name}" (${reason})`);
    }
    if ((channel.permissions ?? []).length > 0) {
        warn(`Not applied: permissions on channel "${channel.name}" (not implemented yet)`);
    }
    return properties;
}

/** Properties whose value differs from channelinfo. */
export function changedChannelProperties(desired, info) {
    return Object.fromEntries(Object.entries(desired).filter(([key, value]) => String(info[key] ?? "") !== String(value)));
}

/**
 * Applies the channel tree. Returns counts of created, edited and deleted channels.
 */
export async function applyChannels(client, channels, { dryRun = false, log = console.log } = {}) {
    const summary = { created: 0, edited: 0, deleted: 0 };
    if (channels.length === 0) {
        log("No channels listed; leaving the server's channels unchanged.");
        return summary;
    }

    const rows = await client.call("channellist", { "-flags": "" });
    const existing = rows.map((row) => ({
        cid: Number(row.cid),
        pid: Number(row.pid),
        name: row.channel_name,
        order: Number(row.channel_order),
        temporary: String(row.channel_flag_permanent) !== "1" && String(row.channel_flag_semi_permanent) !== "1",
    }));
    const kept = new Set();
    const verb = (now, later) => (dryRun ? later : now);

    // Walks parents before children. A parent that does not exist yet (dry run) has cid null.
    const walk = async (siblings, parentCid) => {
        let previousCid = 0;
        for (const channel of orderedSiblings(siblings)) {
            const desired = desiredChannelProperties(channel, log);
            const match = parentCid === null
                ? undefined
                : existing.find((row) => row.pid === parentCid && row.name === channel.name && !kept.has(row.cid));
            let cid = null;

            if (!match) {
                log(`${verb("Creating", "Would create")} channel "${channel.name}"`);
                summary.created++;
                if (!dryRun) {
                    const [created] = await client.call("channelcreate", {
                        channel_name: channel.name,
                        cpid: parentCid,
                        channel_order: previousCid,
                        ...desired,
                    });
                    cid = Number(created?.cid);
                    if (!Number.isFinite(cid)) throw new Error(`channelcreate did not return a cid for "${channel.name}"`);
                    kept.add(cid);
                }
            } else {
                cid = match.cid;
                kept.add(cid);
                const [info] = await client.call("channelinfo", { cid });
                const changes = changedChannelProperties(desired, info ?? {});
                if (previousCid !== null && match.order !== previousCid) changes.channel_order = previousCid;
                const names = Object.keys(changes);
                if (names.length > 0) {
                    log(`${verb("Changing", "Would change")} ${names.join(", ")} on channel "${channel.name}"`);
                    summary.edited++;
                    if (!dryRun) await client.call("channeledit", { cid, ...changes });
                }
            }

            await walk(channel.children ?? [], cid);
            previousCid = cid;
        }
    };
    await walk(channels, 0);

    // Delete unlisted channels top-down; deleting a parent removes its children with it.
    const unlisted = existing.filter((row) => !kept.has(row.cid) && !row.temporary);
    const unlistedIds = new Set(unlisted.map((row) => row.cid));
    for (const row of unlisted) {
        if (unlistedIds.has(row.pid)) continue;
        log(`${verb("Deleting", "Would delete")} channel "${row.name}" (not in the settings file)`);
        summary.deleted++;
        if (!dryRun) await client.call("channeldelete", { cid: row.cid, force: 1 });
    }
    return summary;
}
