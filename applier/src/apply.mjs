import { pathToFileURL } from "node:url";
import { decodeSettings, validateSettings } from "./settings.mjs";
import { changedProperties, DEFERRED_SERVER_FIELDS, desiredServerProperties } from "./server-props.mjs";
import { createWebQuery, waitForWebQuery } from "./webquery.mjs";

// Sections handled by later phases. Phase 1 applies only the `server` block.
const DEFERRED_SECTIONS = ["groups", "channels", "clients", "moderation"];

const groupMap = (rows, idField) => new Map(rows.map((row) => [row.name, Number(row[idField])]));

/**
 * Applies the settings to the server. Only creates or updates values; nothing is deleted.
 * With `dryRun`, reports the changes without sending them.
 */
export async function applySettings(settings, client, { dryRun = false, log = console.log, waitOptions } = {}) {
    const [current] = await waitForWebQuery(client, { log, ...waitOptions });

    for (const [field, reason] of Object.entries(DEFERRED_SERVER_FIELDS)) {
        if (settings.server[field] !== undefined) log(`Not applied: server.${field} (${reason})`);
    }
    for (const section of DEFERRED_SECTIONS) {
        if (settings[section] !== undefined) log(`Not applied: ${section} (not implemented yet)`);
    }

    const needsGroups = settings.server["default-groups"] !== undefined;
    const groupIds = needsGroups
        ? {
              serverGroups: groupMap(await client.call("servergrouplist"), "sgid"),
              channelGroups: groupMap(await client.call("channelgrouplist"), "cgid"),
          }
        : { serverGroups: new Map(), channelGroups: new Map() };

    const desired = desiredServerProperties(settings.server, groupIds, log);
    const changes = changedProperties(desired, current);
    const names = Object.keys(changes);

    if (names.length === 0) {
        log("Server settings already match; nothing to change.");
    } else {
        log(`${dryRun ? "Would change" : "Changing"} ${names.length} server propert${names.length === 1 ? "y" : "ies"}: ${names.join(", ")}`);
        if (!dryRun) await client.call("serveredit", changes);
    }
    return changes;
}

async function main() {
    const settings = decodeSettings(process.env.TS6_SETTINGS_GZIP_BASE64);
    const problems = validateSettings(settings);
    if (problems.length > 0) {
        throw new Error(`Settings are invalid:\n- ${problems.join("\n- ")}`);
    }
    const client = createWebQuery({
        baseUrl: process.env.TS6_WEBQUERY_URL ?? "http://127.0.0.1:10080",
        apiKey: process.env.TSSERVER_QUERY_ADMIN_API_KEY,
        serverId: Number(process.env.TS6_VIRTUAL_SERVER_ID ?? 1),
    });
    await applySettings(settings, client, { dryRun: process.argv.includes("--dry-run") });
    console.log("Settings applied.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
