#!/usr/bin/env node
/**
 * @fileoverview atuin-warehouse-sync — atuin's history.db to the managed
 * ingress (default) or MotherDuck's Postgres endpoint (`--pg`), with source
 * resolution mirroring atuin's own precedence (docs/d203/d290/d291).
 *
 * Usage: ./node-run.sh datalakehouse/atuin-warehouse-sync.mjs [--pg] [--prune] [--print-source] [history.db | directory]...
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { envOr, isDir, isFile } from "./warehouse-support.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const USAGE = `usage: atuin-warehouse-sync.mjs [--pg] [--prune] [--print-source] [history.db | directory]...
  sources  every existing candidate, in atuin's precedence order: argv,
           $PWD/history.db, config.toml db_path/data_dir, ATUIN_HOME/data,
           ~/.atuin/data, XDG_DATA_HOME/atuin, ~/.local/share/atuin
  --print-source  resolve and print one source path per line, then exit
           (no token needed)
  --pg     land through MotherDuck's Postgres endpoint instead of the md:
           catalog — the only transport for a host whose duckdb cannot load the
           MotherDuck extension (docs/d290); it reads history.db with sqlite3,
           not with a DuckDB sqlite attachment
  --prune  with --pg, mirror deletions from the union of the synced sources
           into the warehouse (default: append only)
env:      motherduck_token · ATUIN_WAREHOUSE_DB (default: atuin)`;

/**
 * @param {string} value
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function expandHome(value, env = process.env) {
  const home = env.HOME || "";
  if (value === "~") { return home; }
  if (value.startsWith("~/")) { return `${home}/${value.slice(2)}`; }
  return value;
}

/**
 * Read one `key = value` from a config file, mirroring the shell's line scan:
 * first matching line, surrounding whitespace trimmed, one outer quote pair
 * stripped. This is a precedence read, not a TOML parser (README deviation).
 * @param {string} key
 * @param {string} file
 * @returns {string}
 */
