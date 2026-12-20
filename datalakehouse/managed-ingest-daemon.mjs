#!/usr/bin/env node
/**
 * @fileoverview managed-ingest-daemon — the write-only managed ingest route
 * (docs/d181, docs/d291).
 *
 * WHY write-only: a sandboxed harness, or its extension, must be able to hand
 * events to the host WITHOUT holding write access to the archive. The route
 * answers POST /ingest/v1 and nothing else: no read-back, no delete, no update.
 * A compromised sandbox can add records and can never remove or rewrite one,
 * which is the diode property.
 *
 * WHY the process is host-side: the managed log below is the archive's
 * append-only tail, and managed-warehouse-fold.mjs --managed folds it into
 * MotherDuck. If this ran inside the sandbox it would be under the adversary's
 * control, which is worse than no route because it looks like one.
 *
 * WHY no dedupe here (docs/d291): a client-supplied key is payload identity,
 * not a permission to suppress a later row. Every accepted record is appended;
 * the trusted fold owns first-write-wins and the changed-row quarantine.
 *
 * WHY no daemonize: this runs in the foreground and logs to stdout. Background
 * management (systemd, supervisord, nohup) is the orchestration layer's job, not
 * the process's; a new-style daemon does not fork itself.
 *
 * WHY the daemon folds its own log (docs/d217): the log is a tail, not the
 * archive. Left alone it grows until an operator remembers to run the sender.
 * The daemon already holds the credential that leg needs whenever it starts
 * through ./vault/environment.sh, so it runs the SAME sender at the byte
 * threshold. Rotation stays safe because the sender freezes the tail by
 * renaming it and this process appends by path, never a held fd.
 *
 * Env: MANAGED_INGEST_ADDR (default 127.0.0.1:8787), MANAGED_INGEST_TOKEN,
 *      MANAGED_INGEST_MAX_BODY (default 8 MiB), MANAGED_INGEST_MAX_ROWS (default
 *      10000), MANAGED_INGEST_SPOOL,
 *      motherduck_token / MOTHERDUCK_TOKEN (enables the self-send),
 *      MANAGED_INGEST_MAX_BYTES (default 32 MiB; 0 disables the
 *      self-send), MANAGED_INGEST_RETRY_MS (default 60000 ms),
 *      MANAGED_INGEST_SENDER (default the sender script beside this file).
 *      A non-numeric value for any of the numeric variables is reported and
 *      replaced by its default: NaN defeats every guard built on the number.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Session transcripts are private. The umask covers every file this process
// creates (the managed log, its lock) and every child that inherits it.
process.umask(0o077);

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(
    "usage: ./node-run.sh datalakehouse/managed-ingest-daemon.mjs\n" +
      "  POST /ingest/v1   append {records:[...]}; every record is appended\n" +
      "env: MANAGED_INGEST_ADDR (default 127.0.0.1:8787), MANAGED_INGEST_TOKEN,\n" +
      "     MANAGED_INGEST_SPOOL, motherduck_token/MOTHERDUCK_TOKEN\n" +
      "     (enables the self-send), MANAGED_INGEST_MAX_BYTES (default\n" +
      "     32 MiB; 0 off), MANAGED_INGEST_RETRY_MS (ms),\n" +
      "     MANAGED_INGEST_SENDER, MANAGED_INGEST_MAX_BODY (default 8 MiB),\n" +
      "     MANAGED_INGEST_MAX_ROWS (default 10000)\n",
  );
  process.exit(0);
}

const addr = process.env.MANAGED_INGEST_ADDR || "127.0.0.1:8787";
const sep = addr.lastIndexOf(":");
const host = sep > 0 ? addr.slice(0, sep) : "127.0.0.1";
const port = Number(sep > 0 ? addr.slice(sep + 1) : addr);
const token = process.env.MANAGED_INGEST_TOKEN || "";
const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const managedSpool =
  process.env.MANAGED_INGEST_SPOOL ||
  path.join(dataHome, "managed-warehouse", "managed.ndjson");

/**
 * An env number, or the default when the variable is absent or not a number.
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") { return fallback; }
  const value = Number(raw);
  if (Number.isFinite(value)) { return value; }
  process.stderr.write(
    "managed-ingest-daemon: " + name + "=" + JSON.stringify(raw) +
      " is not a number; using " + fallback + "\n",
  );
  return fallback;
}

const maxBodyEnv = envNumber("MANAGED_INGEST_MAX_BODY", 8 * 1024 * 1024);
const MAX_BODY = maxBodyEnv > 0 ? maxBodyEnv : 8 * 1024 * 1024;
const maxRowsEnv = envNumber("MANAGED_INGEST_MAX_ROWS", 10_000);
const MAX_ROWS = maxRowsEnv > 0 ? maxRowsEnv : 10_000;

const warehouseToken =
  process.env.motherduck_token || process.env.MOTHERDUCK_TOKEN || "";
const spoolMaxBytes = envNumber("MANAGED_INGEST_MAX_BYTES", 32 * 1024 * 1024);
const sendRetryMs = envNumber("MANAGED_INGEST_RETRY_MS", 60_000);
const senderScript =
  process.env.MANAGED_INGEST_SENDER ||
  fileURLToPath(new URL("./managed-warehouse-fold.mjs", import.meta.url));

/**
 * A caught value's message, for the stderr lines below.
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

fs.mkdirSync(path.dirname(managedSpool), { recursive: true, mode: 0o700 });

/**
 * A crash can leave the tail without its final newline. Treat the partial row
 * as a line of its own: the next append then starts cleanly and the sender
 * reports the malformed line instead of merging it into a later row.
 * @param {string} file
 * @returns {void}
 */
