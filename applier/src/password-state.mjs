// Remembers, between deploys, that the server password matches the secret (see passwordMark).
// The file lives in the applier's own Docker volume (TS6_STATE_DIR). It holds a SHA-256 of the
// server's hash and the password, never the password itself.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE = "server-password.mark";

/** The saved mark, or undefined when there is no state folder or no mark yet. */
export async function readPasswordMark(stateDir) {
    if (!stateDir) return undefined;
    try {
        return (await readFile(join(stateDir, FILE), "utf8")).trim() || undefined;
    } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
    }
}

export async function writePasswordMark(stateDir, mark) {
    if (!stateDir) return;
    await writeFile(join(stateDir, FILE), `${mark}\n`, { mode: 0o600 });
}
