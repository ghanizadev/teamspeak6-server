// Copies every row of the old TeamSpeak SQLite database into the MariaDB schema that
// TeamSpeak created itself (create_mariadb). Prints SQL for the `mariadb` client.
//
//   node sqlite-to-mariadb.mjs <tsserver.sqlitedb> <mariadb-columns.tsv> > data.sql
//
// mariadb-columns.tsv is "table<TAB>column" per line, from information_schema. Tables that
// exist in both databases are emptied and refilled; tables only in MariaDB are left alone.
// A SQLite column with no MariaDB counterpart stops the migration rather than drop data.
// Strings and blobs are written as hex literals, so no escaping or charset guessing is needed.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SKIPPED_TABLES = new Set(["sqlite_sequence", "sqlite_stat1"]);
const ROWS_PER_INSERT = 200;

export function parseColumns(tsv) {
    const tables = new Map();
    for (const line of tsv.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [table, column] = line.split("\t");
        if (!tables.has(table)) tables.set(table, new Set());
        tables.get(table).add(column);
    }
    return tables;
}

function quoteName(name) {
    return "`" + String(name).replaceAll("`", "``") + "`";
}

export function sqlValue(value) {
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new Error(`Cannot write non-finite number ${value}`);
        return Number.isInteger(value) ? value.toString() : value.toPrecision(17);
    }
    if (typeof value === "string") {
        return value === "" ? "''" : `X'${Buffer.from(value, "utf8").toString("hex")}'`;
    }
    if (value instanceof Uint8Array) {
        return value.length === 0 ? "''" : `X'${Buffer.from(value).toString("hex")}'`;
    }
    throw new Error(`Unsupported value type ${typeof value}`);
}

/** Returns { sql, summary } for the SQLite database `db` (a node:sqlite DatabaseSync). */
export function buildImportSql(db, mariaTables) {
    const sqliteTables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => row.name)
        .filter((name) => !SKIPPED_TABLES.has(name));

    const problems = [];
    for (const table of sqliteTables) {
        const target = mariaTables.get(table);
        if (!target) {
            const rows = db.prepare(`SELECT COUNT(*) AS n FROM "${table.replaceAll('"', '""')}"`).get().n;
            if (rows > 0) problems.push(`table ${table} (${rows} rows) does not exist in MariaDB`);
            continue;
        }
        for (const column of db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all()) {
            if (!target.has(column.name)) problems.push(`column ${table}.${column.name} does not exist in MariaDB`);
        }
    }
    if (problems.length > 0) {
        throw new Error(`The SQLite data doesn't fit the MariaDB schema:\n- ${problems.join("\n- ")}`);
    }

    const lines = ["SET NAMES utf8mb4;", "SET FOREIGN_KEY_CHECKS = 0;", "SET UNIQUE_CHECKS = 0;", "START TRANSACTION;"];
    const summary = [];
    for (const table of sqliteTables.filter((name) => mariaTables.has(name))) {
        const columns = db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all().map((column) => column.name);
        const select = db.prepare(`SELECT ${columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ")} FROM "${table.replaceAll('"', '""')}"`);
        select.setReadBigInts(true);
        const rows = select.all();
        lines.push(`DELETE FROM ${quoteName(table)};`);
        for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) {
            const values = rows
                .slice(start, start + ROWS_PER_INSERT)
                .map((row) => `(${columns.map((column) => sqlValue(row[column])).join(",")})`);
            lines.push(`INSERT INTO ${quoteName(table)} (${columns.map(quoteName).join(",")}) VALUES\n${values.join(",\n")};`);
        }
        summary.push({ table, rows: rows.length });
    }
    lines.push("COMMIT;", "SET UNIQUE_CHECKS = 1;", "SET FOREIGN_KEY_CHECKS = 1;");
    return { sql: lines.join("\n") + "\n", summary };
}

async function main() {
    const [sqlitePath, columnsPath] = process.argv.slice(2);
    if (!sqlitePath || !columnsPath) {
        console.error("Usage: node sqlite-to-mariadb.mjs <tsserver.sqlitedb> <mariadb-columns.tsv>");
        process.exit(2);
    }
    const { DatabaseSync } = await import("node:sqlite");
    // Opened read-write on purpose: SQLite replays the -wal file next to the database.
    const db = new DatabaseSync(sqlitePath);
    const integrity = db.prepare("PRAGMA integrity_check").get();
    if (Object.values(integrity)[0] !== "ok") {
        throw new Error(`SQLite integrity check failed: ${JSON.stringify(integrity)}`);
    }
    const { sql, summary } = buildImportSql(db, parseColumns(readFileSync(columnsPath, "utf8")));
    process.stdout.write(sql);
    for (const { table, rows } of summary) console.error(`${table}: ${rows} rows`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
