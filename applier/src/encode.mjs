// Validates server-settings.yaml and prints it as gzip + base64 for the
// ServerSettingsGzipBase64 CloudFormation parameter.
// Usage: node applier/src/encode.mjs config/teamspeak/server-settings.yaml
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { encodeSettings, MAX_ENCODED_LENGTH, validateSettings } from "./settings.mjs";

const [path] = process.argv.slice(2);
if (!path) {
    console.error("Usage: node applier/src/encode.mjs <server-settings.yaml>");
    process.exit(2);
}

const settings = parse(readFileSync(path, "utf8"));
const problems = validateSettings(settings);
if (problems.length > 0) {
    console.error(`${path} is invalid:\n- ${problems.join("\n- ")}`);
    process.exit(1);
}

const encoded = encodeSettings(settings);
if (encoded.length > MAX_ENCODED_LENGTH) {
    console.error(
        `${path} encodes to ${encoded.length} characters, over the ${MAX_ENCODED_LENGTH}-character CloudFormation parameter limit. ` +
            "Move the settings to SSM Parameter Store or S3 (see the applier design doc).",
    );
    process.exit(1);
}
console.error(`${path} is valid and encodes to ${encoded.length} of ${MAX_ENCODED_LENGTH} characters.`);
process.stdout.write(encoded);
