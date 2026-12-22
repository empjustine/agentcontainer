#!/usr/bin/env node
/**
 * @fileoverview harness-warehouse-sync — pi session JSONL, mistral-vibe and
 * OpenCode readers into the managed ingress (default) or the direct MotherDuck
 * fold (docs/d184/d221/d291). Node owns the read/parse/transport edge; the
 * host duckdb CLI remains the warehouse client (docs/d287).
 *
 * Usage: ./node-run.sh datalakehouse/harness-warehouse-sync.mjs [--session-dir DIR] [--agent-dir DIR] [--vibe-dir DIR] [--opencode-db FILE] [--spool FILE] [--route URL] [--print-roots] [--dry] [--report-orphans] [--print-rows]
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireSpoolLock, envInt, envOr, isDir, isFile } from "./warehouse-support.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const READER = join(here, "harness-read.mjs");
const SENDER = join(here, "managed-warehouse-fold.mjs");
const USAGE = `usage: harness-warehouse-sync.mjs [--session-dir DIR] [--agent-dir DIR]
          [--vibe-dir DIR] [--opencode-db FILE] [--spool FILE]
          [--print-roots] [--dry] [--report-orphans]
  --session-dir      pi session root (default PI_CODING_AGENT_SESSION_DIR, else ~/.pi/agent/sessions)
  --agent-dir        pi agent dir; its delegation/ subdir is the second root
                     (default PI_CODING_AGENT_DIR, else ~/.pi/agent)
  --vibe-dir         mistral-vibe save directory (default: read by
                     harness-read.mjs from VIBE_HOME and config.toml)
  --opencode-db      OpenCode SQLite database (default: read by
                     harness-read.mjs from OPENCODE_DB, else the data dir)
  --spool            pushed rows from the daemon route (default XDG data dir/managed-warehouse/spool.ndjson)
  --route URL        daemon sink base URL; the default transport, needing no token
                     or duckdb (default env MANAGED_INGEST_ROUTE, else http://127.0.0.1:8787)
  --direct           upload straight to MotherDuck instead of the route, and clear
                     the consumed spool (needs motherduck_token and the host's duckdb)
  --rm               after the transport ack, also remove the processed session files
                     (a route run removes nothing)
                     (postmortem and historical piles only; a file modified within
                     HARNESS_RM_GRACE seconds is kept as possibly live)
  --print-roots      print the resolved roots, then exit (no token needed)
  --dry              parse and count, write nothing (no token needed)
  --report-orphans   print sessions whose cwd is gone (the postmortem view)
  --print-rows       print the parsed NDJSON rows, then exit (no token; for tests)
env: motherduck_token · MANAGED_WAREHOUSE_DB (default: agent)`;

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = {
    sessionDir: "", agentDir: "", vibeDir: "", opencodeDb: "", spool: "", route: "",
    direct: false, rm: false, printRoots: false, dry: false, reportOrphans: false, printRows: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (["--session-dir", "--agent-dir", "--vibe-dir", "--opencode-db", "--spool", "--route"].includes(arg)) {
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
      if (arg === "--session-dir") { options.sessionDir = value; }
      else if (arg === "--agent-dir") { options.agentDir = value; }
      else if (arg === "--vibe-dir") { options.vibeDir = value; }
      else if (arg === "--opencode-db") { options.opencodeDb = value; }
      else if (arg === "--spool") { options.spool = value; }
      else { options.route = value; }
    } else if (arg === "--print-roots") { options.printRoots = true; }
    else if (arg === "--direct") { options.direct = true; }
    else if (arg === "--rm") { options.rm = true; }
    else if (arg === "--dry") { options.dry = true; }
    else if (arg === "--report-orphans") { options.reportOrphans = true; }
    else if (arg === "--print-rows") { options.printRows = true; }
    else if (arg === "-h" || arg === "--help") { process.stderr.write(`${USAGE}\n`); process.exit(0); }
    else if (arg.startsWith("-")) { process.stderr.write(`unknown flag: ${arg}\n${USAGE}\n`); process.exit(64); }
    else { process.stderr.write(`unexpected argument: ${arg}\n${USAGE}\n`); process.exit(64); }
  }
  return options;
}

/** @param {string} root @param {string[]} [out] @returns {string[]} */
function findJsonlFiles(root, out = []) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) { findJsonlFiles(path, out); }
    else if (entry.name.endsWith(".jsonl")) { out.push(path); }
  }
  return out;
}

