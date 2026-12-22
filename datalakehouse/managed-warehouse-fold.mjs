#!/usr/bin/env node
/**
 * @fileoverview managed-warehouse-fold — the spool collector: spool to MotherDuck,
 * streamed, with first-write-wins inserts, dead letters and changed-row
 * quarantine (docs/d180/d203/d217/d221/d291). Node replaces the bash/jq glue;
 * the host duckdb CLI still owns SQL (docs/d287).
 */
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireSpoolLock, envInt, envOr, isFile, isoSeconds } from "./warehouse-support.mjs";
const USAGE = `usage: managed-warehouse-fold.mjs [--spool FILE] [--db NAME] [--batch-rows N]
                                     [--keep] [--dry] [--print-rows] [--managed]
  --spool FILE       spool to consume (default MANAGED_FOLD_SPOOL)
  --db NAME          target MotherDuck database (default MANAGED_WAREHOUSE_DB, else agent)
  --batch-rows N     rows per apply batch (default 5000)
  --managed          consume managed records (docs/d291): the default spool is
                     MANAGED_INGEST_SPOOL, and atuin rows land in
                     mdw.atuin.history. Without --spool this is the managed log.
  --deadlog FILE     dead-letter queue for an unfixable line (default
                     <spool>.dead.ndjson)
  --changedlog FILE  rows the warehouse declined because the key was taken by
                     different content (default <spool>.changed.ndjson)
  --keep             do not delete a spool file after folding it
  --dry              normalise and count, write and delete nothing (no token)
  --print-rows       print the normalised rows, write and delete nothing (no token)
  --backfill-hash    fill row_hash on rows landed before the column existed (one
                     narrow upsert on NULL rows, once; use --dry to see the count)
  a row's source decides its target: absent or "pi" -> mdw.pi, atuin ->
  mdw.atuin, anything else -> mdw.harness (docs/d221/d291)
env: motherduck_token · MANAGED_WAREHOUSE_DB · MANAGED_FOLD_SPOOL
     MANAGED_INGEST_SPOOL · MANAGED_FOLD_BATCH_ROWS
     MANAGED_FOLD_BATCH_BYTES · MANAGED_FOLD_DEADLOG
     MANAGED_FOLD_DLQ_CONTEXT · MANAGED_FOLD_CHANGEDLOG
notes: --backfill-hash takes the shared <spool>.lock and never rotates a spool;
       run it with the daemon's self-fold off, then check \`remaining=0\``;

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = {
    spool: "", db: "", batchRows: "", deadlog: "", changedlog: "",
    keep: false, dry: false, printRows: false, backfillHash: false, managed: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (["--spool", "--db", "--batch-rows", "--deadlog", "--changedlog"].includes(arg)) {
      if (i + 1 >= argv.length) {
        process.stderr.write(`flag needs a value: ${arg}\n`);
        process.exit(64);
      }
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write(`flag needs a value: ${arg}\n`);
        process.exit(64);
      }
      i += 1;
      if (arg === "--spool") { options.spool = value; }
      else if (arg === "--db") { options.db = value; }
      else if (arg === "--batch-rows") { options.batchRows = value; }
      else if (arg === "--deadlog") { options.deadlog = value; }
      else { options.changedlog = value; }
    } else if (arg === "--keep") { options.keep = true; }
    else if (arg === "--dry") { options.dry = true; }
    else if (arg === "--print-rows") { options.printRows = true; }
    else if (arg === "--backfill-hash") { options.backfillHash = true; }
    else if (arg === "--managed") { options.managed = true; }
    else if (arg === "-h" || arg === "--help") { process.stderr.write(`${USAGE}\n`); process.exit(0); }
    else { process.stderr.write(`unknown flag: ${arg}\n${USAGE}\n`); process.exit(64); }
  }
  return options;
}

/** @param {string} line */
function lineHash(line) {
  return createHash("sha256").update(line).digest("hex");
}

/** @param {any} value @param {any} fallback */
function coalesce(value, fallback) {
  return value === null || value === undefined || value === false ? fallback : value;
}

/**
 * @param {string} line
 * @param {number} n
 * @param {string} hash
 * @returns {[string, string, string]} [schema, kind, rowJson]
 */
