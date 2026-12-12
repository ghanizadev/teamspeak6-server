// Validates server-settings.yaml and writes it as minified JSON, the file the deploy
// copies to the host for the applier. Prints the SHA-256 of the JSON.
// Usage: node applier/src/prepare.mjs [--check-secrets] [--icons assets/icons] config/teamspeak/server-settings.yaml server-settings.json
// --check-secrets fails when a secret reference (such as env:TS6_SERVER_PASSWORD) is empty, so the
// deploy stops before it touches the host. The JSON keeps the reference, never the secret.
// --icons <dir> checks that every icon-file exists in that folder and fits TeamSpeak's size limit.
import { writeFileSync } from "node:fs";
import { readSettingsFile, serializeSettings, validateSettings } from "./settings.mjs";
import { resolveSecretRef } from "./server-props.mjs";
import { iconFileProblems } from "./icons.mjs";

const args = process.argv.slice(2);
const checkSecrets = args.includes("--check-secrets");
const iconsIndex = args.indexOf("--icons");
const iconsDir = iconsIndex >= 0 ? args[iconsIndex + 1] : undefined;
const [input, output] = args.filter(
    (arg, i) => arg !== "--check-secrets" && !(iconsIndex >= 0 && (i === iconsIndex || i === iconsIndex + 1)),
);
if (!input || !output) {
    console.error("Usage: node applier/src/prepare.mjs <server-settings.yaml> <output.json>");
    process.exit(2);
}

const settings = readSettingsFile(input);
const problems = validateSettings(settings);
if (iconsDir && problems.length === 0) problems.push(...iconFileProblems(settings, iconsDir));
if (problems.length > 0) {
    console.error(`${input} is invalid:\n- ${problems.join("\n- ")}`);
    process.exit(1);
}

if (checkSecrets && settings.server["password-secret-ref"] !== undefined) {
    try {
        resolveSecretRef(settings.server["password-secret-ref"]);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

const { json, sha256 } = serializeSettings(settings);
writeFileSync(output, json);
console.error(`${input} is valid (${json.length} bytes as JSON).`);
process.stdout.write(sha256);
