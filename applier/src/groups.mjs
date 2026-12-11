// Creates missing server and channel groups and adds or updates their permissions.
// Additive only: groups and permissions that the file does not list are never removed.
// A group with `copy-from` is created as a copy of that group (permissions included) and the listed
// permissions are set on top; `copy-from` has no effect once the group exists.
//
// Command names follow TeamSpeak 3 ServerQuery. Verified on a live 6.0.0-beta15 server:
// servergrouplist/channelgrouplist rows (sgid/cgid, name, type: 0 template, 1 regular,
// 2 query) and servergrouppermlist with {"-permsid": ""} returning permsid instead of permid.
// The add/addperm commands are not yet verified, and neither are servergroupcopy/channelgroupcopy
// (used for `copy-from`).

const REGULAR_GROUP = "1";

export const GROUP_KINDS = {
    server: {
        idField: "sgid",
        list: "servergrouplist",
        add: "servergroupadd",
        copy: "servergroupcopy",
        copyFields: { source: "ssgid", target: "tsgid" },
        permList: "servergrouppermlist",
        addPerm: "servergroupaddperm",
        supportsNegateSkip: true,
    },
    channel: {
        idField: "cgid",
        list: "channelgrouplist",
        add: "channelgroupadd",
        copy: "channelgroupcopy",
        copyFields: { source: "scgid", target: "tcgid" },
        permList: "channelgrouppermlist",
        addPerm: "channelgroupaddperm",
        supportsNegateSkip: false,
    },
};

/** Maps group names to IDs, ignoring template and query groups that share names. */
export async function listGroups(client, kind) {
    const { list, idField } = GROUP_KINDS[kind];
    const rows = await client.call(list);
    const regular = rows.filter((row) => row.type === undefined || String(row.type) === REGULAR_GROUP);
    return new Map(regular.map((row) => [row.name, Number(row[idField])]));
}

const toNumber = (value) => (value === true ? 1 : value === false ? 0 : value);

/** The desired permissions of one group, keyed by permsid. sort-order becomes i_group_sort_id. */
export function desiredGroupPermissions(group, warn = () => {}) {
    const permissions = new Map();
    for (const permission of group.permissions) {
        if (permission.grant !== undefined) {
            warn(`Not applied: grant for ${permission.name} in group "${group.name}" (not implemented yet)`);
        }
        permissions.set(permission.name, {
            permsid: permission.name,
            permvalue: toNumber(permission.value),
            permnegated: toNumber(permission.negated ?? false),
            permskip: toNumber(permission.skip ?? false),
        });
    }
    if (group["sort-order"] !== undefined) {
        permissions.set("i_group_sort_id", { permsid: "i_group_sort_id", permvalue: group["sort-order"], permnegated: 0, permskip: 0 });
    }
    return permissions;
}

/** Permissions whose value, negate or skip flag differ from the current rows. */
export function changedPermissions(desired, currentRows, supportsNegateSkip) {
    const current = new Map(currentRows.map((row) => [row.permsid, row]));
    const fields = supportsNegateSkip ? ["permvalue", "permnegated", "permskip"] : ["permvalue"];
    return [...desired.values()].filter((permission) => {
        const row = current.get(permission.permsid);
        return !row || fields.some((field) => String(row[field] ?? 0) !== String(permission[field]));
    });
}

function sourceId(ids, kind, name) {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`Cannot copy ${kind} group "${name}": it does not exist on the server`);
    return id;
}

/**
 * Applies one kind of group ("server" or "channel"). Returns the name→ID map after any creation,
 * plus counts of what changed.
 */
export async function applyGroups(client, kind, groups, { dryRun = false, log = console.log } = {}) {
    const spec = GROUP_KINDS[kind];
    const ids = await listGroups(client, kind);
    const summary = { created: 0, permissions: 0 };

    for (const group of groups) {
        let id = ids.get(group.name);
        if (id === undefined) {
            const source = group["copy-from"];
            const from = source === undefined ? "" : ` as a copy of "${source}"`;
            log(`${dryRun ? "Would create" : "Creating"} ${kind} group "${group.name}"${from}`);
            summary.created++;
            if (dryRun) {
                // A group that does not exist yet has no permissions to compare against.
                const count = desiredGroupPermissions(group).size;
                if (count > 0) log(`Would set ${count} permission(s) on new ${kind} group "${group.name}"`);
                summary.permissions += count;
                continue;
            }
            const [created] = source === undefined
                ? await client.call(spec.add, { name: group.name, type: Number(REGULAR_GROUP) })
                : await client.call(spec.copy, {
                    [spec.copyFields.source]: sourceId(ids, kind, source),
                    [spec.copyFields.target]: 0,
                    name: group.name,
                    type: Number(REGULAR_GROUP),
                });
            id = Number(created?.[spec.idField]);
            if (!Number.isFinite(id)) throw new Error(`${spec.add} did not return a ${spec.idField} for "${group.name}"`);
            ids.set(group.name, id);
        }

        const desired = desiredGroupPermissions(group, log);
        if (desired.size === 0) continue;
        const currentRows = await client.call(spec.permList, { [spec.idField]: id, "-permsid": "" });
        const changes = changedPermissions(desired, currentRows, spec.supportsNegateSkip);
        if (changes.length === 0) continue;

        log(`${dryRun ? "Would set" : "Setting"} ${changes.map((p) => p.permsid).join(", ")} on ${kind} group "${group.name}"`);
        summary.permissions += changes.length;
        if (dryRun) continue;
        for (const permission of changes) {
            const parameters = spec.supportsNegateSkip
                ? permission
                : { permsid: permission.permsid, permvalue: permission.permvalue };
            await client.call(spec.addPerm, { [spec.idField]: id, ...parameters });
        }
    }
    return { ids, summary };
}
