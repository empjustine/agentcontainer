#!/usr/bin/env node
/**
 * @fileoverview atuin-read — the atuin history producer for the managed
 * ingestion plane (docs/d291).
 *
 * WHAT: opens `history.db` read-only, maps each `history` row into the managed
 * record envelope, and either prints the records or posts them through
 * `ingest-client.mjs`. It holds no MotherDuck token and builds no warehouse
 * SQL: the trusted fold owns the atuin column plan.
 *
 * WHY node: the harness reader already uses node inside the launcher image, and
 * node:sqlite reads the same WAL database without a DuckDB attachment. The
 * reader must not depend on the MotherDuck extension, which is the whole point
 * of the managed transport (docs/d290/d291).
 *
 * WHY the timestamp can become a string: a BigInt outside JavaScript's safe
 * integer range would otherwise lose precision in JSON. The warehouse plan
 * casts the payload field to DOUBLE for `to_timestamp`, so the exact nanosecond
 * spelling survives the wire as text.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { makeRecord, postRecords } from "./ingest-client.mjs";

/**
 * @param {bigint} value
 * @returns {number|string}
 */
function safeInteger(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) &&
    value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : value.toString();
}

/**
 * Convert the sqlite value shapes JSON can carry. A blob is the only value that
 * is not already JSON-native; atuin's history table has none today, but a
 * later column must not make the whole row unreadable.
 * @param {unknown} value
 * @returns {unknown}
 */
function jsonValue(value) {
  if (typeof value === "bigint") {
    return safeInteger(value);
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("base64");
  }
  return value;
}

/**
 * @typedef {object} Cursor
 * @property {string} timestamp the last row's source timestamp
 * @property {string} id the last row's source identity
 */

/**
 * A cursor is only a transport checkpoint: it lets a routine run send the rows
 * after the last acked one instead of re-posting the whole history. It is not
 * a warehouse identity — the fold still decides what a row means.
 * @param {string|null|undefined} value
 * @returns {Cursor|null}
 */
export function parseCursor(value) {
  if (value === null || value === undefined || value === "") { return null; }
  /** @type {any} */
  let parsed;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return null;
  }
  if (
    !parsed || typeof parsed !== "object" ||
    !/^-?\d+$/.test(String(parsed.timestamp)) ||
    typeof parsed.id !== "string" || parsed.id === ""
  ) {
    return null;
  }
  return { timestamp: String(parsed.timestamp), id: parsed.id };
}

/**
 * Read the cursor file, if any. A missing or unreadable cursor means "start
 * from the beginning": the managed log absorbs re-sent rows and the fold's
 * first-write-wins keeps the warehouse stable.
 * @param {string} file
 * @returns {Cursor|null}
 */
export function readCursor(file) {
  try {
    return parseCursor(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Write the cursor after the whole batch was acked. The write is a temp file
 * plus rename, so a crash leaves the previous cursor rather than a half-line.
 * @param {string} file
 * @param {Record<string, unknown>[]} records
 * @returns {void}
 */
export function writeCursor(file, records) {
  if (records.length === 0) { return; }
  const last = records.at(-1);
  if (!last) { return; }
  const payload = /** @type {Record<string, any>} */ (last.payload);
  if (!payload || payload.timestamp === undefined || payload.id === undefined) {
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    temp,
    `${JSON.stringify({
      timestamp: String(payload.timestamp),
      id: String(payload.id),
      updated_at: new Date().toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  renameSync(temp, file);
}

/**
 * The cursor file for one `history.db`. The path is hashed so two data
 * directories with the same basename do not share a checkpoint.
 * @param {string} dir
 * @param {string} dbPath
 * @returns {string}
 */
export function cursorPath(dir, dbPath) {
  const digest = createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 24);
  return join(dir, `${digest}.json`);
}

/**
 * Read history rows in source order, optionally after the last acked cursor.
 * @param {string} dbPath
 * @param {Cursor|null} [since]
 * @returns {Record<string, unknown>[]}
 */
export function readHistory(dbPath, since = null) {
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const statement = since
      ? db.prepare(
        "SELECT * FROM history WHERE timestamp > ? OR (timestamp = ? AND id > ?) ORDER BY timestamp, id",
      )
      : db.prepare("SELECT * FROM history ORDER BY timestamp, id");
    statement.setReadBigInts(true);
    const rows = since
      ? statement.all(BigInt(since.timestamp), BigInt(since.timestamp), since.id)
      : statement.all();
    return rows.map((row) => {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [key, value] of Object.entries(row)) {
        out[key] = jsonValue(value);
      }
      return out;
    });
  } catch (error) {
    throw new Error(
      `cannot read ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    if (db !== null) {
      db.close();
    }
  }
}

/**
 * @param {string} dbPath
 * @param {Cursor|null} [since]
 * @returns {Record<string, unknown>[]}
 */
export function historyRecords(dbPath, since = null) {
  return readHistory(dbPath, since).map((row) =>
    makeRecord({
      source: "atuin",
      kind: "history",
      key: typeof row.id === "string" || typeof row.id === "number" ? String(row.id) : undefined,
      ts: typeof row.timestamp === "number" || typeof row.timestamp === "string"
        ? row.timestamp
        : undefined,
      payload: row,
    }),
  );
}

/**
 * @param {string[]} argv
 * @returns {{db: string, route: string, token: string, cursorDir: string, dry: boolean, print: boolean, maxBytes: number, maxRows: number} | null}
 */
function parseArgs(argv) {
  const options = {
    db: "",
    route: process.env.MANAGED_INGEST_ROUTE || "http://127.0.0.1:8787",
    token: process.env.MANAGED_INGEST_TOKEN || "",
    cursorDir: process.env.ATUIN_WAREHOUSE_CURSOR_DIR || "",
    dry: false,
    print: false,
    maxBytes: 4 * 1024 * 1024,
    maxRows: 1000,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      const value = argv[i];
      if (typeof value !== "string") {
        throw new Error(`${arg} needs a value`);
      }
      return value;
    };
    switch (arg) {
      case "--db":
        options.db = next();
        break;
      case "--route":
        options.route = next();
        break;
      case "--token":
        options.token = next();
        break;
      case "--cursor-dir":
        options.cursorDir = next();
        break;
      case "--max-bytes":
        options.maxBytes = Number(next());
        break;
      case "--max-rows":
        options.maxRows = Number(next());
        break;
      case "--dry":
        options.dry = true;
        break;
      case "--print-records":
        options.print = true;
        break;
      case "-h":
      case "--help":
        process.stdout.write(
          "usage: atuin-read.mjs --db HISTORY_DB [--route URL] [--token TOKEN]\n" +
            "                      [--cursor-dir DIR] [--dry] [--print-records]\n" +
            "                      [--max-bytes N] [--max-rows N]\n",
        );
        return null;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.db) {
    throw new Error("--db is required");
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options === null) {
    return;
  }
  const cursorFile = options.cursorDir
    ? cursorPath(options.cursorDir, options.db)
    : "";
  const since = cursorFile ? readCursor(cursorFile) : null;
  const records = historyRecords(options.db, since);
  if (options.print) {
    for (const record of records) {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    }
    return;
  }
  if (options.dry) {
    process.stdout.write(
      `${JSON.stringify({
        source: "atuin",
        db: options.db,
        records: records.length,
        since,
      })}\n`,
    );
    return;
  }
  const result = await postRecords({
    route: options.route,
    token: options.token,
    producer: "atuin-read",
    records,
    maxBytes: options.maxBytes,
    maxRows: options.maxRows,
  });
  if (cursorFile) {
    writeCursor(cursorFile, records);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`atuin-read: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
