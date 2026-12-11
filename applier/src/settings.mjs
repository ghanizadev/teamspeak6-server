import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// CloudFormation rejects parameter values longer than 4096 bytes.
export const MAX_ENCODED_LENGTH = 4096;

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

    (settings.clients ?? []).forEach((client, index) => {
        for (const group of client["server-groups"] ?? []) {
            if (!serverGroups.has(group)) problems.push(`/clients/${index} names unknown server group "${group}"`);
        }
        for (const entry of client["channel-groups"] ?? []) {
            if (!channelGroups.has(entry.group)) problems.push(`/clients/${index} names unknown channel group "${entry.group}"`);
            if (!channelNames.has(entry.channel)) problems.push(`/clients/${index} names unknown channel "${entry.channel}"`);
        }
    });
    return problems;
}

/** Minified JSON, gzip, base64: the form passed through CloudFormation. */
export function encodeSettings(settings) {
    return gzipSync(Buffer.from(JSON.stringify(settings)), { level: 9 }).toString("base64");
}

export function decodeSettings(encoded) {
    if (!encoded) throw new Error("No settings were provided");
    return JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8"));
}
