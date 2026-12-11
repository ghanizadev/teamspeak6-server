// Minimal TeamSpeak 6 WebQuery client.
// Verified against a live 6.0.0-beta15 server: POST {base}/{sid}/{command} with a JSON body and
// an x-api-key header; success is { status: { code: 0 } } with rows in `body`, all values strings.
//
// Uses node:http rather than fetch: WebQuery's default port 10080 is on the Fetch standard's
// blocked-port list, so fetch() fails with "bad port" before sending anything.
import http from "node:http";
import https from "node:https";

/** A fetch-shaped POST over node:http(s), enough for this client. */
export function httpPost(url, { headers, body }) {
    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const request = transport.request(
            target,
            { method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) }, timeout: 15000 },
            (response) => {
                const chunks = [];
                response.on("data", (chunk) => chunks.push(chunk));
                response.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    resolve({ status: response.statusCode, json: async () => JSON.parse(text) });
                });
                response.on("error", reject);
            },
        );
        request.on("timeout", () => request.destroy(new Error(`Request to ${target.origin} timed out`)));
        request.on("error", reject);
        request.end(body);
    });
}

export class WebQueryError extends Error {
    constructor(command, status) {
        super(`WebQuery ${command} failed with code ${status?.code}: ${status?.message ?? "no message"}`);
        this.command = command;
        this.code = status?.code;
    }
}

export function createWebQuery({ baseUrl, apiKey, serverId = 1, fetch = httpPost }) {
    if (!apiKey) throw new Error("A WebQuery API key is required");
    const root = baseUrl.replace(/\/+$/, "");

    async function call(command, parameters = {}) {
        const response = await fetch(`${root}/${serverId}/${command}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": apiKey },
            body: JSON.stringify(parameters),
        });
        let payload;
        try {
            payload = await response.json();
        } catch {
            throw new Error(`WebQuery ${command} returned HTTP ${response.status} without a JSON body`);
        }
        if (payload?.status?.code !== 0) throw new WebQueryError(command, payload?.status);
        return Array.isArray(payload.body) ? payload.body : [];
    }

    return { call };
}

/** Retries `serverinfo` until WebQuery answers, for use right after the server starts. */
export async function waitForWebQuery(client, { attempts = 60, delayMs = 2000, log = () => {} } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await client.call("serverinfo");
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                log(`WebQuery not ready (attempt ${attempt}/${attempts}): ${error.message}`);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }
    throw new Error(`WebQuery did not become available: ${lastError?.message}`);
}
