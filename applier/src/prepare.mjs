// Validates server-settings.yaml and writes it as minified JSON, the file the deploy
// copies to the host for the applier. Prints the SHA-256 of the JSON.
// Usage: node applier/src/prepare.mjs config/teamspeak/server-settings.yaml server-settings.json
import { writeFileSync } from "node:fs";
import { readSettingsFile, serializeSettings, validateSettings } from "./settings.mjs";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
    console.error("Usage: node applier/src/prepare.mjs <server-settings.yaml> <output.json>");
    process.exit(2);
}

const settings = readSettingsFile(input);
const problems = validateSettings(settings);
if (problems.length > 0) {
    console.error(`${input} is invalid:\n- ${problems.join("\n- ")}`);
    process.exit(1);
}

const { json, sha256 } = serializeSettings(settings);
writeFileSync(output, json);
console.error(`${input} is valid (${json.length} bytes as JSON).`);
process.stdout.write(sha256);
