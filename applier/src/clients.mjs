// Adds known client identities to the server groups the file lists.
// Additive only: a client is never removed from a group, even one the file does not list.
//
// A client is matched by its unique identity (the "Unique ID" in the client's info). TeamSpeak
// only knows an identity after it has connected once, so an identity that is not in the database
// yet is skipped with a message and picked up on a later deploy.
//
// Command names follow TeamSpeak 3 ServerQuery (clientgetdbidfromuid, servergroupsbyclientid,
// servergroupaddclient). They are not yet verified on a live TeamSpeak 6 server.
import { WebQueryError } from "./webquery.mjs";

// ServerQuery errors for an identity the database does not know:
// 512 "invalid clientID", 1281 "database empty result set".
const NOT_FOUND_CODES = new Set([512, 1281]);

/** The client database ID of an identity, or undefined if the server has never seen it. */
export async function findClientDbId(client, identity) {
    try {
        const [row] = await client.call("clientgetdbidfromuid", { cluid: identity });
        const id = Number(row?.cldbid);
        return Number.isFinite(id) && row?.cldbid !== undefined ? id : undefined;
    } catch (error) {
        if (error instanceof WebQueryError && NOT_FOUND_CODES.has(Number(error.code))) return undefined;
        throw error;
    }
}

/** IDs of the server groups the client is in (servergroupsbyclientid answers 1281 for none). */
async function currentServerGroups(client, cldbid) {
    try {
        const rows = await client.call("servergroupsbyclientid", { cldbid });
        return new Set(rows.map((row) => Number(row.sgid)));
    } catch (error) {
        if (error instanceof WebQueryError && Number(error.code) === 1281) return new Set();
        throw error;
    }
}

/**
 * Applies the `clients` block. `serverGroups` maps group names to IDs, as returned by the
 * groups phase. Returns the number of group memberships added (or that would be added).
 */
export async function applyClients(client, clients = [], serverGroups, { dryRun = false, log = console.log } = {}) {
    let added = 0;
    for (const entry of clients) {
        const label = entry.nickname ? `"${entry.nickname}" (${entry.identity})` : entry.identity;
        if (entry.nickname !== undefined) log(`Not applied: nickname for client ${label} (not implemented yet)`);
        if ((entry["channel-groups"] ?? []).length > 0) {
            log(`Not applied: channel-groups for client ${label} (not implemented yet)`);
        }

        const wanted = entry["server-groups"] ?? [];
        if (wanted.length === 0) continue;

        const cldbid = await findClientDbId(client, entry.identity);
        if (cldbid === undefined) {
            log(`Skipped client ${label}: the server has not seen this identity yet (it must connect once)`);
            continue;
        }

        const current = await currentServerGroups(client, cldbid);
        for (const name of wanted) {
            const sgid = serverGroups.get(name);
            if (sgid === undefined) {
                // Only happens in a dry run, where groups the file adds are not created.
                log(`Would add client ${label} to new server group "${name}"`);
                added++;
                continue;
            }
            if (current.has(sgid)) continue;
            log(`${dryRun ? "Would add" : "Adding"} client ${label} to server group "${name}"`);
            added++;
            if (!dryRun) await client.call("servergroupaddclient", { sgid, cldbid });
        }
    }
    return added;
}
