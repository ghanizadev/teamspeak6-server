// Minimal TeamSpeak SSH ServerQuery client, used only for file transfer.
//
// WebQuery (HTTP) refuses the ft* commands on TeamSpeak 6 ("command not in api key scope", checked
// on 6.0.0-beta15), so icon uploads go through the SSH query instead. It listens on 127.0.0.1 inside
// the TeamSpeak container, which the applier shares, and logs in as serveradmin with the password
// from Secrets Manager. Commands are plain text lines; each answer ends with "error id=N msg=...".
import { Client } from "ssh2";

const ESCAPES = [
    ["\\", "\\\\"],
    ["/", "\\/"],
    [" ", "\\s"],
    ["|", "\\p"],
    ["\n", "\\n"],
    ["\r", "\\r"],
    ["\t", "\\t"],
];

export function escapeValue(value) {
    return ESCAPES.reduce((text, [raw, escaped]) => text.split(raw).join(escaped), String(value));
}

export function unescapeValue(value) {
    return value.replace(/\\(\\|\/|s|p|n|r|t)/g, (_, c) => ({ "\\": "\\", "/": "/", s: " ", p: "|", n: "\n", r: "\r", t: "\t" })[c]);
}

/** Builds a command line: `ftinitupload cid=0 cpw= name=\/icon_1`. */
export function formatCommand(command, parameters = {}) {
    const parts = Object.entries(parameters).map(([key, value]) => `${key}=${escapeValue(value)}`);
    return [command, ...parts].join(" ");
}

/** Parses "a=1 b=x|a=2" into rows of strings. */
export function parseRows(line) {
    if (!line) return [];
    return line.split("|").map((row) =>
        Object.fromEntries(
            row.split(" ").filter(Boolean).map((pair) => {
                const at = pair.indexOf("=");
                return at < 0 ? [pair, ""] : [pair.slice(0, at), unescapeValue(pair.slice(at + 1))];
            }),
        ),
    );
}

export class SshQueryError extends Error {
    constructor(command, status) {
        super(`SSH query ${command} failed with code ${status.id}: ${status.msg}`);
        this.command = command;
        this.code = Number(status.id);
    }
}

/**
 * Connects, logs in through SSH and selects the virtual server. Returns { call, close } where
 * call(command, parameters) resolves to rows, like the WebQuery client.
 */
export function connectSshQuery({ host = "127.0.0.1", port = 10022, username = "serveradmin", password, serverId = 1, timeoutMs = 15000 }) {
    if (!password) return Promise.reject(new Error("The SSH query password is empty (TS6_QUERY_ADMIN_PASSWORD)"));
    return new Promise((resolve, reject) => {
        const connection = new Client();
        let buffer = "";
        let pending = null;
        const queue = [];

        const settle = (line) => {
            const current = pending;
            if (!current) return;
            if (line.startsWith("error ")) {
                pending = null;
                clearTimeout(current.timer);
                const [status] = parseRows(line.slice("error ".length));
                if (status.id === "0") current.resolve(parseRows(current.data.join("|")));
                else current.reject(new SshQueryError(current.command, status));
                sendNext();
            } else if (line.trim()) {
                current.data.push(line.trim());
            }
        };

        let stream;
        const sendNext = () => {
            if (pending || queue.length === 0) return;
            pending = queue.shift();
            pending.timer = setTimeout(() => {
                const timedOut = pending;
                pending = null;
                timedOut.reject(new Error(`SSH query ${timedOut.command} timed out`));
                connection.end();
            }, timeoutMs);
            stream.write(`${pending.line}\n`);
        };

        const call = (command, parameters) =>
            new Promise((resolveCall, rejectCall) => {
                queue.push({ command, line: formatCommand(command, parameters), data: [], resolve: resolveCall, reject: rejectCall });
                sendNext();
            });
        const close = () => connection.end();

        connection
            .on("ready", () => {
                connection.shell(false, (error, shell) => {
                    if (error) return reject(error);
                    stream = shell;
                    let greeted = false;
                    shell.on("data", (chunk) => {
                        buffer += chunk.toString("utf8");
                        let newline;
                        while ((newline = buffer.search(/\r?\n/)) >= 0) {
                            const line = buffer.slice(0, newline).replace(/\r/g, "");
                            buffer = buffer.slice(newline + 1).replace(/^\r/, "");
                            // The greeting ("TS3", "Welcome ...") comes before the first command.
                            if (!greeted) {
                                if (line.startsWith("Welcome")) {
                                    greeted = true;
                                    call("use", { sid: serverId }).then(() => resolve({ call, close }), reject);
                                }
                                continue;
                            }
                            settle(line);
                        }
                    });
                    shell.on("close", () => {
                        if (pending) pending.reject(new Error("SSH query connection closed"));
                    });
                });
            })
            .on("error", reject)
            .connect({ host, port, username, password, readyTimeout: timeoutMs });
    });
}