/** @param {any} header @param {string} file @param {string} store @returns {Record<string, unknown>} */
function sessionRow(header, file, store) {
  return {
    session_file: file,
    store,
    session_id: header.id,
    cwd: header.cwd ?? null,
    version: header.version ?? null,
    parent_session: header.parentSession ?? null,
    started_at: header.timestamp ?? null,
  };
}

/** @param {any} line @param {{sid: string, file: string, store: string, lineNo: number}} context @returns {Record<string, unknown>} */
function entryRow(line, context) {
  return {
    session_id: context.sid,
    session_file: context.file,
    store: context.store,
    line_no: context.lineNo,
    id: line.id,
    parent_id: line.parentId ?? null,
    type: line.type ?? null,
    ts: line.timestamp ?? null,
    payload: line,
  };
}

/**
 * @param {string} file
 * @param {string} base
 * @param {{ sessions: Record<string, unknown>[], entries: Record<string, unknown>[], removable: string[] }} out
 */
function parseFile(file, base, out) {
  let content;
  try { content = readFileSync(file, "utf8"); } catch { content = ""; }
  const lines = content.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") { lines.pop(); }
  /** @type {any} */
  let head = null;
  try { head = lines.length > 0 ? JSON.parse(lines[0] ?? "") : null; } catch { head = null; }
  const firstHeader = head && head.type === "session" && head.id !== null && head.id !== undefined;
  let sid = "";
  let store = base;
  let cwd = "";
  if (firstHeader) {
    sid = String(head.id);
    cwd = head.cwd === undefined || head.cwd === null ? "" : String(head.cwd);
    if (base === "session" && cwd !== "" && isFile(join(cwd, ".git"))) {
      store = "worktree";
    }
  }

  // Fast path: one valid JSON document per line and exactly one session header.
  let fast = firstHeader;
  /** @type {any[]} */
  const parsedLines = [];
  if (fast) {
    for (let index = 0; index < lines.length; index += 1) {
      if ((lines[index] ?? "") === "") { fast = false; break; }
      try { parsedLines.push(JSON.parse(lines[index] ?? "")); } catch { fast = false; break; }
    }
    if (fast) {
      const headers = parsedLines.filter((line) => line && line.type === "session").length;
      if (headers !== 1) { fast = false; }
      const nullId = parsedLines.filter((line) => line && line.type !== "session" && (line.id === null || line.id === undefined)).length;
      if (fast && nullId > 0) {
        // The fast path still counts id-less lines, then reports the file.
      }
    }
  }
  if (fast) {
    let dropped = 0;
    for (let index = 0; index < parsedLines.length; index += 1) {
      const line = parsedLines[index];
      const lineNo = index + 1;
      if (line.type === "session") {
        if (line.id === null || line.id === undefined) {
          dropped += 1;
          continue;
        }
        out.sessions.push(sessionRow(line, file, store));
      } else {
        if (line.id === null || line.id === undefined) {
          dropped += 1;
          continue;
        }
        out.entries.push(entryRow(line, { sid, file, store, lineNo }));
      }
    }
    if (dropped > 0) {
      process.stderr.write(`harness-warehouse-sync: ${dropped} line(s) without an id in ${file}\n`);
    }
    return { skipped: dropped, valid: true, removable: dropped === 0 };
  }

  // Slow path: line-by-line, with the exact diagnostics the shell emitted.
  let skipped = 0;
  let n = 0;
  let currentSid = "";
  store = base;
  let allValid = true;
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    if (lineText === "") { continue; }
    n += 1;
    /** @type {any} */
    let line;
    try {
      line = JSON.parse(lineText);
      allValid = allValid && true;
    } catch {
      allValid = false;
      line = null;
    }
    if (line && line.type === "session") {
      currentSid = line.id === undefined || line.id === null ? "" : String(line.id);
      const cwdValue = line.cwd === undefined || line.cwd === null ? "" : String(line.cwd);
      store = base;
      if (base === "session" && cwdValue !== "" && isFile(join(cwdValue, ".git"))) {
        store = "worktree";
      }
      if (line.id !== null && line.id !== undefined) {
        out.sessions.push(sessionRow(line, file, store));
      } else {
        process.stderr.write(`harness-warehouse-sync: session header without an id at ${file}:${n}\n`);
        skipped += 1;
        allValid = false;
      }
      continue;
    }
    if (line && line.id !== null && line.id !== undefined) {
      out.entries.push(entryRow(line, { sid: currentSid, file, store, lineNo: n }));
    } else if (line) {
      process.stderr.write(`harness-warehouse-sync: entry without an id at ${file}:${n}\n`);
      skipped += 1;
      allValid = false;
    } else {
      process.stderr.write(`harness-warehouse-sync: unparseable entry at ${file}:${n}\n`);
      skipped += 1;
      allValid = false;
    }
  }
  if (!allValid && skipped === 0) {
    process.stderr.write(`harness-warehouse-sync: unparseable entry at ${file}:1\n`);
    skipped += 1;
  }
  return { skipped, valid: allValid, removable: skipped === 0 && allValid };
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} env */
function runHarnessReader(args, env) {
  return spawnSync(process.execPath, [READER, ...args], { encoding: "utf8", env, stdio: ["ignore", "inherit", "inherit"] });
}

