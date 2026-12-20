#!/usr/bin/env node
/**
 * @fileoverview cold-export — a verifiable backup of every datalakehouse
 * dataset as zstd parquet (docs/d275/d288). Node replaces the shell/jq/jq
 * assembly; the host duckdb CLI still owns SQL (docs/d287).
 *
 * Usage: ./node-run.sh datalakehouse/cold-export.mjs [--out DIR] [--dataset NAME]... [--dry]
 *        ./node-run.sh datalakehouse/cold-export.mjs [--out DIR] [--db NAME] --table SCHEMA.TABLE... [--dry]
 */
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  apparentBytes,
  duckdbJson,
  envOr,
  isoSeconds,
  runDuckdb,
  sha256File,
  utcStamp,
} from "./warehouse-support.mjs";

const USAGE = `usage: cold-export.mjs [--out DIR] [--dataset NAME]... [--dry]
       cold-export.mjs [--out DIR] [--db NAME] --table SCHEMA.TABLE... [--dry]
  --out DIR        where the snapshots land (default MANAGED_EXPORT_DIR)
  --dataset NAME   export a built-in dataset: agent or atuin (repeatable;
                   default: both)
  --db NAME        database for explicit --table names (default MANAGED_WAREHOUSE_DB)
  --table T        export only this SCHEMA.TABLE from --db (repeatable)
  --dry            print what would be exported, per table, and write nothing
  writes <out>/snapshot-<UTC stamp>-<pid>/{<db>/<schema>.<table>.parquet,manifest.json}
  and replaces <out>/current with a symlink to the new snapshot only after every
  table exported and verified.
env: motherduck_token · MANAGED_WAREHOUSE_DB · ATUIN_WAREHOUSE_DB ·
     MANAGED_EXPORT_DIR`;

/** @param {string} message @param {number} [status] @returns {never} */
function fail(message, status = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(status);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{db:string,out:string,dry:boolean,datasets:string[],tables:string[]}} */
  const options = { db: "", out: "", dry: false, datasets: [], tables: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--db" || arg === "--out" || arg === "--dataset" || arg === "--table") {
      if (i + 1 >= argv.length) {
        fail(`cold-export: flag needs a value: ${arg}`, 64);
      }
      const value = argv[i + 1];
      if (value === undefined) { fail(`cold-export: flag needs a value: ${arg}`, 64); }
      i += 1;
      if (arg === "--db") { options.db = value; }
      else if (arg === "--out") { options.out = value; }
      else if (arg === "--dataset") { options.datasets.push(value); }
      else { options.tables.push(value); }
    } else if (arg === "--dry") {
      options.dry = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stderr.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      process.stderr.write(`cold-export: unknown flag: ${arg}\n${USAGE}\n`);
      process.exit(64);
    }
  }
  return options;
}

/** @param {string} key */
function orderFor(key) {
  switch (key) {
    case "pi.session": return "session_id";
    case "pi.entry": return "session_id, ts, id";
    case "harness.session": return "source, session_id";
    case "harness.entry": return "source, session_id, ts, id";
    case "atuin.history": return "timestamp, id";
    case "main.history": return "session, timestamp, id";
    default: return "1";
  }
}

/** @param {string} db @param {string} table @param {string[]} targets */
function addTarget(db, table, targets) {
  if (!/^[A-Za-z0-9_]+$/.test(db)) {
    fail(`cold-export: database must be letters, digits and underscore: ${db}`, 64);
  }
  if (!/^[A-Za-z0-9_.]+$/.test(table)) {
    fail(`cold-export: table must be letters, digits, underscore and dots: ${table}`, 64);
  }
  targets.push(`${db}:${table}`);
}

/**
 * @param {string} root
 * @returns {void}
 */
function chmodPrivate(root) {
  /** @param {string} path */
  const walk = (path) => {
    try {
      const stat = statSync(path);
      if (stat.isDirectory()) {
        for (const entry of readdirSync(path)) { walk(join(path, entry)); }
        chmodSync(path, Math.floor((stat.mode % 4096) / 64) * 64);
      } else if (!stat.isSymbolicLink()) {
        chmodSync(path, Math.floor((stat.mode % 4096) / 64) * 64);
      }
    } catch { /* best effort as in chmod -R ... || true */ }
  };
  walk(root);
}