function repairPartialTail(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  if (stat.size === 0) { return; }
  const fd = fs.openSync(file, "r");
  const last = Buffer.alloc(1);
  try { fs.readSync(fd, last, 0, 1, stat.size - 1); } finally { fs.closeSync(fd); }
  if (last[0] !== 0x0a) {
    fs.appendFileSync(file, "\n", { mode: 0o600 });
    process.stderr.write(
      "managed-ingest-daemon: " + file + " ended mid-line; appended a newline so" +
        " the partial row is reported rather than merged\n",
    );
  }
}
repairPartialTail(managedSpool);
try { fs.chmodSync(managedSpool, 0o600); } catch { /* not created yet */ }

/**
 * Bytes a fold would consume: the live path plus every frozen tail the sender
 * still globs. Counting the live path alone would strand a leftover from a
 * killed fold.
 * @param {string} file
 * @returns {number}
 */
function tailBytes(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of names) {
    if (name !== base && !name.startsWith(`${base}.rm.`)) { continue; }
    try {
      total += fs.statSync(path.join(dir, name)).size;
    } catch {
      // rotated away between the readdir and the stat
    }
  }
  return total;
}

let pendingBytes = tailBytes(managedSpool);
let sending = false;
let retryAt = 0;
let retryPending = false;
/** @type {NodeJS.Timeout | null} */
let retryTimer = null;
/** @type {import("node:child_process").ChildProcess | null} */
let activeChild = null;
let shuttingDown = false;

function armRetry() {
  if (retryTimer) { return; }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    sendManagedSpool();
  }, Math.max(0, retryAt - Date.now()) + 10);
  retryTimer.unref();
}

/**
 * @param {boolean} [foldAnyTail] fold even under the ceiling, used at startup.
 */
