// Loads the settings document the applier should apply.
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readSettingsFile } from "./settings.mjs";

/** Downloads one exact version of the settings JSON from S3. */
export async function loadSettingsFromS3({ bucket, key, versionId, client = new S3Client({}) }) {
    if (!bucket || !key || !versionId) {
        throw new Error("TS6_SETTINGS_S3_BUCKET, TS6_SETTINGS_S3_KEY and TS6_SETTINGS_S3_VERSION are required");
    }
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
    const text = await response.Body.transformToString("utf8");
    return JSON.parse(text);
}

/**
 * TS6_SETTINGS_FILE (a local YAML or JSON path, for dry runs through the tunnel) wins;
 * otherwise the task's S3 location is used.
 */
export async function loadSettings(env = process.env, options = {}) {
    if (env.TS6_SETTINGS_FILE) return readSettingsFile(env.TS6_SETTINGS_FILE);
    return loadSettingsFromS3({
        bucket: env.TS6_SETTINGS_S3_BUCKET,
        key: env.TS6_SETTINGS_S3_KEY,
        versionId: env.TS6_SETTINGS_S3_VERSION,
        ...options,
    });
}
