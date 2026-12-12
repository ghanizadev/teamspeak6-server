import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureIcon, iconFileProblems, iconId, iconPath, MAX_ICON_BYTES, sameIconId, sendFile, serverIconChange } from "../src/icons.mjs";

const png = Buffer.from("fake png bytes");
const id = iconId(png);

/** A fake WebQuery for the file-transfer commands. `stored` holds the icon names on the server. */
function fakeFileServer({ stored = new Map(), initFails = false } = {}) {
    const calls = [];
    const client = {
        async call(command, body) {
            calls.push({ command, body });
            if (command === "ftgetfileinfo") {
                if (!stored.has(body.name)) throw Object.assign(new Error("file not found"), { code: 2051 });
                return [{ name: body.name, size: String(stored.get(body.name)) }];
            }
            if (command === "ftinitupload") {
                if (initFails) throw Object.assign(new Error("WebQuery ftinitupload failed with code 1538"), { code: 1538 });
                return [{ clientftfid: String(body.clientftfid), serverftfid: "1", ftkey: "k".repeat(32), port: "30033", size: String(body.size) }];
            }
            throw new Error(`unexpected ${command}`);
        },
    };
    const sent = [];
    const send = async ({ port, ftkey, data }) => {
        sent.push({ port, ftkey, data });
        stored.set(`/icon_${iconId(data)}`, data.length);
    };
    return { client, calls, sent, send, stored };
}

const options = (fake, extra = {}) => ({ iconsDir: "/icons", readFile: () => png, send: fake.send, log: () => {}, connect: async () => fake.client, ...extra });

test("the icon ID is the unsigned CRC32 and matches signed values from the server", () => {
    assert.equal(iconId(Buffer.from("123456789")), 0xcbf43926);
    assert.ok(sameIconId(String(0xcbf43926 | 0), 0xcbf43926), "signed and unsigned forms are the same icon");
    assert.ok(sameIconId(String(0xcbf43926), 0xcbf43926));
    assert.ok(!sameIconId("0", 0xcbf43926));
    assert.ok(!sameIconId(undefined, 0xcbf43926));
});

test("icon paths stay inside the icons folder", () => {
    assert.equal(iconPath("/icons", "groups/admin.png"), "/icons/groups/admin.png");
    assert.throws(() => iconPath("/icons", "../secrets/key"), /inside assets\/icons/);
    assert.throws(() => iconPath("/icons", "/etc/passwd"), /inside assets\/icons/);
});

test("a new icon is uploaded once, then found on the server", async () => {
    const fake = fakeFileServer();
    assert.equal(await ensureIcon(fake.client, options(fake, { file: "server.png" })), id);
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.sent[0].ftkey, "k".repeat(32));
    const init = fake.calls.find((c) => c.command === "ftinitupload").body;
    assert.deepEqual({ ...init, clientftfid: 0 }, { clientftfid: 0, name: `/icon_${id}`, cid: 0, cpw: "", size: png.length, overwrite: 1, resume: 0 });

    assert.equal(await ensureIcon(fake.client, options(fake, { file: "server.png" })), id);
    assert.equal(fake.sent.length, 1, "an unchanged icon is not uploaded again");
});

test("an incomplete icon on the server (wrong size) is uploaded again", async () => {
    const fake = fakeFileServer({ stored: new Map([[`/icon_${id}`, 0]]) });
    await ensureIcon(fake.client, options(fake, { file: "server.png" }));
    assert.equal(fake.sent.length, 1);
});

test("a dry run reports the upload without sending anything", async () => {
    const fake = fakeFileServer();
    const log = [];
    await ensureIcon(fake.client, options(fake, { file: "server.png", dryRun: true, log: (m) => log.push(m) }));
    assert.equal(fake.sent.length, 0);
    assert.ok(!fake.calls.some((c) => c.command === "ftinitupload"));
    assert.match(log.join("\n"), new RegExp(`Would upload icon server.png as icon_${id}`));
});

test("the server icon is set only when it differs", async () => {
    const fake = fakeFileServer();
    const server = { "icon-file": "server.png" };
    assert.deepEqual(await serverIconChange(server, {}, options(fake)), { virtualserver_icon_id: id });
    assert.deepEqual(await serverIconChange(server, { virtualserver_icon_id: String(id | 0) }, options(fake)), {});
    assert.deepEqual(await serverIconChange({}, {}, options(fake)), {});
});

test("a failed upload is a warning, not a failed deploy", async () => {
    const fake = fakeFileServer({ initFails: true });
    const log = [];
    const change = await serverIconChange({ "icon-file": "server.png" }, {}, options(fake, { log: (m) => log.push(m) }));
    assert.deepEqual(change, {});
    assert.match(log.join("\n"), /^::warning::Server icon not applied: .*ftinitupload failed/m);
});

test("sendFile writes the key, then the data, and finishes when the server closes", async (t) => {
    let received = Buffer.alloc(0);
    const server = net.createServer((socket) => {
        socket.on("data", (chunk) => {
            received = Buffer.concat([received, chunk]);
            if (received.length >= 32 + png.length) socket.end();
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    await sendFile({ port: server.address().port, ftkey: "k".repeat(32), data: png });
    assert.equal(received.toString(), "k".repeat(32) + png.toString());
});

test("icon files are checked before a deploy", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "icons-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "ok.png"), png);
    writeFileSync(join(dir, "big.png"), Buffer.alloc(MAX_ICON_BYTES + 1));
    assert.deepEqual(iconFileProblems({ server: { "icon-file": "ok.png" } }, dir), []);
    assert.match(iconFileProblems({ server: { "icon-file": "missing.png" } }, dir)[0], /missing\.png not found in assets\/icons/);
    assert.match(iconFileProblems({ server: { "icon-file": "big.png" } }, dir)[0], /8193 bytes/);
});