async function main() {
  process.umask(0o077);
  const options = parseArgs(process.argv.slice(2));
  if (options.datasets.length > 0 && options.tables.length > 0) {
    fail("cold-export: use --dataset or --db/--table, not both", 64);
  }
  if (options.db !== "" && options.tables.length === 0) {
    fail("cold-export: --db requires --table; use --dataset for the built-in sets", 64);
  }

  const agentDb = envOr("MANAGED_WAREHOUSE_DB", "agent");
  const atuinDb = envOr("ATUIN_WAREHOUSE_DB", "atuin");
  const out = options.out === ""
    ? envOr("MANAGED_EXPORT_DIR", "") || join(envOr("XDG_DATA_HOME", join(process.env.HOME || "", ".local/share")), "managed-warehouse", "exports")
    : options.out;

  /** @type {string[]} */
  const targets = [];
  if (options.tables.length > 0) {
    const explicitDb = options.db || agentDb;
    for (const table of options.tables) { addTarget(explicitDb, table, targets); }
  } else {
    const datasets = options.datasets.length > 0 ? options.datasets : ["agent", "atuin"];
    for (const dataset of datasets) {
      if (dataset === "agent") {
        for (const table of ["pi.session", "pi.entry", "harness.session", "harness.entry", "atuin.history"]) {
          addTarget(agentDb, table, targets);
        }
      } else if (dataset === "atuin") {
        addTarget(atuinDb, "main.history", targets);
      } else {
        fail(`cold-export: unknown dataset: ${dataset} (agent|atuin)`, 64);
      }
    }
  }

  let token = envOr("motherduck_token", "");
  if (token === "") { token = envOr("MOTHERDUCK_TOKEN", ""); }
  if (token === "") { fail("cold-export: set motherduck_token (see README)", 1); }
  const env = { ...process.env, motherduck_token: token, MOTHERDUCK_TOKEN: token };

  /** @param {string} sql */
  const query = (sql) => {
    const result = duckdbJson(sql, { env });
    if (result.status !== 0) { process.exit(result.status ?? 1); }
    return result.parsed;
  };

  if (options.dry) {
    for (const target of targets) {
      const [db = "", table = ""] = target.split(":");
      const sql = `INSTALL motherduck; LOAD motherduck; ATTACH 'md:${db}' AS mdw;
SELECT (SELECT count(*) FROM mdw.${table}) AS rows, '${orderFor(table)}' AS order_by;`;
      const result = query(sql);
      const rows = Array.isArray(result) && result[0] ? result[0].rows : "";
      process.stdout.write(`cold-export: ${db}.${table} rows=${rows} order_by=${orderFor(table)}\n`);
    }
    process.stderr.write("cold-export: dry run, nothing written\n");
    return;
  }

  const stamp = utcStamp();
  const snapshot = join(out, `snapshot-${stamp}-${process.pid}`);
  const staging = join(out, `.staging-${stamp}-${process.pid}`);
  /** @type {Array<Record<string, unknown>>} */
  const tables = [];
  let written = 0;
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });

    for (const target of targets) {
      const [db = "", table = ""] = target.split(":");
      const key = `${db}.${table}`;
      const fileRel = `${db}/${table}.parquet`;
      const file = join(staging, fileRel);
      mkdirSync(join(staging, db), { recursive: true });
      const fileSql = file.replaceAll("'", "''");
      const status = runDuckdb(
        `INSTALL motherduck; LOAD motherduck; ATTACH 'md:${db}' AS mdw;
COPY (SELECT * FROM mdw.${table} ORDER BY ${orderFor(table)})
  TO '${fileSql}' (FORMAT PARQUET, COMPRESSION ZSTD);`,
        { env },
      );
      if (status !== 0) {
        fail(`cold-export: ${key} failed; no snapshot published`, 1);
      }
      const rowsJson = query(`SELECT count(*) AS n FROM read_parquet('${fileSql}');`);
      const rawRows = Array.isArray(rowsJson) && rowsJson[0] ? String(rowsJson[0].n) : "";
      if (!/^\d+$/.test(rawRows)) {
        fail(`cold-export: ${key} row count unreadable`, 1);
      }
      const bytes = statSync(file).size;
      const sum = sha256File(file);
      tables.push({
        key,
        source: `md:${db}`,
        table,
        file: fileRel,
        rows: Number(rawRows),
        bytes,
        sha256: sum,
      });
      written += 1;
      process.stderr.write(`cold-export: ${key} rows=${rawRows} bytes=${bytes}\n`);
    }
    if (written === 0) { fail("cold-export: no datasets selected", 1); }

    /** @type {Record<string, unknown>} */
    const tableMap = {};
    for (const row of tables) {
      const { key, ...value } = row;
      tableMap[String(key)] = value;
    }
    const manifest = {
      format: "parquet-zstd",
      generated_at: isoSeconds(),
      snapshot: snapshot.slice(snapshot.lastIndexOf("/") + 1),
      sources: [...new Set(tables.map((row) => row.source))].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)),
      tables: tableMap,
    };
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(staging, snapshot);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (error && /** @type {any} */ (error).status !== undefined) { throw error; }
    fail(`cold-export: ${error instanceof Error ? error.message : String(error)}`, 1);
  }

  chmodPrivate(snapshot);
  const current = join(out, "current");
  const link = join(out, `.current.${process.pid}`);
  symlinkSync(snapshot.slice(snapshot.lastIndexOf("/") + 1), link);
  try {
    renameSync(link, current);
  } catch {
    rmSync(link, { force: true });
    fail(`cold-export: ${snapshot} is complete but could not become ${current}`, 1);
  }
  const base = snapshot.slice(snapshot.lastIndexOf("/") + 1);
  process.stdout.write(`${snapshot}\n`);
  process.stderr.write(
    `cold-export: ${written} table(s), ${apparentBytes(snapshot)} bytes, current -> ${base}\n`,
  );
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
