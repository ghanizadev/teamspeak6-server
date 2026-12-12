import { pathToFileURL } from "node:url";
import { validateSettings } from "./settings.mjs";
import { loadSettings } from "./source.mjs";
import { changedProperties, DEFERRED_SERVER_FIELDS, desiredServerProperties, passwordMark, resolveSecretRef, serverPasswordChange } from "./server-props.mjs";
import { readPasswordMark, writePasswordMark } from "./password-state.mjs";
import { applyGroups } from "./groups.mjs";
import { applyChannels } from "./channels.mjs";
import { applyClients } from "./clients.mjs";
import { createWebQuery, waitForWebQuery } from "./webquery.mjs";
import { serverIconChange } from "./icons.mjs";
import { connectSshQuery } from "./sshquery.mjs";

// Sections handled by later phases.
const DEFERRED_SECTIONS = ["moderation"];

/**
 * Applies the settings to the server. Creates or updates values; the only deletions are
 * permanent channels that the `channels` block does not list.
 * With `dryRun`, reports the changes without sending them.
 */
export async function applySettings(settings, client, { dryRun = false, log = console.log, waitOptions, env = process.env, icons = {} } = {}) {
    // Resolved before anything is changed, so a missing secret stops the run cleanly.
    const passwordRef = settings.server["password-secret-ref"];
    if (passwordRef !== undefined) resolveSecretRef(passwordRef, env);

    const [current] = await waitForWebQuery(client, { log, ...waitOptions });

    for (const [field, reason] of Object.entries(DEFERRED_SERVER_FIELDS)) {
        if (settings.server[field] !== undefined) log(`Not applied: server.${field} (${reason})`);
    }
    for (const section of DEFERRED_SECTIONS) {
        if (settings[section] !== undefined) log(`Not applied: ${section} (not implemented yet)`);
    }

    // Groups first, so default groups and later sections can refer to groups created in this run.
    const serverGroups = await applyGroups(client, "server", settings.groups.server, { dryRun, log });
    const channelGroups = await applyGroups(client, "channel", settings.groups.channel, { dryRun, log });
    const groupIds = { serverGroups: serverGroups.ids, channelGroups: channelGroups.ids };

    const desired = desiredServerProperties(settings.server, groupIds, log);
    // Only property names are logged, never values, so the password stays out of the deploy log.
    // Icons come from assets/icons, mounted at TS6_ICONS_DIR. A failed upload is a warning only.
    const iconOptions = {
        iconsDir: env.TS6_ICONS_DIR ?? "/icons",
        dryRun,
        log,
        connect: () =>
            connectSshQuery({
                port: Number(env.TS6_SSH_QUERY_PORT ?? 10022),
                password: env.TS6_QUERY_ADMIN_PASSWORD,
                serverId: Number(env.TS6_VIRTUAL_SERVER_ID ?? 1),
            }),
        ...icons,
    };
    const stateDir = env.TS6_STATE_DIR;
    const mark = await readPasswordMark(stateDir).catch((error) => {
        log(`::warning::Could not read the saved password mark: ${error.message}`);
        return undefined;
    });
    const changes = {
        ...changedProperties(desired, current),
        ...serverPasswordChange(settings.server, current, env, mark),
        ...(await serverIconChange(settings.server, current, iconOptions)),
    };
    const names = Object.keys(changes);

    if (names.length === 0) {
        log("Server settings already match; nothing to change.");
    } else {
        log(`${dryRun ? "Would change" : "Changing"} ${names.length} server propert${names.length === 1 ? "y" : "ies"}: ${names.join(", ")}`);
        if (!dryRun) await client.call("serveredit", changes);
    }
    if (!dryRun && changes.virtualserver_password !== undefined && stateDir) {
        // Saves which server hash belongs to this password, so the next run doesn't send it again.
        try {
            const [after] = await client.call("serverinfo");
            if (after?.virtualserver_password) {
                await writePasswordMark(stateDir, passwordMark(after.virtualserver_password, changes.virtualserver_password));
            }
        } catch (error) {
            log(`::warning::Could not save the password mark: ${error.message}`);
        }
    }

    await applyChannels(client, settings.channels, { dryRun, log });

    // Clients last: they refer to groups (and, later, channels) by name.
    await applyClients(client, settings.clients, serverGroups.ids, { dryRun, log });
    return changes;
}

async function main() {
    const settings = await loadSettings();
    const problems = validateSettings(settings);
    if (problems.length > 0) {
        throw new Error(`Settings are invalid:\n- ${problems.join("\n- ")}`);
    }
    const client = createWebQuery({
        baseUrl: process.env.TS6_WEBQUERY_URL ?? "http://127.0.0.1:10080",
        apiKey: process.env.TSSERVER_QUERY_ADMIN_API_KEY,
        serverId: Number(process.env.TS6_VIRTUAL_SERVER_ID ?? 1),
    });
    const dryRun = process.argv.includes("--dry-run");
    await applySettings(settings, client, { dryRun });
    console.log(dryRun ? "Dry run complete; nothing was changed." : "Settings applied.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
