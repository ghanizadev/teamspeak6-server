import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildImportSql, parseColumns, sqlValue } from "../deploy/migrate/sqlite-to-mariadb.mjs";

function sampleDb() {
    const db = new DatabaseSync(":memory:");
    db.exec(`
        CREATE TABLE clients (client_id INTEGER PRIMARY KEY, client_nickname TEXT, client_lastconnected INTEGER, avatar BLOB);
        CREATE TABLE channels (channel_id INTEGER PRIMARY KEY, channel_name TEXT);
        CREATE TABLE empty_only_in_sqlite (x INTEGER);
    `);
    db.prepare("INSERT INTO clients VALUES (?, ?, ?, ?)").run(1, "Jean 🎧 'quote' \\ back", 9007199254740993n, new Uint8Array([0, 255]));
    db.prepare("INSERT INTO clients VALUES (?, ?, ?, ?)").run(2, "", null, null);
    db.prepare("INSERT INTO channels VALUES (?, ?)").run(1, "Lobby");
    return db;
}

test("sqlValue writes strings and blobs as hex and keeps big integers exact", () => {
    assert.equal(sqlValue(null), "NULL");
    assert.equal(sqlValue(9007199254740993n), "9007199254740993");
    assert.equal(sqlValue("a'b"), "X'612762'");
    assert.equal(sqlValue(""), "''");
    assert.equal(sqlValue(new Uint8Array([0, 255])), "X'00ff'");
    assert.equal(sqlValue(1.5), "1.5000000000000000");
});

test("buildImportSql empties and refills tables present in both databases", () => {
    const maria = parseColumns("clients\tclient_id\nclients\tclient_nickname\nclients\tclient_lastconnected\nclients\tavatar\nchannels\tchannel_id\nchannels\tchannel_name\nonly_in_maria\tid\n");
    const { sql, summary } = buildImportSql(sampleDb(), maria);
    assert.deepEqual(summary, [{ table: "channels", rows: 1 }, { table: "clients", rows: 2 }]);
    assert.match(sql, /^SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;/);
    assert.match(sql, /DELETE FROM `clients`;\nINSERT INTO `clients` \(`client_id`,`client_nickname`,`client_lastconnected`,`avatar`\) VALUES/);
    assert.match(sql, /\(1,X'[0-9a-f]+',9007199254740993,X'00ff'\)/);
    assert.match(sql, /\(2,'',NULL,NULL\)/);
    assert.doesNotMatch(sql, /only_in_maria/, "tables only in MariaDB are left alone");
    assert.match(sql, /COMMIT;/);
});

test("buildImportSql refuses to drop columns or tables with data", () => {
    const maria = parseColumns("clients\tclient_id\nchannels\tchannel_id\nchannels\tchannel_name\n");
    assert.throws(() => buildImportSql(sampleDb(), maria), /column clients\.client_nickname does not exist in MariaDB/);
    const db = sampleDb();
    db.exec("INSERT INTO empty_only_in_sqlite VALUES (1)");
    assert.throws(() => buildImportSql(db, parseColumns("clients\tclient_id\nclients\tclient_nickname\nclients\tclient_lastconnected\nclients\tavatar\nchannels\tchannel_id\nchannels\tchannel_name\n")), /table empty_only_in_sqlite \(1 rows\)/);
});
