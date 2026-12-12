// Maps the `server` block of server-settings.yaml to TeamSpeak virtualserver_* properties.
// Property names follow the schema descriptions (TeamSpeak 3 ServerQuery names). serverinfo on a
// live TeamSpeak 6 server returns them unchanged; serveredit accepting each one is not yet verified.
import { createHash } from "node:crypto";

// "Unlimited" as the server reports it (checked on a live 6.0.0-beta15 server): bandwidth
// limits use the largest unsigned 64-bit value, transfer quotas the largest unsigned 32-bit value.
export const UNLIMITED = "18446744073709551615";
export const UNLIMITED_QUOTA = "4294967295";

const CODEC_ENCRYPTION = { "per-channel": 0, disabled: 1, enabled: 2 };
const HOST_MESSAGE_MODE = { none: 0, log: 1, modal: 2, "modal-quit": 3 };
const HOST_BANNER_MODE = { "no-adjust": 0, stretch: 1, "keep-aspect": 2 };

const flag = (value) => (value ? 1 : 0);
const limit = (value) => (value === -1 ? UNLIMITED : value);
const quota = (value) => (value === -1 ? UNLIMITED_QUOTA : value);

const SCALARS = [
    [["name"], "virtualserver_name"],
    [["welcome-message"], "virtualserver_welcomemessage"],
    [["max-clients"], "virtualserver_maxclients"],
    [["codec-encryption-mode"], "virtualserver_codec_encryption_mode", (v) => CODEC_ENCRYPTION[v]],
    [["host-message", "mode"], "virtualserver_hostmessage_mode", (v) => HOST_MESSAGE_MODE[v]],
    [["host-message", "text"], "virtualserver_hostmessage"],
    [["host-banner", "click-through-url"], "virtualserver_hostbanner_url"],
    [["host-banner", "image-url"], "virtualserver_hostbanner_gfx_url"],
    [["host-banner", "refresh-interval-seconds"], "virtualserver_hostbanner_gfx_interval"],
    [["host-banner", "mode"], "virtualserver_hostbanner_mode", (v) => HOST_BANNER_MODE[v]],
    [["host-button", "url"], "virtualserver_hostbutton_url"],
    [["host-button", "image-url"], "virtualserver_hostbutton_gfx_url"],
    [["host-button", "tooltip"], "virtualserver_hostbutton_tooltip"],
    [["max-upload-bandwidth-bytes-per-second"], "virtualserver_max_upload_total_bandwidth", limit],
    [["max-download-bandwidth-bytes-per-second"], "virtualserver_max_download_total_bandwidth", limit],
    [["upload-quota-bytes"], "virtualserver_upload_quota", quota],
    [["download-quota-bytes"], "virtualserver_download_quota", quota],
    [["reserved-slots"], "virtualserver_reserved_slots"],
    [["weblist-enabled"], "virtualserver_weblist_enabled", flag],
    [["anti-flood", "command-block-points"], "virtualserver_antiflood_points_needed_command_block"],
    [["anti-flood", "ip-block-points"], "virtualserver_antiflood_points_needed_ip_block"],
    [["anti-flood", "plugin-block-points"], "virtualserver_antiflood_points_needed_plugin_block"],
    [["anti-flood", "points-tick-reduction"], "virtualserver_antiflood_points_tick_reduce"],
    [["logging", "client"], "virtualserver_log_client", flag],
    [["logging", "channel"], "virtualserver_log_channel", flag],
    [["logging", "permissions"], "virtualserver_log_permissions", flag],
    [["logging", "server"], "virtualserver_log_server", flag],
    [["logging", "file-transfer"], "virtualserver_log_filetransfer", flag],
    [["logging", "query"], "virtualserver_log_query", flag],
];

const DEFAULT_GROUPS = [
    ["server", "virtualserver_default_server_group", "serverGroups"],
    ["channel", "virtualserver_default_channel_group", "channelGroups"],
    ["channel-admin", "virtualserver_default_channel_admin_group", "channelGroups"],
];

// Fields of the server block that this phase reads but does not apply yet.
export const DEFERRED_SERVER_FIELDS = {};

/**
 * Returns the desired virtualserver_* properties.
 * `groupIds` maps group names to IDs: { serverGroups: Map, channelGroups: Map }.
 * `warn` receives a message for each default group that cannot be resolved.
 */
export function desiredServerProperties(server, groupIds, warn = () => {}) {
    const properties = {};
    for (const [path, property, convert = (v) => v] of SCALARS) {
        const value = path.reduce((node, key) => node?.[key], server);
        if (value !== undefined) properties[property] = convert(value);
    }
    for (const [key, property, kind] of DEFAULT_GROUPS) {
        const name = server["default-groups"]?.[key];
        if (name === undefined) continue;
        const id = groupIds[kind].get(name);
        if (id === undefined) {
            // Groups are created by a later phase; until then a missing group is skipped, not fatal.
            warn(`Skipping default ${key} group: "${name}" does not exist on the server yet`);
            continue;
        }
        properties[property] = id;
    }
    return properties;
}

/** Returns only the properties whose value differs from the server's current value. */
export function changedProperties(desired, current) {
    const changes = {};
    for (const [property, value] of Object.entries(desired)) {
        if (current?.[property] === undefined || String(current[property]) !== String(value)) {
            changes[property] = value;
        }
    }
    return changes;
}

/**
 * Resolves a secret reference. Only `env:NAME` exists: the value of environment variable NAME,
 * which the deploy fills from Secrets Manager. Throws when the variable is unset or empty, so a
 * missing secret fails the deploy instead of silently leaving the server open.
 */
export function resolveSecretRef(ref, env = process.env) {
    const match = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(ref);
    if (!match) throw new Error(`Unsupported secret reference "${ref}" (expected env:NAME)`);
    const value = env[match[1]];
    if (value === undefined || value === "") {
        throw new Error(`Secret reference ${ref} is empty: set ${match[1]} (the deploy reads it from Secrets Manager)`);
    }
    return value;
}

/**
 * A mark that ties the server's password hash to the password in the secret, so the next run can
 * tell that they still match. TeamSpeak 6 stores the password as a salted hash that differs on
 * every server (checked on 6.0.0-beta15), so the applier cannot compare it with the secret itself.
 */
export function passwordMark(serverHash, password) {
    return createHash("sha256").update(`${serverHash}\n${password}`, "utf8").digest("hex");
}

/**
 * The server password change, or {} when the file sets no password or the server already has it.
 * Removing `password-secret-ref` from the file leaves the current password in place.
 * `mark` is the passwordMark saved after the last change (see password-state.mjs). Without it the
 * password is sent again, which is harmless: clients stay connected.
 */
export function serverPasswordChange(server, current, env = process.env, mark = undefined) {
    const ref = server["password-secret-ref"];
    if (ref === undefined) return {};
    const password = resolveSecretRef(ref, env);
    const existing = current?.virtualserver_password;
    if (existing === password) return {};
    // TeamSpeak 3 kept base64(SHA-1(password)).
    if (existing === createHash("sha1").update(password, "utf8").digest("base64")) return {};
    if (existing && mark !== undefined && mark === passwordMark(existing, password)) return {};
    return { virtualserver_password: password };
}
