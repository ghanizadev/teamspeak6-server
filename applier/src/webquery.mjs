// Minimal TeamSpeak 6 WebQuery client.
// Verified in this repo: POST {base}/{sid}/{command} with a JSON body and an x-api-key header;
// success is { status: { code: 0 } }. Assumed: list commands return their rows in `body`.

export class WebQueryError extends Error {
    constructor(command, status) {
        super(`WebQuery ${command} failed with code ${status?.code}: ${status?.message ?? "no message"}`);
        this.command = command;
        this.code = status?.code;
    }
}

export function createWebQuery({ baseUrl, apiKey, serverId = 1, fetch = globalThis.fetch }) {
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