/** @param {string} dir */
function rmrf(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/**
 * @param {string} file
 * @param {number} grace
 */
function removeProcessedFile(file, grace) {
  if (grace > 0) {
    let mtime = 0;
    try { mtime = statSync(file).mtimeMs; } catch { /* gone */ }
    const ageSeconds = (Date.now() - mtime) / 1000;
    const graceMin = Math.ceil(grace / 60);
    if (ageSeconds < graceMin * 60) {
      process.stderr.write(`harness-warehouse-sync: --rm kept ${file} (modified within ${grace}s; live?)\n`);
      return { removed: 0, kept: 1 };
    }
  }
  try {
    rmSync(file, { force: true });
    return { removed: 1, kept: 0 };
  } catch {
    return { removed: 0, kept: 0 };
  }
}

async function main() {
  process.umask(0o077);
  const options = parseArgs(process.argv.slice(2));
  const home = process.env.HOME || "";
  const sessionRoot = options.sessionDir || envOr("PI_CODING_AGENT_SESSION_DIR", "", process.env) || `${home}/.pi/agent/sessions`;
  const agentRoot = options.agentDir || envOr("PI_CODING_AGENT_DIR", "", process.env) || `${home}/.pi/agent`;
  const delegationRoot = `${agentRoot}/delegation`;
  const spoolBase = options.spool || `${envOr("XDG_DATA_HOME", `${home}/.local/share`, process.env)}/managed-warehouse/spool.ndjson`;
  let route = "";
  if (!options.direct) {
    route = (options.route || envOr("MANAGED_INGEST_ROUTE", "http://127.0.0.1:8787", process.env)).replace(/\/+$/, "");
  }
  const grace = envInt("HARNESS_RM_GRACE", 300, process.env, (line) => process.stderr.write(`harness-warehouse-sync: ${line}\n`));
  const batchMax = envInt("HARNESS_BATCH_BYTES", 4_194_304, process.env, (line) => process.stderr.write(`harness-warehouse-sync: ${line}\n`));
  if (options.rm && grace === 0) {
    process.stderr.write("harness-warehouse-sync: HARNESS_RM_GRACE=0 disables the live-file check; --rm may delete a session still being written\n");
  }
  if (options.rm && route !== "") {
    process.stderr.write("harness-warehouse-sync: --rm after a route ack removes the source while the row is only in the host spool; use --direct when the source is the last copy\n");
  }
  let token = envOr("motherduck_token", "", process.env);
  if (token === "") { token = envOr("MOTHERDUCK_TOKEN", "", process.env); }
  const directSideEffects = route === "" && token !== "" && !options.dry && !options.printRows &&
    !options.printRoots && !options.reportOrphans;
  /** @type {{ release: () => void } | null} */
  let lock = null;
  if (directSideEffects) {
    lock = acquireSpoolLock(spoolBase, "harness-warehouse-sync");
  }
  if (directSideEffects) {
    try { renameSync(spoolBase, `${spoolBase}.rm.${process.pid}`); } catch { /* ENOENT is nothing to freeze */ }
  }

  if (options.printRoots) {
    process.stdout.write(`session_root=${sessionRoot}\n`);
    process.stdout.write(`delegation_root=${delegationRoot}\n`);
    const args = ["--print-roots"];
    if (options.vibeDir !== "") { args.push("--vibe-dir", options.vibeDir); }
    if (options.opencodeDb !== "") { args.push("--opencode-db", options.opencodeDb); }
    const reader = spawnSync(process.execPath, [READER, ...args], { encoding: "utf8", env: process.env });
    process.stdout.write(reader.stdout || "");
    process.stdout.write(`spool=${spoolBase}\n`);
    process.stdout.write(options.direct ? "route=(direct)\n" : `route=${route}\n`);
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "harness-sync-"));
  /** @type {Record<string, unknown>[]} */
  const sessions = [];
  /** @type {Record<string, unknown>[]} */
  const entries = [];
  /** @type {string[]} */
  const removable = [];
  try {
    let found = 0;

    // Pi session files from the two roots, plus any spool tails.
    const files = [];
    for (const root of [sessionRoot, delegationRoot]) {
      if (isDir(root)) {
        for (const file of findJsonlFiles(root)) { files.push(file); }
      }
    }
    for (const file of files) {
      let firstLine = "";
      try { firstLine = readFileSync(file, "utf8").split("\n")[0] || ""; } catch { firstLine = ""; }
      let header = null;
      try { header = JSON.parse(firstLine); } catch { header = null; }
      if (header?.type !== "session") {
        process.stderr.write(`harness-warehouse-sync: skipping non-pi ${file} (no session header)\n`);
        continue;
      }
      found += 1;
      const store = file.startsWith(`${delegationRoot}/`) ? "delegation" : "session";
      const out = { sessions, entries, removable };
      const result = parseFile(file, store, out);
      if (result.skipped > 0) {
        process.stderr.write(`harness-warehouse-sync: kept ${file} (${result.skipped} line(s) unparseable or without an id)\n`);
      } else if (!result.valid) {
        process.stderr.write(`harness-warehouse-sync: invalid JSON, keeping ${file} (valid lines were ingested)\n`);
      } else if (options.rm) {
        removable.push(file);
      }
    }

    // Vibe / OpenCode reader: writes rows already in wire shape into a temp dir.
    const vibeOut = join(tmp, "vibe");
    const readerArgs = ["--out", vibeOut];
    if (options.vibeDir !== "") { readerArgs.push("--vibe-dir", options.vibeDir); }
    if (options.opencodeDb !== "") { readerArgs.push("--opencode-db", options.opencodeDb); }
    const reader = runHarnessReader(readerArgs, process.env);
    if (reader.status !== 0) {
      process.exit(reader.status ?? 1);
    }
    for (const part of ["sessions", "entries"]) {
      const file = join(vibeOut, `${part}.ndjson`);
      if (!isFile(file)) { continue; }
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (line === "") { continue; }
        if (part === "sessions") { sessions.push(JSON.parse(line)); }
        else { entries.push(JSON.parse(line)); }
      }
    }
    let summary = { sources: { vibe_legacy: { sessions: 0, entries: 0 }, vibe_unified: { sessions: 0, entries: 0 }, opencode_v1: { sessions: 0, entries: 0 }, opencode_v2: { sessions: 0, entries: 0 } } };
    try { summary = JSON.parse(readFileSync(join(vibeOut, "summary.json"), "utf8")); } catch { /* absent */ }
    const sources = summary.sources || {};
    const vibeLegacy = sources.vibe_legacy || { sessions: 0, entries: 0 };
    const vibeUnified = sources.vibe_unified || { sessions: 0, entries: 0 };
    const opencodeV1 = sources.opencode_v1 || { sessions: 0, entries: 0 };
    const opencodeV2 = sources.opencode_v2 || { sessions: 0, entries: 0 };
    found += vibeLegacy.sessions + vibeUnified.sessions + opencodeV1.sessions + opencodeV2.sessions;

    /** @type {Array<{newest_ms: number, path: string}>} */
    const vibeRemovable = [];
    try {
      for (const line of readFileSync(join(vibeOut, "removable"), "utf8").split("\n")) {
        if (line === "") { continue; }
        const tab = line.indexOf("\t");
        vibeRemovable.push({ newest_ms: Number(line.slice(0, tab)), path: line.slice(tab + 1) });
      }
    } catch { /* absent */ }

    // Spool tails: live + frozen, counted by nonblank lines.
    let spoolLines = 0;
    let spoolSeen = false;
    const spoolPaths = [];
    const parent = dirname(spoolBase);
    const baseName = basename(spoolBase);
    try {
      for (const name of readdirSync(parent)) {
        if (name === baseName || name.startsWith(`${baseName}.rm.`)) {
          spoolPaths.push(join(parent, name));
        }
      }
    } catch { /* parent absent */ }
    if (isFile(spoolBase) && !spoolPaths.includes(spoolBase)) { spoolPaths.push(spoolBase); }
    for (const sp of spoolPaths) {
      if (!isFile(sp)) { continue; }
      spoolSeen = true;
      for (const line of readFileSync(sp, "utf8").split("\n")) {
        if (line.trim() !== "") { spoolLines += 1; }
      }
    }
    if (spoolSeen) { found += 1; }

    if (found === 0) {
      process.stderr.write(`harness-warehouse-sync: no session files under ${sessionRoot}, ${delegationRoot} or the vibe save directory\n`);
      process.exit(66);
    }

    const sessionCount = sessions.length;
    const entryCount = entries.length;

    const removeProcessed = () => {
      if (!options.rm) { return; }
      let removed = 0;
      let kept = 0;
      for (const file of removable) {
        const result = removeProcessedFile(file, grace);
        removed += result.removed;
        kept += result.kept;
      }
      if (removable.length > 0) {
        process.stderr.write(`harness-warehouse-sync: --rm removed ${removed} file(s), kept ${kept}\n`);
      }
    };
    const removeVibeFolders = () => {
      if (!options.rm || vibeRemovable.length === 0) { return; }
      let removed = 0;
      let kept = 0;
      const now = Date.now();
      for (const item of vibeRemovable) {
        const ageSeconds = now / 1000 - item.newest_ms / 1000;
        if (grace > 0 && ageSeconds < grace) {
          kept += 1;
          process.stderr.write(`harness-warehouse-sync: --rm kept ${item.path} (modified within ${grace}s; live?)\n`);
          continue;
        }
        rmrf(item.path);
        removed += 1;
      }
      process.stderr.write(`harness-warehouse-sync: --rm removed ${removed} vibe folder(s), kept ${kept}\n`);
    };

    if (options.reportOrphans) {
      for (const row of sessions) {
        const cwd = row.cwd;
        if (typeof cwd !== "string" || cwd === "") { continue; }
        if (!isDir(cwd)) {
          process.stdout.write(`orphan: ${String(row.session_file ?? row.session_id)} (cwd gone: ${cwd})\n`);
        }
      }
      return;
    }
    if (options.printRows) {
      for (const row of [...sessions, ...entries]) { process.stdout.write(`${JSON.stringify(row)}\n`); }
      return;
    }
    if (options.dry) {
      const routeDesc = options.direct ? "(direct)" : route;
      process.stdout.write(`session_root=${sessionRoot} sessions=${sessionCount} entries=${entryCount} spool=${spoolLines} route=${routeDesc}\n`);
      process.stdout.write(`source=vibe_legacy sessions=${vibeLegacy.sessions} entries=${vibeLegacy.entries}\n`);
      process.stdout.write(`source=vibe_unified sessions=${vibeUnified.sessions} entries=${vibeUnified.entries}\n`);
      process.stdout.write(`source=opencode_v1 sessions=${opencodeV1.sessions} entries=${opencodeV1.entries}\n`);
      process.stdout.write(`source=opencode_v2 sessions=${opencodeV2.sessions} entries=${opencodeV2.entries}\n`);
      return;
    }

    if (route !== "") {
      // Parse the route instead of pattern-matching it: a prefix regex cannot
      // tell `http://127.0.0.1:8787@evil.example` (userinfo smuggles the real
      // host past the loopback rule) from a loopback URL, and would send the
      // ingest token to the attacker's host.
      let routeUrl;
      try { routeUrl = new URL(route); } catch {
        process.stderr.write("harness-warehouse-sync: MANAGED_INGEST_ROUTE must be an http(s) URL\n");
        process.exit(64);
      }
      const loopbackHost = routeUrl.hostname === "127.0.0.1" || routeUrl.hostname === "localhost" ||
        routeUrl.hostname === "::1" || routeUrl.hostname === "[::1]";
      if (routeUrl.protocol === "http:" && (!loopbackHost || routeUrl.username !== "" || routeUrl.password !== "")) {
        process.stderr.write("harness-warehouse-sync: a plaintext route off loopback would carry the ingest token in the clear; use https or loopback\n");
        process.exit(64);
      }
      if (routeUrl.protocol !== "http:" && routeUrl.protocol !== "https:") {
        process.stderr.write("harness-warehouse-sync: MANAGED_INGEST_ROUTE must be an http(s) URL\n");
        process.exit(64);
      }
      const ingestToken = envOr("MANAGED_INGEST_TOKEN", "", process.env);
      /** @type {string[]} */
      const records = [];
      for (const row of sessions) {
        const key = row.id ?? row.message_id ?? row.session_id ?? null;
        records.push(JSON.stringify({ schema: 1, source: row.source ?? "pi", kind: "session", key, payload: row }));
      }
      for (const row of entries) {
        const key = row.id ?? row.message_id ?? row.session_id ?? null;
        records.push(JSON.stringify({ schema: 1, source: row.source ?? "pi", kind: "entry", key, payload: row }));
      }
      let acceptedTotal = 0;
      /** @type {string[]} */
      let batch = [];
      let bytes = 0;
      const postBatch = async () => {
        if (batch.length === 0) { return; }
        const body = `{"records":[${batch.join(",")}]}`;
        /** @type {Record<string, string>} */
        const headers = { "content-type": "application/json" };
        if (ingestToken !== "") { headers["x-ingest-token"] = ingestToken; }
        let response;
        try {
          response = await fetch(`${route}/ingest/v1`, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(120_000),
          });
        } catch {
          process.stderr.write(`harness-warehouse-sync: route post to ${route} failed (${Buffer.byteLength(body)} bytes; raise MANAGED_INGEST_MAX_BODY on the daemon)\n`);
          process.exit(1);
        }
        if (!response.ok) {
          process.stderr.write(`harness-warehouse-sync: route post to ${route} failed (${Buffer.byteLength(body)} bytes; raise MANAGED_INGEST_MAX_BODY on the daemon)\n`);
          process.exit(1);
        }
        let json;
        try { json = /** @type {any} */ (await response.json()); } catch {
          process.stderr.write(`harness-warehouse-sync: route post to ${route} returned no JSON ack; keeping the sources\n`);
          process.exit(1);
        }
        // The ack must account for every record of the batch before the
        // sources are removed: accepted equals the batch's record count and
        // carries one append id per record.
        if (
          typeof json?.accepted !== "number" || json.accepted !== batch.length ||
          !Array.isArray(json?.append_ids) || json.append_ids.length !== batch.length
        ) {
          process.stderr.write(`harness-warehouse-sync: route post to ${route} returned an ack that does not account for every record; keeping the sources\n`);
          process.exit(1);
        }
        acceptedTotal += json.accepted;
        batch = [];
        bytes = 0;
      };
      for (const line of records) {
        const len = Buffer.byteLength(line);
        if (len > batchMax) {
          process.stderr.write(`harness-warehouse-sync: a ${len}-byte row exceeds the ${batchMax}-byte budget; raise MANAGED_INGEST_MAX_BODY on the daemon\n`);
          process.exit(1);
        }
        if (bytes > 0 && bytes + len > batchMax) {
          await postBatch();
        }
        batch.push(line);
        bytes += len + 1;
      }
      await postBatch();
      removeProcessed();
      removeVibeFolders();
      process.stdout.write(`${JSON.stringify({ route, accepted: acceptedTotal }, null, 2)}\n`);
      return;
    }

    if (token === "") {
      process.stderr.write("harness-warehouse-sync: set motherduck_token (MotherDuck access token; see README)\n");
      process.exit(1);
    }

    // Direct leg: hand the parsed rows plus the frozen tails to the sender.
    const direct = join(tmp, "direct.ndjson");
    /** @type {string[]} */
    const directLines = [...sessions, ...entries].map((row) => JSON.stringify(row));
    /** @type {string[]} */
    const rotatedPaths = [];
    for (const sp of spoolPaths) {
      if (!sp.includes(`${baseName}.rm.`)) { continue; }
      if (!isFile(sp)) { continue; }
      for (const line of readFileSync(sp, "utf8").split("\n")) {
        if (line.trim() !== "") { directLines.push(line); }
      }
      rotatedPaths.push(sp);
    }
    writeFileSync(direct, `${directLines.join("\n")}${directLines.length > 0 ? "\n" : ""}`);
    const sender = spawnSync(
      process.execPath,
      [SENDER, "--spool", direct, "--deadlog", `${spoolBase}.dead.ndjson`, "--changedlog", `${spoolBase}.changed.ndjson`],
      { env: { ...process.env, ...(token === "" ? {} : { motherduck_token: token, MOTHERDUCK_TOKEN: token }) }, stdio: ["ignore", "inherit", "inherit"] },
    );
    if (sender.status !== 0) {
      process.stderr.write("harness-warehouse-sync: the sender refused the direct fold\n");
      process.exit(1);
    }
    removeProcessed();
    removeVibeFolders();
    for (const sp of rotatedPaths) { try { rmSync(sp, { force: true }); } catch { /* ignore */ } }
    const db = `md:${envOr("MANAGED_WAREHOUSE_DB", "agent", process.env)}`;
    process.stdout.write(`${JSON.stringify({ database: db, parsed_sessions: sessionCount, parsed_entries: entryCount }, null, 2)}\n`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (lock) { lock.release(); }
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
