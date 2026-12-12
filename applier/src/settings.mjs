import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const defaultSchemaUrl = new URL("../../config/teamspeak/server-settings.schema.json", import.meta.url);

export function loadSchema(path = process.env.TS6_SETTINGS_SCHEMA ?? defaultSchemaUrl) {
    return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Validates settings against the JSON schema, then checks the name references
 * the schema cannot express. Returns a list of human-readable problems.
 */
export function validateSettings(settings, schema = loadSchema()) {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    if (!validate(settings)) {
        return validate.errors.map((error) => `${error.instancePath || "/"} ${error.message}`);
    }
    return checkReferences(settings);
}

function checkReferences(settings) {
    const problems = [];
    const serverGroups = new Set(settings.groups.server.map((group) => group.name));
    const channelGroups = new Set(settings.groups.channel.map((group) => group.name));
    const channelNames = new Set();

    for (const kind of ["server", "channel"]) {
        const names = kind === "server" ? serverGroups : channelGroups;
        settings.groups[kind].forEach((group, index) => {
            const source = group["copy-from"];
            if (source === undefined) return;
            if (source === group.name) problems.push(`/groups/${kind}/${index} copies itself`);
            else if (!names.has(source)) problems.push(`/groups/${kind}/${index} copies unknown ${kind} group "${source}"`);
        });
    }

    const defaults = settings.server["default-groups"] ?? {};
    if (defaults.server && !serverGroups.has(defaults.server)) {
        problems.push(`/server/default-groups/server names unknown server group "${defaults.server}"`);
    }
    for (const key of ["channel", "channel-admin"]) {
        if (defaults[key] && !channelGroups.has(defaults[key])) {
            problems.push(`/server/default-groups/${key} names unknown channel group "${defaults[key]}"`);
        }
    }

    const walk = (channels, path) => {
        const siblings = new Set();
        channels.forEach((channel, index) => {
            const here = `${path}/${index}`;
            if (siblings.has(channel.name)) problems.push(`${here} duplicates channel name "${channel.name}" under the same parent`);
            siblings.add(channel.name);
            channelNames.add(channel.name);
            (channel.permissions ?? []).forEach((permission, i) => {
                if (permission.group && permission["client-identity"]) {
                    problems.push(`${here}/permissions/${i} sets both group and client-identity`);
                }
                if (permission.group && !serverGroups.has(permission.group) && !channelGroups.has(permission.group)) {
                    problems.push(`${here}/permissions/${i} names unknown group "${permission.group}"`);
                }
            });
            walk(channel.children ?? [], `${here}/children`);
        });
    };
    walk(settings.channels, "/channels");

    const defaultChannels = [];
    const collectDefaultChannels = (channels) => channels.forEach((channel) => {
        if (channel.default) defaultChannels.push(channel);
        collectDefaultChannels(channel.children ?? []);
    });
    collectDefaultChannels(settings.channels);
    if (settings.channels.length > 0 && defaultChannels.length !== 1) {
        problems.push(`/channels must mark exactly one channel as default (found ${defaultChannels.length})`);
    }
    for (const channel of defaultChannels) {
        if (channel.type !== "permanent") problems.push(`/channels default channel "${channel.name}" must be permanent`);
    }

    (settings.clients ?? []).forEach((client, index) => {
        for (const group of client["server-groups"] ?? []) {
            if (!serverGroups.has(group)) problems.push(`/clients/${index} names unknown server group "${group}"`);
        }
        for (const entry of client["channel-groups"] ?? []) {
            if (!channelGroups.has(entry.group)) problems.push(`/clients/${index} names unknown channel group "${entry.group}"`);
            if (!channelNames.has(entry.channel)) problems.push(`/clients/${index} names unknown channel "${entry.channel}"`);
        }
    });

    const afk = settings.afk;
    if (afk) {
        if (!channelNames.has(afk.channel)) problems.push(`/afk/channel names unknown channel "${afk.channel}"`);
        for (const name of afk["exempt-channels"] ?? []) {
            if (!channelNames.has(name)) problems.push(`/afk/exempt-channels names unknown channel "${name}"`);
        }
        for (const name of afk["exempt-server-groups"] ?? []) {
            if (!serverGroups.has(name)) problems.push(`/afk/exempt-server-groups names unknown server group "${name}"`);
        }
        const defaultChannel = defaultChannels[0]?.name;
        if (afk.channel === defaultChannel) problems.push(`/afk/channel must not be the default channel`);
    }
    return problems;
}

/** Reads settings from a YAML (or JSON) file. */
export function readSettingsFile(path) {
    return parse(readFileSync(path, "utf8"));
}

/** Minified JSON, the form copied to the host, and its SHA-256. */
export function serializeSettings(settings) {
    const json = JSON.stringify(settings);
    return { json, sha256: createHash("sha256").update(json).digest("hex") };
}
