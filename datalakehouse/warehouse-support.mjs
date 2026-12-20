/**
 * @fileoverview warehouse-support — shared helpers for the datalakehouse data
 * plane (docs/d295/d297): environment reads, host `duckdb` invocation, and the
 * hash/time/fs primitives the four shell scripts used to spell with jq and
 * coreutils. HQ: keep one spelling for env defaults and DuckDB CLI calls.
 */
import { createHash } from "node:crypto";
import { readFileSync, lstatSync, readdirSync, mkdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

/**
 * @param {string} name
 * @param {string} fallback
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function envOr(name, fallback, env = process.env) {
  const value = env[name];
  return value !== undefined && value !== "" ? value : fallback;
}

/**
 * @param {string} name
 * @param {number} fallback
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(line: string) => void} [warn]
 * @returns {number}
 */
export function envInt(name, fallback, env = process.env, warn = (line) => process.stderr.write(`${line}\n`)) {
  const value = envOr(name, "", env);
  if (value === "") { return fallback; }
  if (!/^\d+$/.test(value)) {
    warn(`${name}=${value} is not an integer; using ${fallback}`);
    return fallback;
  }
  return Number(value);
}

/** @param {string} path @returns {boolean} */
export function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** @param {string} path @returns {boolean} */
export function isDir(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** @param {string} file
 * @returns {string}
 */
/** @param {string} file
 * @returns {string}
 */
export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * @param {Date} [date]
 * @returns {string}
 */
export function isoSeconds(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * @param {Date} [date]
 * @returns {string}
 */
export function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Apparent-byte total, matching GNU `du -sb` for a small tree: every entry's
 * own st_size (directories included), without following symlinks.
 * @param {string} path
 * @returns {number}
 */
export function apparentBytes(path) {
  /** @type {import("node:fs").Stats} */
  let stat;
  try { stat = lstatSync(path); } catch { return 0; }
  if (stat.isSymbolicLink()) { return stat.size; }
  if (!stat.isDirectory()) { return stat.size; }
  let total = stat.size;
  let entries;
  try { entries = readdirSync(path); } catch { return total; }
  for (const name of entries) { total += apparentBytes(join(path, name)); }
  return total;
}

/**
 * Run the host duckdb CLI with JSON output. stdout is captured; stderr is
 * inherited so the engine's own diagnostics stay visible.
 * @param {string} sql
 * @param {{ bin?: string, env?: NodeJS.ProcessEnv, capture?: boolean, discardStdout?: boolean }} [options]
 * @returns {{ status: number|null, stdout: string, parsed: any }}
 */
export function duckdbJson(sql, options = {}) {
  const bin = options.bin || "duckdb";
  const capture = options.capture !== false;
  const result = spawnSync(bin, ["-json", "-c", sql], {
    env: options.env || process.env,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "ignore", "inherit"],
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  /** @type {any} */
  let parsed = null;
  if (result.status === 0 && stdout.trim() !== "") {
    parsed = JSON.parse(stdout);
  }
  return { status: result.status, stdout, parsed };
}

/**
 * @param {string} sql
 * @param {{ bin?: string, env?: NodeJS.ProcessEnv, discardStdout?: boolean }} [options]
 * @returns {number|null}
 */
export function runDuckdb(sql, options = {}) {
  const bin = options.bin || "duckdb";
  const result = spawnSync(bin, ["-json", "-c", sql], {
    env: options.env || process.env,
    encoding: "utf8",
    stdio: ["ignore", options.discardStdout === false ? "pipe" : "ignore", "inherit"],
  });
  return result.status;
}

/**
 * The spool sender lock (the shell shell's flock / mkdir+pid fallback, docs/d217/d291):
 * create <spool>.lock.d with the pid; a live holder means exit 75. Stale
 * directories whose pid is gone are reclaimed.
 * @param {string} spoolPath
 * @param {string} label
 * @returns {{ release: () => void }}
 */
export function acquireSpoolLock(spoolPath, label) {
  const dir = `${spoolPath}.lock.d`;
  const pidFile = `${dir}/pid`;
  const reclaim = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  try { mkdirSync(dirname(spoolPath), { recursive: true }); } catch { /* ignore */ }
  const tryLock = () => {
    try {
      mkdirSync(dir);
      writeFileSync(pidFile, `${process.pid}\n`);
      return true;
    } catch {
      return false;
    }
  };
  if (!tryLock()) {
    let pid = "";
    try { pid = readFileSync(pidFile, "utf8").trim(); } catch { /* absent */ }
    if (pid !== "" && /^\d+$/.test(pid)) {
      let alive = false;
      try { process.kill(Number(pid), 0); alive = true; } catch { alive = false; }
      if (alive) {
        process.stderr.write(`${label}: another sender (pid ${pid}) holds ${dir}\n`);
        process.exit(75);
      }
    }
    reclaim();
    try {
      mkdirSync(dir);
      writeFileSync(pidFile, `${process.pid}\n`);
    } catch {
      process.stderr.write(`${label}: another sender holds ${dir}\n`);
      process.exit(75);
    }
  }
  let released = false;
  const release = () => {
    if (released) { return; }
    released = true;
    reclaim();
  };
  process.on("exit", release);
  return { release };
}