function normalise(line, n, hash) {
  const row = JSON.parse(line);
  const src = coalesce(row.source, "pi");
  /** @type {string} */
  let schema;
  /** @type {string} */
  let kind;
  /** @type {any} */
  let out;
  const saidSession = row.kind === "session" || row.type === "session";
  const piSession = saidSession || (
    row.session_id !== null && row.session_id !== undefined &&
    (row.id === null || row.id === undefined) &&
    (row.payload === null || row.payload === undefined) &&
    (row.session_file !== null && row.session_file !== undefined ||
      row.store !== null && row.store !== undefined ||
      row.version !== null && row.version !== undefined ||
      row.parent_session !== null && row.parent_session !== undefined ||
      row.started_at !== null && row.started_at !== undefined)
  );
  const body = coalesce(row.payload, row);
  if (src === "pi") {
    if (piSession) {
      schema = "pi";
      kind = "session";
      out = {
        session_file: coalesce(row.session_file, "spool"),
        store: coalesce(row.store, "spool"),
        session_id: coalesce(row.session_id, row.id) ?? null,
        cwd: row.cwd ?? null,
        version: row.version ?? null,
        parent_session: row.parent_session ?? null,
        started_at: coalesce(row.started_at, coalesce(row.timestamp, null)),
      };
    } else if (row.id !== null && row.id !== undefined && row.payload !== null && row.payload !== undefined) {
      schema = "pi";
      kind = "entry";
      out = row;
    } else {
      schema = "pi";
      kind = "entry";
      out = {
        session_id: coalesce(row.session_id, ""),
        session_file: coalesce(row.session_file, "spool"),
        store: coalesce(row.store, "spool"),
        line_no: coalesce(row.line_no, n),
        id: coalesce(row.id, `spool-${hash}`),
        parent_id: row.parent_id ?? null,
        type: row.type ?? null,
        ts: coalesce(row.ts, coalesce(row.timestamp, null)),
        payload: row,
      };
    }
  } else if (src === "atuin" && (row.kind ?? "") === "history") {
    schema = "atuin";
    kind = "history";
    out = { ...body, payload: body };
  } else if (saidSession) {
    schema = "harness";
    kind = "session";
    out = {
      source: src,
      session_id: coalesce(row.session_id, coalesce(row.id, `spool-${hash}`)),
      parent_session: row.parent_session ?? null,
      cwd: row.cwd ?? null,
      started_at: coalesce(row.started_at, coalesce(row.ts, coalesce(row.timestamp, null))),
      rev: coalesce(row.rev, row.revision ?? null),
      payload: body,
    };
  } else {
    schema = "harness";
    kind = "entry";
    out = {
      source: src,
      session_id: coalesce(row.session_id, ""),
      id: coalesce(row.id, coalesce(row.message_id, `spool-${hash}`)),
      parent_id: row.parent_id ?? null,
      seq: coalesce(row.seq, coalesce(row.line_no, n)),
      type: coalesce(row.type, row.kind ?? null),
      ts: coalesce(row.ts, row.timestamp ?? null),
      store: coalesce(row.store, "spool"),
      rev: coalesce(row.rev, row.revision ?? null),
      payload: body,
    };
  }
  return [schema, kind, JSON.stringify(out)];
}

/** @param {string} token @param {string} warehouse */
function makeDbTools(token, warehouse) {
  const env = { ...process.env };
  if (token !== "") {
    env.motherduck_token = token;
    env.MOTHERDUCK_TOKEN = token;
  }
  /** @param {string[]} args @param {boolean} [inherit] */
  const run = (args, inherit = false) => spawnSync("duckdb", args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", inherit ? "inherit" : "pipe", inherit ? "inherit" : "pipe"],
  });
  const ensureDb = () => {
    const result = run([`md:${warehouse}`, "-c", "SELECT 1;"]);
    if (result.status === 0) { return true; }
    const combined = `${result.stdout || ""}${result.stderr || ""}`;
    if (combined !== "") { process.stderr.write(combined.endsWith("\n") ? combined : `${combined}\n`); }
    return false;
  };
  /** @param {string} sql @returns {import("node:child_process").SpawnSyncReturns<string>} */
  const query = (sql) => run(["-json", "-c", sql]);
  return { env, run, ensureDb, query };
}

