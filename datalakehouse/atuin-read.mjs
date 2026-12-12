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
 * Read every history row, newest ordering by the source's own key.
 * @param {string} dbPath
 * @returns {Record<string, unknown>[]}
 */
export function readHistory(dbPath) {
  /** @type {DatabaseSync|null} */
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const statement = db.prepare("SELECT * FROM history ORDER BY timestamp, id");
    statement.setReadBigInts(true);
    return statement.all().map((row) => {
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
 * @returns {Record<string, unknown>[]}
 */
export function historyRecords(dbPath) {
  return readHistory(dbPath).map((row) =>
    makeRecord({
      source: "atuin",
      kind: "history",
      key: row.id === undefined || row.id === null ? undefined : String(row.id),
      ts: typeof row.timestamp === "number" || typeof row.timestamp === "string"
        ? row.timestamp
        : undefined,
      payload: row,
    }),
  );
}

/**
 * @param {string[]} argv
 * @returns {{db: string, route: string, token: string, dry: boolean, print: boolean, maxBytes: number, maxRows: number} | null}
 */
function parseArgs(argv) {
  const options = {
    db: "",
    route: process.env.AGENT_WAREHOUSE_ROUTE || "http://127.0.0.1:8787",
    token: process.env.AGENT_INGEST_TOKEN || "",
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
            "                      [--dry] [--print-records] [--max-bytes N] [--max-rows N]\n",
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
  const records = historyRecords(options.db);
  if (options.print) {
    for (const record of records) {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    }
    return;
  }
  if (options.dry) {
    process.stdout.write(
      `${JSON.stringify({ source: "atuin", db: options.db, records: records.length })}\n`,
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
