// Loads the settings document the applier should apply.
import { readSettingsFile } from "./settings.mjs";

/**
 * Reads TS6_SETTINGS_FILE, a local YAML or JSON path. On the host, the deploy copies the
 * validated JSON there; for a dry run through the tunnel, point it at server-settings.yaml.
 */
export async function loadSettings(env = process.env) {
    if (!env.TS6_SETTINGS_FILE) throw new Error("TS6_SETTINGS_FILE is required");
    return readSettingsFile(env.TS6_SETTINGS_FILE);
}