async function main() {
  process.umask(0o077);
  const options = parseArgs(process.argv.slice(2));
  const home = process.env.HOME || "";
  const defaultSpool = `${envOr("XDG_DATA_HOME", `${home}/.local/share`, process.env)}/managed-warehouse/spool.ndjson`;
  let spool = envOr("MANAGED_FOLD_SPOOL", "", process.env);
  if (options.spool !== "") { spool = options.spool; }
  if (spool === "") { spool = defaultSpool; }
  if (options.managed && options.spool === "") {
    spool = envOr("MANAGED_INGEST_SPOOL", "", process.env) || `${dirname(defaultSpool)}/managed.ndjson`;
  }
  const warehouse = options.db === "" ? envOr("MANAGED_WAREHOUSE_DB", "agent", process.env) : options.db;
  const batchRows = options.batchRows === "" ? envInt("MANAGED_FOLD_BATCH_ROWS", 5000, process.env, (line) => process.stderr.write(`managed-warehouse-fold: ${line}\n`)) : Number(options.batchRows);
  const batchBytesMax = envInt("MANAGED_FOLD_BATCH_BYTES", 33_554_432, process.env, (line) => process.stderr.write(`managed-warehouse-fold: ${line}\n`));
  const dlqContext = envInt("MANAGED_FOLD_DLQ_CONTEXT", 3, process.env, (line) => process.stderr.write(`managed-warehouse-fold: ${line}\n`));
  const deadlog = options.deadlog === "" ? (envOr("MANAGED_FOLD_DEADLOG", "", process.env) || `${spool}.dead.ndjson`) : options.deadlog;
  const changedlog = options.changedlog === "" ? (envOr("MANAGED_FOLD_CHANGEDLOG", "", process.env) || `${spool}.changed.ndjson`) : options.changedlog;
  if (!/^[A-Za-z0-9_]+$/.test(warehouse)) {
    process.stderr.write("managed-warehouse-fold: --db/MANAGED_WAREHOUSE_DB must be a simple database name\n");
    process.exit(64);
  }

  const sideEffects = !options.dry && !options.printRows;
  /** @type {{ release: () => void } | null} */
  let lock = null;
  if (sideEffects) {
    lock = acquireSpoolLock(spool, "managed-warehouse-fold");
  }
  if (sideEffects && !options.backfillHash) {
    try { renameSync(spool, `${spool}.rm.${process.pid}`); } catch { /* ENOENT is nothing to freeze */ }
  }

  const parent = dirname(spool);
  const base = basename(spool);
  /** @type {string[]} */
  let candidates = [];
  try {
    for (const name of readdirSync(parent)) {
      if (name.startsWith(`${base}.rm.`)) { candidates.push(join(parent, name)); }
      else if (!sideEffects && name === base) { candidates.push(join(parent, name)); }
    }
  } catch { /* parent absent */ }
  if (!sideEffects && isFile(spool) && !candidates.includes(spool)) { candidates.push(spool); }
  candidates = [...new Set(candidates)].filter((file) => isFile(file)).sort();

  let token = envOr("motherduck_token", "", process.env);
  if (token === "") { token = envOr("MOTHERDUCK_TOKEN", "", process.env); }
  const tools = makeDbTools(token, warehouse);

  const tmp = mkdtempSync(join(tmpdir(), "managed-fold-"));
  const piS = join(tmp, "pi_session.ndjson");
  const piE = join(tmp, "pi_entry.ndjson");
  const hS = join(tmp, "harness_session.ndjson");
  const hE = join(tmp, "harness_entry.ndjson");
  const atuinS = join(tmp, "atuin_history.ndjson");
  for (const file of [piS, piE, hS, hE, atuinS]) { writeFileSync(file, ""); }

  const schemaSql = `INSTALL motherduck; LOAD motherduck;
ATTACH 'md:${warehouse}' AS mdw;
CREATE SCHEMA IF NOT EXISTS mdw.pi;
CREATE TABLE IF NOT EXISTS mdw.pi.session(
  session_id VARCHAR PRIMARY KEY, session_file VARCHAR, cwd VARCHAR,
  version INTEGER, parent_session VARCHAR, started_at TIMESTAMP, store VARCHAR);
CREATE TABLE IF NOT EXISTS mdw.pi.entry(
  session_id VARCHAR, session_file VARCHAR, id VARCHAR, parent_id VARCHAR,
  type VARCHAR, ts TIMESTAMP, line_no BIGINT, store VARCHAR, payload JSON,
  PRIMARY KEY (session_id, id));
CREATE SCHEMA IF NOT EXISTS mdw.harness;
CREATE TABLE IF NOT EXISTS mdw.harness.session(
  source VARCHAR, session_id VARCHAR, parent_session VARCHAR, cwd VARCHAR,
  started_at TIMESTAMP, payload JSON, PRIMARY KEY (source, session_id));
CREATE TABLE IF NOT EXISTS mdw.harness.entry(
  source VARCHAR, session_id VARCHAR, id VARCHAR, parent_id VARCHAR, seq BIGINT,
  type VARCHAR, ts TIMESTAMP, store VARCHAR, payload JSON,
  PRIMARY KEY (source, session_id, id));
CREATE SCHEMA IF NOT EXISTS mdw.atuin;
CREATE TABLE IF NOT EXISTS mdw.atuin.history(
  id VARCHAR PRIMARY KEY, timestamp TIMESTAMP, duration DOUBLE, exit BIGINT,
  command VARCHAR, cwd VARCHAR, session VARCHAR, hostname VARCHAR,
  deleted_at TIMESTAMP, author VARCHAR, intent VARCHAR, shell VARCHAR,
  author_kind BIGINT, payload JSON, row_hash VARCHAR);
-- Columns a later sender adds.
ALTER TABLE mdw.pi.session ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.pi.entry ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.harness.session ADD COLUMN IF NOT EXISTS rev VARCHAR;
ALTER TABLE mdw.harness.session ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.harness.entry ADD COLUMN IF NOT EXISTS rev VARCHAR;
ALTER TABLE mdw.harness.entry ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.atuin.history ADD COLUMN IF NOT EXISTS payload JSON;
ALTER TABLE mdw.atuin.history ADD COLUMN IF NOT EXISTS row_hash VARCHAR;`;

  let ensureDone = false;
  const prepareWarehouse = () => {
    if (token === "") {
      process.stderr.write("managed-warehouse-fold: set motherduck_token (MotherDuck access token; see README)\n");
      process.exit(1);
    }
    if (!tools.ensureDb()) {
      process.stderr.write("managed-warehouse-fold: cannot reach the warehouse\n");
      process.exit(1);
    }
    ensureDone = true;
  };

  if (options.backfillHash) {
    prepareWarehouse();
    let sql = `${schemaSql}
CREATE TEMP TABLE nulls_before AS SELECT
  (SELECT count(*) FROM mdw.pi.session WHERE row_hash IS NULL) AS pi_session,
  (SELECT count(*) FROM mdw.pi.entry WHERE row_hash IS NULL) AS pi_entry,
  (SELECT count(*) FROM mdw.harness.session WHERE row_hash IS NULL) AS harness_session,
  (SELECT count(*) FROM mdw.harness.entry WHERE row_hash IS NULL) AS harness_entry;
`;
    if (!options.dry) {
      sql += `
UPDATE mdw.pi.session SET row_hash = md5(CAST(to_json({session_id: session_id, cwd: cwd, version: version, parent_session: parent_session, started_at: started_at}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.pi.entry SET row_hash = md5(CAST(to_json({session_id: session_id, id: id, parent_id: parent_id, type: type, ts: ts, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.harness.session SET row_hash = md5(CAST(to_json({source: source, session_id: session_id, parent_session: parent_session, cwd: cwd, started_at: started_at, rev: rev, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.harness.entry SET row_hash = md5(CAST(to_json({source: source, session_id: session_id, id: id, parent_id: parent_id, type: type, ts: ts, rev: rev, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
`;
    }
    sql += `
SELECT
       (SELECT pi_session FROM nulls_before) AS pi_session_before,
       (SELECT pi_entry FROM nulls_before) AS pi_entry_before,
       (SELECT harness_session FROM nulls_before) AS harness_session_before,
       (SELECT harness_entry FROM nulls_before) AS harness_entry_before,
       (SELECT count(*) FROM mdw.pi.session WHERE row_hash IS NULL) AS pi_session_left,
       (SELECT count(*) FROM mdw.pi.entry WHERE row_hash IS NULL) AS pi_entry_left,
       (SELECT count(*) FROM mdw.harness.session WHERE row_hash IS NULL) AS harness_session_left,
       (SELECT count(*) FROM mdw.harness.entry WHERE row_hash IS NULL) AS harness_entry_left;`;
    const result = tools.query(sql);
    if (result.status !== 0) { process.exit(result.status ?? 1); }
    const parsed = JSON.parse(result.stdout || "[]");
    const row = parsed[0] || {};
    for (const name of ["pi_session", "pi_entry", "harness_session", "harness_entry"]) {
      process.stderr.write(`managed-warehouse-fold: backfill ${name} null=${row[`${name}_before`]} remaining=${row[`${name}_left`]}\n`);
    }
    if (options.dry) { process.stderr.write("managed-warehouse-fold: dry run, nothing written\n"); }
    rmSync(tmp, { recursive: true, force: true });
    if (lock) { lock.release(); }
    return;
  }

  let batched = 0;
  let batchBytes = 0;
  let skipped = 0;
  let quarantined = 0;
  let failed = 0;
  let files = 0;
  let lines = 0;
  /** @type {string} */
  let currentFile = "";
  let currentSessionLine = "";
  /** @type {Array<{line: string, n: number}>} */
  let prevLines = [];
  /** @type {Array<{line: string, n: number}>} */
  let pending = [];
  let fileSkipped = 0;
  let fileQuarantined = 0;
  let quarantineFailed = false;

  /** @param {string} sql @param {boolean} inherit */
  /** @param {string} sql */
  const querySql = (sql) => tools.query(sql);

  /** @param {any[]} summary */
  const quarantineChanged = (summary) => {
    const at = isoSeconds();
    mkdirSync(dirname(changedlog), { recursive: true });
    /** @type {Set<string>} */
    const known = new Set();
    let changedSize = 0;
    try { changedSize = statSync(changedlog).size; } catch { /* absent */ }
    if (changedSize > 0) {
      for (const line of readFileSync(changedlog, "utf8").split("\n")) {
        if (line === "") { continue; }
        try {
          const record = JSON.parse(line);
          if (record && typeof record.target === "string" && typeof record.id === "string") {
            known.add(`${record.target}|${record.id}`);
          }
        } catch { /* tolerant read */ }
      }
    }
    /** @type {Map<string, any>} */
    const records = new Map();
    for (const item of summary) {
      if (!Array.isArray(item.changed_rows) || item.changed_rows.length === 0) { continue; }
      for (const row of item.changed_rows) {
        const key = `${item.target}|${row.row_hash}`;
        if (known.has(key)) { continue; }
        records.set(`${item.target}|${row.row_hash}`, {
          id: row.row_hash,
          quarantined_at: at,
          reason: "changed-row-declined",
          target: item.target,
          row,
        });
      }
    }
    for (const record of records.values()) {
      appendFileSync(changedlog, `${JSON.stringify(record)}\n`);
    }
    try { chmodSync(changedlog, 0o600); } catch { /* best effort */ }
    process.stderr.write(`managed-warehouse-fold: a declined-but-changed row is kept in ${changedlog}\n`);
    return true;
  };

  /** @param {any} parsed */
  const accountGain = (parsed) => {
    // Fail closed: the per-target summary is the only accounting for the
    // staged rows, so a zero exit with empty or malformed output must not
    // clear the spool — the rows were never confirmed inserted.
    /** @param {string} why */
    const malformed = (why) => {
      process.stderr.write(`managed-warehouse-fold: batch output ${why}; keeping the spool\n`);
      return false;
    };
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return malformed("was not a non-empty summary array");
    }
    for (const row of parsed) {
      if (row === null || typeof row !== "object" || typeof row.target !== "string" || row.target === "") {
        return malformed("carried a row without a target");
      }
      for (const field of ["staged", "before", "after", "same", "changed", "keys"]) {
        if (typeof row[field] !== "number" || !Number.isFinite(row[field])) {
          return malformed(`carried a non-numeric ${field} for ${row.target}`);
        }
      }
    }
    let unexplained = 0;
    for (const row of parsed) {
      const target = row.target;
      const staged = Number(row.staged);
      const before = Number(row.before);
      const after = Number(row.after);
      const same = Number(row.same);
      const changed = Number(row.changed);
      const keys = Number(row.keys);
      const added = after - before;
      const dropped = staged - added;
      const intra = staged - keys;
      const accounted = same + intra;
      process.stderr.write(
        `managed-warehouse-fold: ${target} staged=${staged} added=${added} same=${same} changed=${changed} dropped=${dropped}\n`,
      );
      if (dropped > accounted) { unexplained += dropped - accounted; }
    }
    if (unexplained > 0) {
      process.stderr.write(`managed-warehouse-fold: ${unexplained} row(s) were declined with no key to explain it; keeping the tails\n`);
      return false;
    }
    if (sideEffects && parsed.some((row) => Array.isArray(row.changed_rows) && row.changed_rows.length > 0)) {
      return quarantineChanged(parsed);
    }
    return true;
  };

  const sendBatch = () => {
    const sendPiS = join(tmp, "send_pi_s.ndjson");
    const sendPiE = join(tmp, "send_pi_e.ndjson");
    const sendHS = join(tmp, "send_h_s.ndjson");
    const sendHE = join(tmp, "send_h_e.ndjson");
    const sendAtuin = join(tmp, "send_atuin.ndjson");
    copyFileSync(piS, sendPiS);
    copyFileSync(piE, sendPiE);
    copyFileSync(hS, sendHS);
    copyFileSync(hE, sendHE);
    copyFileSync(atuinS, sendAtuin);
    let sql = schemaSql;
    let stage = "";
    let insert = "";
    let counts = "";
    let chg = "";
    let summary = "";
    let sep = "";
    /** @param {string} file */
    const has = (file) => {
      try { return statSync(file).size > 0; } catch { return false; }
    };

    if (has(sendPiS)) {
      stage += `
CREATE TEMP TABLE st_pi_s AS SELECT *, md5(CAST(to_json({session_id: session_id, cwd: cwd, version: try_cast(version AS INTEGER), parent_session: parent_session, started_at: try_cast(started_at AS TIMESTAMP)}) AS VARCHAR)) AS row_hash FROM read_json('${sendPiS}', format='newline_delimited', columns={session_file:'VARCHAR', store:'VARCHAR', session_id:'VARCHAR', cwd:'VARCHAR', version:'BIGINT', parent_session:'VARCHAR', started_at:'VARCHAR'}) AS src;`;
      insert += `
-- First-write-wins (docs/d203): re-writing an unchanged session is a new
-- MotherDuck version in failsafe, and the path is a location attribute, so a
-- row that is already there is never rewritten. Within one batch the row that
-- lands is chosen by keep_pi_s rather than by arrival order, because this
-- insert's scan order is not a promise: identical content is one row, and two
-- different contents under one key are reported instead of silently raced.
INSERT INTO mdw.pi.session (session_id, session_file, cwd, version, parent_session, started_at, store, row_hash)
  SELECT session_id, session_file, cwd, try_cast(version AS INTEGER), parent_session, try_cast(started_at AS TIMESTAMP), store, row_hash FROM keep_pi_s
  ON CONFLICT (session_id) DO NOTHING;`;
      counts += `${sep}
  SELECT 'pi.session' AS target, (SELECT count(*) FROM st_pi_s) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT session_id FROM st_pi_s)) AS keys,
    (SELECT count(*) FROM mdw.pi.session) AS before,
    (SELECT count(*) FROM st_pi_s k WHERE EXISTS (SELECT 1 FROM mdw.pi.session t WHERE t.session_id = k.session_id)) AS same`;
      chg += `
CREATE TEMP TABLE keep_pi_s AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY row_hash) AS rn FROM st_pi_s) WHERE rn = 1;
CREATE TEMP TABLE chg_pi_s AS SELECT s AS row FROM st_pi_s s LEFT JOIN keep_pi_s w ON w.session_id = s.session_id LEFT JOIN mdw.pi.session t ON t.session_id = s.session_id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.session_id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.session_id IS NULL AND w.row_hash = s.row_hash);`;
      summary += `${sep}
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_pi_s) AS changed, keys,
    (SELECT count(*) FROM mdw.pi.session) AS after,
    (SELECT to_json(list(row)) FROM chg_pi_s) AS changed_rows
  FROM counts WHERE target = 'pi.session'`;
      sep = " UNION ALL";
    }
    if (has(sendPiE)) {
      stage += `
CREATE TEMP TABLE st_pi_e AS SELECT *, md5(CAST(to_json({session_id: session_id, id: id, parent_id: parent_id, type: type, ts: try_cast(ts AS TIMESTAMP), payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('${sendPiE}', format='newline_delimited', columns={session_id:'VARCHAR', session_file:'VARCHAR', store:'VARCHAR', line_no:'BIGINT', id:'VARCHAR', parent_id:'VARCHAR', type:'VARCHAR', ts:'VARCHAR', payload:'JSON'}) AS src;`;
      insert += `
-- First-write-wins (docs/d203): an entry is immutable by (session_id, id) and
-- the spool is re-read after an interruption. An update leaves a copy in
-- failsafe; DO NOTHING keeps the archive and the bill flat.
INSERT INTO mdw.pi.entry (session_id, session_file, id, parent_id, type, ts, line_no, store, payload, row_hash)
  SELECT session_id, session_file, id, parent_id, type, try_cast(ts AS TIMESTAMP), line_no, store, payload, row_hash FROM keep_pi_e
  ON CONFLICT (session_id, id) DO NOTHING;`;
      counts += `${sep}
  SELECT 'pi.entry' AS target, (SELECT count(*) FROM st_pi_e) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT session_id, id FROM st_pi_e)) AS keys,
    (SELECT count(*) FROM mdw.pi.entry) AS before,
    (SELECT count(*) FROM st_pi_e k WHERE EXISTS (SELECT 1 FROM mdw.pi.entry t WHERE t.session_id = k.session_id AND t.id = k.id)) AS same`;
      chg += `
CREATE TEMP TABLE keep_pi_e AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY session_id, id ORDER BY row_hash) AS rn FROM st_pi_e) WHERE rn = 1;
CREATE TEMP TABLE chg_pi_e AS SELECT s AS row FROM st_pi_e s LEFT JOIN keep_pi_e w ON w.session_id = s.session_id AND w.id = s.id LEFT JOIN mdw.pi.entry t ON t.session_id = s.session_id AND t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.session_id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.session_id IS NULL AND w.row_hash = s.row_hash);`;
      summary += `${sep}
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_pi_e) AS changed, keys,
    (SELECT count(*) FROM mdw.pi.entry) AS after,
    (SELECT to_json(list(row)) FROM chg_pi_e) AS changed_rows
  FROM counts WHERE target = 'pi.entry'`;
      sep = " UNION ALL";
    }
    if (has(sendHS)) {
      stage += `
CREATE TEMP TABLE st_h_s AS SELECT *, md5(CAST(to_json({source: source, session_id: session_id, parent_session: parent_session, cwd: cwd, started_at: try_cast(started_at AS TIMESTAMP), rev: rev, payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('${sendHS}', format='newline_delimited', columns={source:'VARCHAR', session_id:'VARCHAR', parent_session:'VARCHAR', cwd:'VARCHAR', started_at:'VARCHAR', rev:'VARCHAR', payload:'JSON'}) AS src;`;
      insert += `
-- The envelope (docs/d221): a source whose promoted shape has no reader yet still
-- lands loss-free, keyed on its own identity, with the row verbatim in payload.
INSERT INTO mdw.harness.session (source, session_id, parent_session, cwd, started_at, payload, rev, row_hash)
  SELECT source, session_id, parent_session, cwd, try_cast(started_at AS TIMESTAMP), payload, rev, row_hash FROM keep_h_s
  ON CONFLICT (source, session_id) DO NOTHING;`;
      counts += `${sep}
  SELECT 'harness.session' AS target, (SELECT count(*) FROM st_h_s) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT source, session_id FROM st_h_s)) AS keys,
    (SELECT count(*) FROM mdw.harness.session) AS before,
    (SELECT count(*) FROM st_h_s k WHERE EXISTS (SELECT 1 FROM mdw.harness.session t WHERE t.source = k.source AND t.session_id = k.session_id)) AS same`;
      chg += `
CREATE TEMP TABLE keep_h_s AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY source, session_id ORDER BY try_cast(rev AS BIGINT) DESC NULLS LAST, length(rev) DESC, rev DESC NULLS LAST, row_hash) AS rn FROM st_h_s) WHERE rn = 1;
CREATE TEMP TABLE chg_h_s AS SELECT s AS row FROM st_h_s s LEFT JOIN keep_h_s w ON w.source = s.source AND w.session_id = s.session_id LEFT JOIN mdw.harness.session t ON t.source = s.source AND t.session_id = s.session_id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.source IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.source IS NULL AND w.row_hash = s.row_hash);`;
      summary += `${sep}
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_h_s) AS changed, keys,
    (SELECT count(*) FROM mdw.harness.session) AS after,
    (SELECT to_json(list(row)) FROM chg_h_s) AS changed_rows
  FROM counts WHERE target = 'harness.session'`;
      sep = " UNION ALL";
    }
    if (has(sendHE)) {
      stage += `
CREATE TEMP TABLE st_h_e AS SELECT *, md5(CAST(to_json({source: source, session_id: session_id, id: id, parent_id: parent_id, type: type, ts: try_cast(ts AS TIMESTAMP), rev: rev, payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('${sendHE}', format='newline_delimited', columns={source:'VARCHAR', session_id:'VARCHAR', id:'VARCHAR', parent_id:'VARCHAR', seq:'BIGINT', type:'VARCHAR', ts:'VARCHAR', store:'VARCHAR', rev:'VARCHAR', payload:'JSON'}) AS src;`;
      insert += `
INSERT INTO mdw.harness.entry (source, session_id, id, parent_id, seq, type, ts, store, payload, rev, row_hash)
  SELECT source, session_id, id, parent_id, seq, type, try_cast(ts AS TIMESTAMP), store, payload, rev, row_hash FROM keep_h_e
  ON CONFLICT (source, session_id, id) DO NOTHING;`;
      counts += `${sep}
  SELECT 'harness.entry' AS target, (SELECT count(*) FROM st_h_e) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT source, session_id, id FROM st_h_e)) AS keys,
    (SELECT count(*) FROM mdw.harness.entry) AS before,
    (SELECT count(*) FROM st_h_e k WHERE EXISTS (SELECT 1 FROM mdw.harness.entry t WHERE t.source = k.source AND t.session_id = k.session_id AND t.id = k.id)) AS same`;
      chg += `
CREATE TEMP TABLE keep_h_e AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY source, session_id, id ORDER BY try_cast(rev AS BIGINT) DESC NULLS LAST, length(rev) DESC, rev DESC NULLS LAST, row_hash) AS rn FROM st_h_e) WHERE rn = 1;
CREATE TEMP TABLE chg_h_e AS SELECT s AS row FROM st_h_e s LEFT JOIN keep_h_e w ON w.source = s.source AND w.session_id = s.session_id AND w.id = s.id LEFT JOIN mdw.harness.entry t ON t.source = s.source AND t.session_id = s.session_id AND t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.source IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.source IS NULL AND w.row_hash = s.row_hash);`;
      summary += `${sep}
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_h_e) AS changed, keys,
    (SELECT count(*) FROM mdw.harness.entry) AS after,
    (SELECT to_json(list(row)) FROM chg_h_e) AS changed_rows
  FROM counts WHERE target = 'harness.entry'`;
      sep = " UNION ALL";
    }
    if (has(sendAtuin)) {
      stage += `
CREATE TEMP TABLE st_atuin AS SELECT *, md5(CAST(to_json({id: id, timestamp: CAST(to_timestamp(try_cast(timestamp AS DOUBLE)/1e9) AS TIMESTAMP), duration: try_cast(duration AS DOUBLE)/1e9, exit: try_cast(exit AS BIGINT), command: command, cwd: cwd, session: session, hostname: hostname, deleted_at: CAST(to_timestamp(try_cast(deleted_at AS DOUBLE)/1e9) AS TIMESTAMP), author: author, intent: intent, shell: shell, author_kind: try_cast(author_kind AS BIGINT)}) AS VARCHAR)) AS row_hash FROM read_json('${sendAtuin}', format='newline_delimited', columns={id:'VARCHAR', timestamp:'VARCHAR', duration:'VARCHAR', exit:'VARCHAR', command:'VARCHAR', cwd:'VARCHAR', session:'VARCHAR', hostname:'VARCHAR', deleted_at:'VARCHAR', author:'VARCHAR', intent:'VARCHAR', shell:'VARCHAR', author_kind:'VARCHAR', payload:'JSON'}) AS src;`;
      insert += `
-- Atuin history is the same first-write-wins shape as the other managed
-- sources: a repeated id is the same fact, and a different content under an
-- existing id is quarantined below rather than silently racing it.
INSERT INTO mdw.atuin.history (id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at, author, intent, shell, author_kind, payload, row_hash)
  SELECT id, to_timestamp(try_cast(timestamp AS DOUBLE)/1e9), try_cast(duration AS DOUBLE)/1e9, try_cast(exit AS BIGINT), command, cwd, session, hostname, to_timestamp(try_cast(deleted_at AS DOUBLE)/1e9), author, intent, shell, try_cast(author_kind AS BIGINT), payload, row_hash FROM keep_atuin
  ON CONFLICT (id) DO NOTHING;`;
      counts += `${sep}
  SELECT 'atuin.history' AS target, (SELECT count(*) FROM st_atuin) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT id FROM st_atuin)) AS keys,
    (SELECT count(*) FROM mdw.atuin.history) AS before,
    (SELECT count(*) FROM st_atuin k WHERE EXISTS (SELECT 1 FROM mdw.atuin.history t WHERE t.id = k.id)) AS same`;
      chg += `
CREATE TEMP TABLE keep_atuin AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY id ORDER BY row_hash) AS rn FROM st_atuin) WHERE rn = 1;
CREATE TEMP TABLE chg_atuin AS SELECT s AS row FROM st_atuin s LEFT JOIN keep_atuin w ON w.id = s.id LEFT JOIN mdw.atuin.history t ON t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.id IS NULL AND w.row_hash = s.row_hash);`;
      summary += `${sep}
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_atuin) AS changed, keys,
    (SELECT count(*) FROM mdw.atuin.history) AS after,
    (SELECT to_json(list(row)) FROM chg_atuin) AS changed_rows
  FROM counts WHERE target = 'atuin.history'`;
      sep = " UNION ALL";
    }
    if (counts !== "") {
      sql += `${stage}
CREATE TEMP TABLE counts AS${counts};${chg}${insert}
${summary};`;
    }
    const result = querySql(sql);
    if (result.status !== 0) { return false; }
    const raw = result.stdout || "";
    /** @type {any} */
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    let compact = raw.trim();
    if (parsed !== null) {
      if (Array.isArray(parsed)) {
        compact = JSON.stringify(parsed.map((item) => {
          const copy = { ...item };
          delete copy.changed_rows;
          return copy;
        }));
      } else {
        compact = JSON.stringify(parsed);
      }
    }
    process.stderr.write(`managed-warehouse-fold: batch ok ${compact}\n`);
    if (!accountGain(parsed)) { return false; }
    for (const file of [piS, piE, hS, hE, atuinS]) { writeFileSync(file, ""); }
    return true;
  };

  const flushBatch = () => {
    if (batched <= 0) { return; }
    if (!ensureDone) { prepareWarehouse(); }
    if (!sendBatch()) {
      process.stderr.write("managed-warehouse-fold: batch failed; spool kept\n");
      process.exit(1);
    }
    batched = 0;
    batchBytes = 0;
  };

  /** @param {string} raw @param {number} n @param {string} reason */
  const deadLetter = (raw, n, reason) => {
    if (sideEffects) {
      if (quarantine(raw, n, reason)) {
        fileQuarantined += 1;
        quarantined += 1;
      } else {
        process.stderr.write(`managed-warehouse-fold: cannot quarantine ${currentFile}:${n}; keeping the tail\n`);
        quarantineFailed = true;
        failed = 1;
      }
    } else {
      process.stderr.write(`managed-warehouse-fold: ${currentFile}:${n} ${reason}\n`);
      fileSkipped += 1;
      skipped += 1;
      failed = 1;
    }
  };

  /** @param {string} line @param {number} n @param {string} reason */
  const quarantine = (line, n, reason) => {
    const qid = lineHash(line);
    try {
      if (readFileSync(deadlog, "utf8").includes(`"id":"${qid}"`)) {
        process.stderr.write(`managed-warehouse-fold: ${currentFile}:${n} already quarantined\n`);
        return true;
      }
    } catch { /* proceed */ }
    try {
      mkdirSync(dirname(deadlog), { recursive: true });
      const record = {
        id: qid,
        quarantined_at: isoSeconds(),
        source_file: basename(currentFile),
        file: currentFile,
        line_no: n,
        reason,
        session_line_raw: currentSessionLine === "" ? null : currentSessionLine,
        line_raw: line,
        context_before: prevLines.map((item) => item.line),
        context_after: pending.slice(1).map((item) => item.line),
      };
      appendFileSync(deadlog, `${JSON.stringify(record)}\n`);
      try { chmodSync(deadlog, 0o600); } catch { /* best effort */ }
      process.stderr.write(`managed-warehouse-fold: quarantined ${currentFile}:${n} -> ${deadlog} (${reason})\n`);
      return true;
    } catch {
      return false;
    }
  };

  /** @param {string} raw @param {number} n */
  const processLine = (raw, n) => {
    let line = raw;
    if (options.managed) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.source === "atuin") {
          line = JSON.stringify({
            source: "atuin",
            kind: coalesce(parsed.kind, "history"),
            payload: parsed.payload,
          });
        } else {
          const body = parsed.payload ?? parsed;
          line = JSON.stringify({
            ...body,
            source: coalesce(parsed.source, "pi"),
            kind: coalesce(parsed.kind, "entry"),
          });
        }
      } catch (error) {
        deadLetter(raw, n, `malformed managed record: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    const hash = lineHash(line);
    let result;
    try {
      result = normalise(line, n, hash);
    } catch (error) {
      deadLetter(raw, n, `malformed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!Array.isArray(result) || result.length < 3) {
      deadLetter(raw, n, "unreadable normalised output");
      return;
    }
    const [schema, kind, row] = result;
    if (row === "") {
      deadLetter(raw, n, "empty normalised row");
      return;
    }
    /** @type {string} */
    let target;
    if (`${schema}/${kind}` === "pi/session") { target = piS; }
    else if (`${schema}/${kind}` === "pi/entry") { target = piE; }
    else if (`${schema}/${kind}` === "harness/session") { target = hS; }
    else if (`${schema}/${kind}` === "harness/entry") { target = hE; }
    else if (`${schema}/${kind}` === "atuin/history") { target = atuinS; }
    else {
      deadLetter(raw, n, `unknown target ${schema}/${kind}`);
      return;
    }
    if (`${schema}/${kind}` === "pi/session" || `${schema}/${kind}` === "harness/session") {
      currentSessionLine = line;
    }
    if (options.printRows) {
      process.stdout.write(`${row}\n`);
      return;
    }
    if (options.dry) { return; }
    const rowBytes = Buffer.byteLength(row);
    if (batched > 0 && (batched >= batchRows || batchBytes + rowBytes > batchBytesMax)) {
      flushBatch();
    }
    appendFileSync(target, `${row}\n`);
    batched += 1;
    batchBytes += rowBytes;
  };

  try {
    for (const file of candidates) {
      if (!isFile(file)) { continue; }
      files += 1;
      fileSkipped = 0;
      fileQuarantined = 0;
      quarantineFailed = false;
      currentSessionLine = "";
      prevLines = [];
      pending = [];
      let n = 0;
      currentFile = file;
      let content = "";
      let readFailed = false;
      try { content = readFileSync(file, "utf8"); } catch (error) {
        readFailed = true;
        process.stderr.write(`managed-warehouse-fold: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}; keeping the tail\n`);
      }
      if (readFailed) {
        // A file that could not be read was never processed; deleting it
        // would destroy the only copy of its rows on a transient error.
        failed = 1;
        continue;
      }
      for (const line of content.split("\n")) {
        if (line === "") { continue; }
        n += 1;
        lines += 1;
        pending.push({ line, n });
        if (pending.length > dlqContext) {
          const first = pending[0];
          if (first) {
            processLine(first.line, first.n);
            prevLines.push(first);
            while (prevLines.length > dlqContext) { prevLines.shift(); }
            pending.shift();
          }
        }
      }
      while (pending.length > 0) {
        const first = pending[0];
        if (!first) { break; }
        processLine(first.line, first.n);
        prevLines.push(first);
        while (prevLines.length > dlqContext) { prevLines.shift(); }
        pending.shift();
      }
      if (!options.dry && !options.printRows && sideEffects) {
        flushBatch();
        if (quarantineFailed) {
          process.stderr.write(`managed-warehouse-fold: kept ${file} (quarantine failed)\n`);
          continue;
        }
        if (fileQuarantined > 0) {
          process.stderr.write(`managed-warehouse-fold: ${fileQuarantined} quarantined line(s) from ${file}\n`);
        }
        if (!options.keep) { rmSync(file, { force: true }); }
      } else if (fileSkipped > 0) {
        process.stderr.write(`managed-warehouse-fold: ${file}:${fileSkipped} malformed line(s) in report mode\n`);
        failed = 1;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (lock) { lock.release(); }
  }

  if (failed !== 0) {
    if (skipped > 0) {
      process.stderr.write(`managed-warehouse-fold: ${skipped} malformed line(s) left unread\n`);
    }
    process.exit(1);
  }
  if (quarantined > 0) {
    process.stderr.write(`managed-warehouse-fold: ${quarantined} line(s) quarantined to ${deadlog}\n`);
  }
  process.stderr.write(`managed-warehouse-fold: ${files} file(s), ${lines} line(s)\n`);
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
