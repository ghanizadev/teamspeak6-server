import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeValue, formatCommand, parseRows, unescapeValue } from "../src/sshquery.mjs";

test("values are escaped the ServerQuery way", () => {
    assert.equal(escapeValue("/icon_1 a|b\\"), "\\/icon_1\\sa\\pb\\\\");
    assert.equal(unescapeValue("\\/icon_1\\sa\\pb\\\\"), "/icon_1 a|b\\");
    assert.equal(formatCommand("ftgetfileinfo", { cid: 0, cpw: "", name: "/icon_1" }), "ftgetfileinfo cid=0 cpw= name=\\/icon_1");
});

test("answers parse into rows of strings", () => {
    // As TeamSpeak 6.0.0-beta15 answered ftinitupload over SSH.
    const [ticket] = parseRows("clientftfid=7 serverftfid=1 ftkey=f9dd50dd2db4a6bebabe597c0433cd80 port=30033 seekpos=0 proto=0");
    assert.deepEqual(ticket, { clientftfid: "7", serverftfid: "1", ftkey: "f9dd50dd2db4a6bebabe597c0433cd80", port: "30033", seekpos: "0", proto: "0" });
    assert.deepEqual(parseRows("id=2568 msg=insufficient\\sclient\\spermissions failed_permid=151")[0].msg, "insufficient client permissions");
    assert.deepEqual(parseRows("name=a|name=b").map((r) => r.name), ["a", "b"]);
    assert.deepEqual(parseRows(""), []);
});