function sendManagedSpool(foldAnyTail = false) {
  if (!warehouseToken || spoolMaxBytes <= 0 || sending || shuttingDown) { return; }
  if (Date.now() < retryAt) { armRetry(); return; }
  pendingBytes = tailBytes(managedSpool);
  if (pendingBytes === 0) { retryPending = false; return; }
  if (!foldAnyTail && !retryPending && pendingBytes < spoolMaxBytes) { return; }
  sending = true;
  const bytesAtStart = pendingBytes;
  process.stdout.write(
    "managed-ingest-daemon: managed spool is " + pendingBytes +
      " bytes, folding it into the warehouse\n",
  );
  const senderArgs = ["--managed", "--spool", managedSpool];
  const child = senderScript.endsWith(".mjs")
    ? spawn(process.execPath, [senderScript, ...senderArgs], {
      stdio: ["ignore", "inherit", "inherit"],
    })
    : spawn("bash", [senderScript, ...senderArgs], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  activeChild = child;
  let finished = false;
  /** @param {number} code */
  const done = (code) => {
    if (finished) { return; }
    finished = true;
    sending = false;
    if (activeChild === child) { activeChild = null; }
    pendingBytes = tailBytes(managedSpool);
    if (code === 0) {
      retryPending = false;
      process.stdout.write("managed-ingest-daemon: managed spool folded\n");
      if (pendingBytes < bytesAtStart) {
        sendManagedSpool();
      } else if (pendingBytes > 0) {
        process.stderr.write(
          "managed-ingest-daemon: managed spool folded but " + pendingBytes +
            " bytes remain; not folding again until the next append\n",
        );
      }
    } else if (code === 75) {
      retryPending = true;
      retryAt = Date.now() + sendRetryMs;
      process.stderr.write(
        "managed-ingest-daemon: another sender holds " + managedSpool +
          ".lock; retry in " + sendRetryMs + " ms\n",
      );
      armRetry();
    } else {
      retryPending = true;
      retryAt = Date.now() + sendRetryMs;
      process.stderr.write(
        "managed-ingest-daemon: managed spool send failed (" + code +
          "); spool kept, retry in " + sendRetryMs + " ms\n",
      );
      armRetry();
    }
  };
  child.on("error", (error) => {
    process.stderr.write(
      "managed-ingest-daemon: cannot run " + senderScript +
        " (--managed: " + messageOf(error) + ")\n",
    );
    done(1);
  });
  child.on("close", (code) => done(code ?? 1));
}

// RFC 9457 problem details.
const PROBLEM_BASE = "https://agentcontainer.example/problems/";

/**
 * @param {number} status
 * @param {string} slug
 * @param {string} title
 * @param {string} detail
 * @returns {{type: string, title: string, status: number, detail: string}}
 */
function problem(status, slug, title, detail) {
  return { type: PROBLEM_BASE + slug, title, status, detail };
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} code
 * @param {unknown} obj
 * @param {string} [contentType]
 * @returns {void}
 */
function send(res, code, obj, contentType = "application/json") {
  if (res.writableEnded) { return; }
  try {
    res.writeHead(code, { "content-type": contentType });
    res.end(`${JSON.stringify(obj)}\n`);
  } catch {
    // The client disconnected between the decision and the write.
  }
}

/**
 * Append a batch to the managed log. The open targets the PATH on every call,
 * so a sender's rename creates a fresh tail instead of leaving the daemon on
 * the renamed inode; fdatasync makes the ack durable.
 * @param {string} lines
 * @returns {void}
 */
function appendManagedLines(lines) {
  const fd = fs.openSync(managedSpool, "a", 0o600);
  try {
    fs.writeSync(fd, lines);
    fs.fdatasyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Timing-safe: == leaks the length and the first wrong byte. */
/**
 * @param {string | string[] | undefined} given
 * @returns {boolean}
 */
function tokenMatches(given) {
  if (!token) { return true; }
  const supplied = Buffer.from(typeof given === "string" ? given : "");
  const expected = Buffer.from(token);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {number} code
 * @param {number} started
 * @param {string} detail
 * @returns {void}
 */
function logRequest(req, code, started, detail) {
  process.stdout.write(
    "managed-ingest-daemon: " + req.method + " " + (req.url || "") + " " + code +
      " " + (Date.now() - started) + "ms" + (detail ? ` ${detail}` : "") + "\n",
  );
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  const respond = (
    /** @type {number} */ code,
    /** @type {unknown} */ obj,
    /** @type {string} */ detail = "",
    /** @type {string} */ contentType = "application/json",
  ) => {
    if (res.writableEnded) { return; }
    send(res, code, obj, contentType);
    logRequest(req, code, started, detail);
  };
  const respondProblem = (
    /** @type {number} */ code,
    /** @type {string} */ slug,
    /** @type {string} */ title,
    /** @type {string} */ detail,
  ) => respond(code, problem(code, slug, title, detail), detail, "application/problem+json");
  try {
    if (req.method !== "POST") {
      respondProblem(
        405, "method-not-allowed", "Method not allowed",
        "this route is write-only: POST /ingest/v1",
      );
      return;
    }
    if (req.url !== "/ingest/v1") {
      respondProblem(404, "not-found", "Not found", "unknown path");
      return;
    }
    if (!tokenMatches(req.headers["x-ingest-token"])) {
      respondProblem(401, "unauthorized", "Unauthorized", "missing or bad token");
      return;
    }
    let size = 0;
    let tooLarge = false;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => {
      if (tooLarge) { return; }
      size += chunk.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        respondProblem(413, "payload-too-large", "Payload too large", "body too large");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () =>
      respondProblem(400, "interface-error", "Interface error", "request read failed"),
    );
    req.on("end", () => {
      if (tooLarge || res.writableEnded) { return; }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        respondProblem(400, "interface-error", "Interface error", "empty body");
        return;
      }
      let records;
      try {
        const parsed = JSON.parse(text);
        records = Array.isArray(parsed) ? parsed : parsed?.records;
        if (!Array.isArray(records)) {
          respondProblem(
            400, "interface-error", "Interface error", "the body needs a records array",
          );
          return;
        }
      } catch {
        respondProblem(400, "interface-error", "Interface error", "invalid json");
        return;
      }
      if (records.length > MAX_ROWS) {
        respondProblem(413, "payload-too-large", "Payload too large", "too many rows");
        return;
      }
      /** @type {Record<string, unknown>[]} */
      const appended = [];
      /** @type {string[]} */
      const appendIds = [];
      for (const row of records) {
        if (
          !row || typeof row !== "object" || Array.isArray(row) ||
          typeof row.source !== "string" || row.source.trim() === "" ||
          typeof row.kind !== "string" || row.kind.trim() === ""
        ) {
          respondProblem(
            400, "interface-error", "Interface error",
            "each record needs a non-empty source and kind",
          );
          return;
        }
        const id = crypto.randomUUID();
        appended.push({
          ...row,
          append: { id, received_at: new Date().toISOString() },
        });
        appendIds.push(id);
      }
      const lines = appended.length === 0
        ? ""
        : `${appended.map((row) => JSON.stringify(row)).join("\n")}\n`;
      if (lines !== "") {
        try {
          appendManagedLines(lines);
        } catch (error) {
          process.stderr.write(
            "managed-ingest-daemon: cannot append to " + managedSpool + ": " +
              messageOf(error) + "\n",
          );
          respondProblem(
            500, "store-error", "Store error", "cannot append to the managed log",
          );
          return;
        }
        pendingBytes += Buffer.byteLength(lines);
        sendManagedSpool();
      }
      respond(
        200,
        { accepted: appended.length, append_ids: appendIds },
        `accepted=${appended.length}`,
      );
    });
  } catch (error) {
    process.stderr.write(
      "managed-ingest-daemon: handler failed: " +
        (error instanceof Error ? (error.stack ?? messageOf(error)) : String(error)) +
        "\n",
    );
    respondProblem(500, "internal-error", "Internal error", "the request failed");
  }
});

const loopbackHost = host === "127.0.0.1" || host === "::1" ||
  host === "localhost" || host === "[::1]";
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  process.stderr.write(`managed-ingest-daemon: bad MANAGED_INGEST_ADDR ${JSON.stringify(addr)}\n`);
  process.exit(64);
}
if (!loopbackHost && !token) {
  process.stderr.write(
    "managed-ingest-daemon: MANAGED_INGEST_ADDR=" + JSON.stringify(addr) +
      " binds a non-loopback address without MANAGED_INGEST_TOKEN; refusing to" +
      " expose an unauthenticated write route\n",
  );
  process.exit(78);
}
if (!token) {
  process.stdout.write(
    "managed-ingest-daemon: no MANAGED_INGEST_TOKEN - any local process can post" +
      " to this route; set one whenever the bind is wider than loopback\n",
  );
}
server.headersTimeout = 30_000;
server.requestTimeout = 120_000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.maxConnections = 64;
server.on("error", (error) => {
  process.stderr.write(`managed-ingest-daemon: server error: ${messageOf(error)}\n`);
  process.exit(1);
});
server.listen(port, host, () => {
  process.stdout.write(
    "managed-ingest-daemon listening on http://" + host + ":" + port +
      " managed_spool=" + managedSpool + " max_body=" + MAX_BODY +
      " max_rows=" + MAX_ROWS + "\n",
  );
  if (!warehouseToken) {
    process.stdout.write(
      "managed-ingest-daemon: no motherduck_token — managed self-send is off; run" +
        " managed-warehouse-fold.mjs --managed\n",
    );
  } else if (spoolMaxBytes <= 0) {
    process.stdout.write(
      "managed-ingest-daemon: MANAGED_INGEST_MAX_BYTES=0 — managed self-send is off\n",
    );
  } else {
    sendManagedSpool(pendingBytes > 0);
  }
});

/**
 * @param {string} signal
 * @returns {void}
 */
function shutdown(signal) {
  if (shuttingDown) { return; }
  shuttingDown = true;
  process.stdout.write(`managed-ingest-daemon: ${signal} - draining\n`);
  const finish = () => process.exit(0);
  server.close(() => {
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      activeChild.once("close", finish);
      const timer = setTimeout(finish, 5000);
      timer.unref();
    } else {
      finish();
    }
  });
  server.closeIdleConnections?.();
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => shutdown(sig));
}
