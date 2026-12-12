// Uploads icons from assets/icons into TeamSpeak's file storage and returns their icon IDs.
//
// TeamSpeak clients name an icon after the CRC32 of its bytes and store it as /icon_<id> in the
// virtual server's file storage (channel 0). The applier does the same, so an unchanged file keeps
// its ID and is uploaded only once. Upload: `ftinitupload` returns a key and a port; the bytes go
// over a plain TCP connection to that port (key first, then the data). The applier shares the
// TeamSpeak container's network, so that connection stays on 127.0.0.1.
// The ft* commands go through the SSH query (sshquery.mjs): WebQuery refuses them on TeamSpeak 6.
import { readFileSync, statSync } from "node:fs";
import net from "node:net";
import { isAbsolute, join, normalize } from "node:path";
import { crc32 } from "node:zlib";

// TeamSpeak's default i_max_icon_filesize, in bytes.
export const MAX_ICON_BYTES = 8192;

/** The icon ID TeamSpeak clients use: the unsigned CRC32 of the file's bytes. */
export function iconId(data) {
    return crc32(data) >>> 0;
}

/** Icon IDs may come back signed (32-bit) from the server; compare them as unsigned numbers. */
export function sameIconId(a, b) {
    if (a === undefined || a === null || a === "") return false;
    return Number(a) >>> 0 === Number(b) >>> 0;
}

/** Resolves an `icon-file` value inside the icons folder; rejects paths that leave it. */
export function iconPath(iconsDir, file) {
    const relative = normalize(file);
    if (isAbsolute(relative) || relative.startsWith("..")) {
        throw new Error(`icon-file "${file}" must be a path inside assets/icons`);
    }
    return join(iconsDir, relative);
}

/** Problems with the listed icon files (missing, empty, too big), for validation before a deploy. */
export function iconFileProblems(settings, iconsDir) {
    const problems = [];
    const files = [];
    if (settings.server?.["icon-file"] !== undefined) files.push(["server.icon-file", settings.server["icon-file"]]);
    for (const [label, file] of files) {
        try {
            const size = statSync(iconPath(iconsDir, file)).size;
            if (size === 0) problems.push(`${label}: ${file} is empty`);
            if (size > MAX_ICON_BYTES) problems.push(`${label}: ${file} is ${size} bytes; TeamSpeak accepts icons up to ${MAX_ICON_BYTES} bytes`);
        } catch (error) {
            problems.push(`${label}: ${error.code === "ENOENT" ? `${file} not found in assets/icons` : error.message}`);
        }
    }
    return problems;
}

/** Sends the bytes for an upload ticket: the key, then the data. Resolves when the server closes. */
export function sendFile({ host = "127.0.0.1", port, ftkey, data, timeoutMs = 15000 }) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port: Number(port) });
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (error) reject(error);
            else resolve();
        };
        const timer = setTimeout(() => finish(new Error(`File transfer to ${host}:${port} timed out`)), timeoutMs);
        socket.on("connect", () => {
            socket.write(ftkey);
            socket.write(data);
        });
        socket.on("error", finish);
        socket.on("close", () => finish());
    });
}

/** Whether /icon_<id> is already in the server's file storage, complete (same size). */
async function iconExists(client, id, size) {
    try {
        const [info] = await client.call("ftgetfileinfo", { cid: 0, cpw: "", name: `/icon_${id}` });
        return Number(info?.size) === size;
    } catch {
        return false;
    }
}

/**
 * Makes sure the icon file is on the server and returns its ID.
 * `readFile` and `send` are injectable for tests.
 */
export async function ensureIcon(client, { iconsDir, file, dryRun = false, log = console.log, readFile = readFileSync, send = sendFile, host }) {
    const data = readFile(iconPath(iconsDir, file));
    if (data.length > MAX_ICON_BYTES) throw new Error(`${file} is ${data.length} bytes; the limit is ${MAX_ICON_BYTES}`);
    const id = iconId(data);
    if (await iconExists(client, id, data.length)) return id;
    if (dryRun) {
        log(`Would upload icon ${file} as icon_${id}`);
        return id;
    }
    const [ticket] = await client.call("ftinitupload", {
        clientftfid: Math.floor(Math.random() * 60000) + 1,
        name: `/icon_${id}`,
        cid: 0,
        cpw: "",
        size: data.length,
        overwrite: 1,
        resume: 0,
    });
    if (!ticket?.ftkey || !ticket?.port) {
        throw new Error(`ftinitupload returned no transfer key (${ticket?.msg ?? "no message"})`);
    }
    await send({ host, port: ticket.port, ftkey: ticket.ftkey, data });
    log(`Uploaded icon ${file} as icon_${id}`);
    return id;
}

/**
 * The server icon change: { virtualserver_icon_id } when the file sets an icon the server doesn't
 * show yet, otherwise {}. `connect` opens the file-transfer query client (SSH query) and is only
 * called when there is an icon. An icon that can't be uploaded is a warning, never a failed deploy.
 */
export async function serverIconChange(server, current, { connect, ...options }) {
    const file = server["icon-file"];
    if (file === undefined) return {};
    let client;
    try {
        client = await connect();
        const id = await ensureIcon(client, { ...options, file });
        if (sameIconId(current?.virtualserver_icon_id, id)) return {};
        return { virtualserver_icon_id: id };
    } catch (error) {
        (options.log ?? console.log)(`::warning::Server icon not applied: ${error.message}`);
        return {};
    } finally {
        client?.close?.();
    }
}