export function configValue(key, file) {
  let line = "";
  try {
    for (const candidate of readFileSync(file, "utf8").split("\n")) {
      if (new RegExp(`^\\s*${key}\\s*=`).test(candidate)) {
        line = candidate;
        break;
      }
    }
  } catch {
    return "";
  }
  if (!line) { return ""; }
  line = line.slice(line.indexOf("=") + 1).trim();
  if (line.startsWith('"')) { line = line.slice(1); }
  if (line.endsWith('"')) { line = line.slice(0, -1); }
  if (line.startsWith("'")) { line = line.slice(1); }
  if (line.endsWith("'")) { line = line.slice(0, -1); }
  return line;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function atuinConfigFile(env = process.env) {
  const home = env.HOME || "";
  /** @type {string[]} */
  const candidates = [];
  if (env.ATUIN_CONFIG_DIR) { candidates.push(`${env.ATUIN_CONFIG_DIR}/config.toml`); }
  if (env.ATUIN_HOME) { candidates.push(`${env.ATUIN_HOME}/config.toml`); }
  candidates.push(`${home}/.atuin/config.toml`);
  if (env.XDG_CONFIG_HOME) { candidates.push(`${env.XDG_CONFIG_HOME}/atuin/config.toml`); }
  candidates.push(`${home}/.config/atuin/config.toml`);
  for (const candidate of candidates) {
    if (isFile(candidate)) { return candidate; }
  }
  return "";
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function atuinHistoryFiles(env = process.env) {
  const home = env.HOME || "";
  /** @type {string[]} */
  const candidates = [];
  if (env.ATUIN_HOME) { candidates.push(`${env.ATUIN_HOME}/data`); }
  candidates.push(`${home}/.atuin/data`);
  if (env.XDG_DATA_HOME) { candidates.push(`${env.XDG_DATA_HOME}/atuin`); }
  candidates.push(`${home}/.local/share/atuin`);
  return candidates.map((dir) => `${dir}/history.db`);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function sourceCandidates(env = process.env, cwd = process.cwd()) {
  /** @type {string[]} */
  const candidates = [`${cwd}/history.db`];
  const cfg = atuinConfigFile(env);
  if (cfg !== "") {
    const dbPath = configValue("db_path", cfg);
    if (dbPath === "") {
      const dataDir = configValue("data_dir", cfg);
      if (dataDir !== "") { candidates.push(`${expandHome(dataDir, env)}/history.db`); }
    } else {
      candidates.push(expandHome(dbPath, env));
    }
  }
  candidates.push(...atuinHistoryFiles(env));
  return candidates;
}

/**
 * @param {string} path
 * @returns {string}
 */
function physicalPath(path) {
  let dir;
  try {
    dir = realpathSync(resolve(dirname(path)));
  } catch {
    dir = dirname(path);
  }
  return `${dir}/${basename(path)}`;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 * @returns {{ sources: string[], tried: string[] }}
 */
export function resolveSources(env = process.env, cwd = process.cwd()) {
  /** @type {string[]} */
  const sources = [];
  /** @type {string[]} */
  const tried = [];
  const seen = new Set();
  for (const path of sourceCandidates(env, cwd)) {
    tried.push(path);
    if (!isFile(path)) { continue; }
    const key = physicalPath(path);
    if (seen.has(key)) { continue; }
    seen.add(key);
    sources.push(path);
  }
  return { sources, tried };
}

/**
 * @param {string} name
 * @returns {string}
 */
function knownType(name) {
  if (name === "timestamp" || name === "deleted_at") { return "TIMESTAMP"; }
  if (name === "duration") { return "DOUBLE"; }
  if (name === "exit" || name === "author_kind") { return "BIGINT"; }
  return "VARCHAR";
}

const KNOWN_NAMES = new Set([
  "id", "timestamp", "duration", "exit", "command", "cwd", "session", "hostname",
  "deleted_at", "author", "intent", "shell", "author_kind",
]);

/** @param {any} column */
function colType(column) {
  return KNOWN_NAMES.has(column.name) ? knownType(column.name) : column.type;
}

/** @param {string} name */
function quoteIdent(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * @param {string} prefix
 * @param {any} column
 */
function columnExpr(prefix, column) {
  const c = `${prefix}${quoteIdent(column.name)}`;
  if (column.name === "timestamp" || column.name === "deleted_at") {
    return `to_timestamp(CAST(${c} AS DOUBLE)/1e9)`;
  }
  if (column.name === "duration") { return `${c}/1e9`; }
  if (column.name === "exit" || column.name === "author_kind") {
    return `CAST(${c} AS BIGINT)`;
  }
  return c;
}

/**
 * @param {any[]} columns
 * @param {(column: any) => string} value
 */
function hashSql(columns, value) {
  const fields = columns.map((column) =>
    `${JSON.stringify(column.name)}: CAST(${value(column)} AS ${colType(column)})`
  );
  return `md5(CAST(to_json({${fields.join(", ")}}) AS VARCHAR))`;
}

/**
 * @param {any[]} columns
 * @param {string} db
 * @param {string} schema
 * @param {string} table
 */
export function buildPgPlan(columns, db, schema, table) {
  return {
    db,
    target: `${schema}.${table}`,
    key: "id",
    columns: columns.map((column) => ({
      name: column.name,
      type: colType(column),
      source_type: column.type,
      expr: columnExpr("r.", column),
    })),
    row_hash: {
      column: "row_hash",
      type: "VARCHAR",
      expr: hashSql(columns, (column) => columnExpr("r.", column)),
    },
    backfill: hashSql(columns, (column) => `t.${quoteIdent(column.name)}`),
  };
}

/**
 * @param {string[]} argv
 * @returns {{prune: boolean, printSource: boolean, managed: boolean, sources: string[]}}
 */
function parseArgs(argv) {
  /** @type {{prune: boolean, printSource: boolean, managed: boolean, sources: string[]}} */
  const options = { prune: false, printSource: false, managed: true, sources: [] };
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      process.stderr.write(`${USAGE}\n`);
      process.exit(0);
    }
    switch (arg) {
      case "--prune": options.prune = true; break;
      case "--pg": options.managed = false; break;
      case "--print-source": options.printSource = true; break;
      default:
        if (arg.startsWith("-")) {
          process.stderr.write(`unknown flag: ${arg}\n${USAGE}\n`);
          process.exit(64);
        }
        options.sources.push(arg);
    }
  }
  return options;
}

/** @param {string} bin @param {string[]} args @param {any} [options] */
function run(bin, args, options = {}) {
  return spawnSync(bin, args, {
    encoding: "utf8",
    env: options.env || process.env,
    stdio: [options.input === undefined ? "ignore" : "pipe", options.inherit ? "inherit" : "pipe", options.inheritErr ? "inherit" : "pipe"],
    input: options.input,
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  /** @type {string[]} */
  let sources = [];
  if (options.sources.length > 0) {
    for (const raw of options.sources) {
      let candidate = raw;
      if (isDir(candidate)) {
        candidate = `${candidate}/history.db`;
      }
      if (!isFile(candidate)) {
        process.stderr.write(`atuin-warehouse-sync: not a file: ${candidate}\n`);
        process.exit(66);
      }
      sources.push(candidate);
    }
  } else {
    const resolved = resolveSources();
    if (resolved.sources.length === 0) {
      process.stderr.write(
        `atuin-warehouse-sync: no history.db found\n${resolved.tried.map((p) => `  tried: ${p}`).join("\n")}\n`,
      );
      process.exit(66);
    }
    sources = resolved.sources;
  }

  if (options.printSource) {
    process.stdout.write(`${sources.join("\n")}\n`);
    return;
  }

  if (options.managed) {
    if (options.prune) {
      process.stderr.write("atuin-warehouse-sync: --prune needs --pg\n");
      process.exit(64);
    }
    const route = envOr("MANAGED_INGEST_ROUTE", "http://127.0.0.1:8787");
    const cursorDir = envOr(
      "ATUIN_WAREHOUSE_CURSOR_DIR",
      `${envOr("XDG_STATE_HOME", `${envOr("HOME", "", process.env)}/.local/state`)}/managed-warehouse/atuin`,
    );
    const reader = join(here, "atuin-read.mjs");
    for (const src of sources) {
      // The ingest token travels in the inherited environment — atuin-read.mjs
      // reads MANAGED_INGEST_TOKEN — never in argv, which is visible in
      // /proc to every local user.
      const args = ["--db", src, "--route", route, "--cursor-dir", cursorDir];
      const result = run(process.execPath, [reader, ...args], { inherit: true, inheritErr: true });
      if (result.status !== 0) { process.exit(result.status ?? 1); }
    }
    return;
  }

  let token = envOr("motherduck_token", "");
  if (token === "") { token = envOr("MOTHERDUCK_TOKEN", ""); }
  if (token === "") {
    process.stderr.write("atuin-warehouse-sync: set motherduck_token (MotherDuck access token; see README)\n");
    process.exit(1);
  }
  const env = { ...process.env, motherduck_token: token, MOTHERDUCK_TOKEN: token };
  const db = envOr("ATUIN_WAREHOUSE_DB", "atuin");
  if (!/^[A-Za-z0-9_]+$/.test(db)) {
    process.stderr.write("ATUIN_WAREHOUSE_DB must be a simple database name\n");
    process.exit(64);
  }
  const schema = "main";
  const table = "history";
  const tmp = mkdtempSync(join(tmpdir(), "atuin-pg-"));
  try {
    const planFile = join(tmp, "plan.json");
    const idsFile = join(tmp, "ids.txt");
    let lastPlan = null;
    for (const src of sources) {
      const cols = run("uv", ["run", join(here, "warehouse-pg.py"), "sqlite-columns", src], { env });
      if (cols.status !== 0) {
        if (cols.stderr) { process.stderr.write(cols.stderr); }
        process.exit(cols.status ?? 1);
      }
      const columns = JSON.parse(cols.stdout);
      const plan = buildPgPlan(columns, db, schema, table);
      lastPlan = plan;
      writeFileSync(planFile, JSON.stringify(plan));
      const synced = run("uv", ["run", join(here, "warehouse-pg.py"), "sync", "--plan", planFile, "--source-sqlite", src], { env });
      if (synced.status !== 0) {
        if (synced.stderr) { process.stderr.write(synced.stderr); }
        process.exit(synced.status ?? 1);
      }
      const result = JSON.parse(synced.stdout);
      process.stdout.write(`${JSON.stringify({ ...result, source: src, target: `md:${db}`, prune: options.prune === true })}\n`);
    }
    if (options.prune) {
      /** @type {Set<string>} */
      const ids = new Set();
      for (const src of sources) {
        const result = run("uv", ["run", join(here, "warehouse-pg.py"), "sqlite-ids", src, "id"], { env });
        if (result.status !== 0) {
          if (result.stderr) { process.stderr.write(result.stderr); }
          process.exit(result.status ?? 1);
        }
        for (const line of result.stdout.split("\n")) {
          if (line !== "") { ids.add(line); }
        }
      }
      writeFileSync(idsFile, `${[...ids].sort().join("\n")}\n`);
      if (lastPlan === null) {
        // No sources? resolution guarantees at least one.
        process.exit(1);
      }
      const pruned = run("uv", ["run", join(here, "warehouse-pg.py"), "prune", "--plan", planFile, "--ids", idsFile], { env, inheritErr: true });
      if (pruned.stdout) { process.stderr.write(pruned.stdout); }
      if (pruned.status !== 0) { process.exit(pruned.status ?? 1); }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
