import { writeFile } from "node:fs/promises";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const serverName = process.env.TS6_SERVER_NAME;
const welcomeMessageBase64 = process.env.TS6_WELCOME_MESSAGE_BASE64;
const apiKey = process.env.TSSERVER_QUERY_ADMIN_API_KEY;

console.log("[apply-server-settings] Starting TeamSpeak server configuration applier");
console.log(`[apply-server-settings] Server name configured: ${!!serverName}`);
console.log(`[apply-server-settings] Welcome message configured: ${!!welcomeMessageBase64}`);
console.log(`[apply-server-settings] API key configured: ${!!apiKey}`);

if (!serverName || !welcomeMessageBase64 || !apiKey) {
    console.error("[apply-server-settings] FATAL: Missing required environment variables");
    console.error(`  - TS6_SERVER_NAME: ${serverName ? "set" : "MISSING"}`);
    console.error(`  - TS6_WELCOME_MESSAGE_BASE64: ${welcomeMessageBase64 ? "set" : "MISSING"}`);
    console.error(`  - TSSERVER_QUERY_ADMIN_API_KEY: ${apiKey ? "set" : "MISSING"}`);
    process.exit(1);
}

const welcomeMessage = Buffer.from(welcomeMessageBase64, "base64")
    .toString("utf8")
    .replace(/\r?\n$/, "");
const settings = JSON.stringify({
    virtualserver_name: serverName,
    virtualserver_welcomemessage: welcomeMessage,
});

console.log(`[apply-server-settings] Server name: "${serverName}"`);
console.log(`[apply-server-settings] Welcome message length: ${welcomeMessage.length} chars`);
console.log(`[apply-server-settings] Payload size: ${settings.length} bytes`);
console.log("[apply-server-settings] Starting connection attempts to WebQuery (30 max, 2s delay between attempts)");

let lastError;
for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
        console.log(`[apply-server-settings] Attempt ${attempt}/30: Connecting to http://127.0.0.1:10080/1/serveredit`);
        const response = await fetch("http://127.0.0.1:10080/1/serveredit", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": apiKey,
            },
            body: settings,
            signal: AbortSignal.timeout(5000),
        });

        console.log(`[apply-server-settings] HTTP response received: ${response.status} ${response.statusText}`);
        const responseBody = await response.text();
        console.log(`[apply-server-settings] Response body: ${responseBody.substring(0, 200)}${responseBody.length > 200 ? "..." : ""}`);
        
        let result;
        try {
            result = JSON.parse(responseBody);
        } catch {
            throw new Error(`TeamSpeak WebQuery returned HTTP ${response.status} without a JSON response.`);
        }

        const statusCode = String(result?.status?.code ?? "");
        console.log(`[apply-server-settings] TeamSpeak status code: ${statusCode}`);
        
        if (!response.ok || statusCode !== "0") {
            const message = result?.status?.message ?? `HTTP ${response.status}`;
            throw new Error(`TeamSpeak WebQuery rejected the settings: ${message} (code ${statusCode || "unknown"}).`);
        }

        await writeFile("/tmp/ts6-config-applier-ready", "ready\n");
        console.log("[apply-server-settings] ✓ Successfully applied repository-managed TeamSpeak server name and welcome message");
        process.exit(0);
    } catch (error) {
        lastError = error;
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(`[apply-server-settings] Attempt ${attempt}/30 failed: ${errorMsg}`);
        if (attempt < 30) {
            console.log(`[apply-server-settings] Waiting 2 seconds before retry...`);
            await delay(2000);
        }
    }
}

console.error("[apply-server-settings] ✗ FATAL: Could not apply TeamSpeak server settings after 30 attempts (60 seconds total)");
if (lastError instanceof Error) {
    console.error(`[apply-server-settings] Last error: ${lastError.message}`);
}
// process.exit(1);