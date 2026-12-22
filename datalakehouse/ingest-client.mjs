/**
 * @fileoverview The one first-party producer client for the managed ingestion
 * plane (docs/d291).
 *
 * WHAT: builds the managed record envelope, batches it under byte and row
 * ceilings, and posts it to an append-only ingress route. The CLI reads NDJSON
 * or a JSON array from stdin, so a shell producer can hand over rows without
 * growing its own curl.
 *
 * WHY no dedupe or schema: the server appends every accepted record and the
 * trusted fold owns schema and collision handling (docs/d291). A client that
 * dropped a duplicate would be making a trust decision on a row it cannot
 * authenticate, and a client that named a warehouse column would be the second
 * schema that d221 removed.
 *
 * WHY a local NDJSON input: a shell producer already writes one record per line.
 * Reading that stream keeps the client out of the source reader and lets the
 * atuin and session readers share one transport.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The wire schema this client emits. @type {number} */
const SCHEMA = 1;

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 1000;
const DEFAULT_PATH = "/ingest/v1";

/**
 * A failure the server answered with, or a client-side validation failure.
 *
 * WHY the status and problem fields travel: the caller branches on the server's
 * RFC 9457 `type`, not on a message that may be localized or wrapped.
 */
export class IngestError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, type?: string, detail?: string}} [detail]
   */
  constructor(message, detail = {}) {
    super(message);
    this.name = "IngestError";
    this.status = detail.status ?? 0;
    this.type = detail.type ?? "";
    this.detail = detail.detail ?? message;
  }
}

/**
 * @typedef {object} RecordInput
 * @property {string} source the producer family, e.g. `atuin` or `pi`
 * @property {string} kind the row kind within that source
 * @property {string | undefined} [key] the source's own identity, when it has one
 * @property {number|string|undefined} [seq] the source's order within a stream
 * @property {number|string|undefined} [ts] the source's timestamp
 * @property {number|string|undefined} [rev] the source's revision, for a rewriting source
 * @property {unknown} [payload] the source object, kept verbatim
 */

/**
 * Build one managed record. Validation is deliberately about the envelope, not
 * about the payload: a source may add a field without a client release.
 * @param {RecordInput} input
 * @returns {Record<string, unknown>}
 */
export function makeRecord(input) {
  if (!input || typeof input !== "object") {
    throw new IngestError("record must be an object");
  }
  const source = typeof input.source === "string" ? input.source.trim() : "";
  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!source) {
    throw new IngestError("record needs a non-empty source");
  }
  if (!kind) {
    throw new IngestError("record needs a non-empty kind");
  }
  /** @type {Record<string, unknown>} */
  const record = { schema: SCHEMA, source, kind };
  for (const field of /** @type {const} */ (["key", "seq", "ts", "rev"])) {
    const value = input[field];
    if (value !== undefined && value !== null && value !== "") {
      record[field] = value;
    }
  }
  record.payload = input.payload ?? null;
  return record;
}

/**
 * Wrap records in the one envelope the managed route accepts.
 * @param {Record<string, unknown>[]} records
 * @param {string} [producer]
 * @returns {{schema: number, producer: string, records: Record<string, unknown>[]}}
 */
function envelope(records, producer = "") {
  return { schema: SCHEMA, producer, records };
}

/**
 * Split records under both a byte ceiling and a row ceiling. A single record
 * over the byte ceiling is rejected rather than silently truncated: the server
 * would answer 413, and a half-row is not a record.
 * @param {Record<string, unknown>[]} records
 * @param {number} [maxBytes]
 * @param {number} [maxRows]
 * @returns {Record<string, unknown>[][]}
 */
export function batches(
  records,
  maxBytes = DEFAULT_MAX_BYTES,
  maxRows = DEFAULT_MAX_ROWS,
) {
  /** @type {Record<string, unknown>[][]} */
  const out = [];
  /** @type {Record<string, unknown>[]} */
  let batch = [];
  let bytes = 0;
  for (const record of records) {
    const size = Buffer.byteLength(JSON.stringify(record), "utf8");
    if (size > maxBytes) {
      throw new IngestError(
        `record ${JSON.stringify(record.source)} is ${size} bytes; the ceiling is ${maxBytes}`,
      );
    }
    if (batch.length > 0 && (bytes + size > maxBytes || batch.length >= maxRows)) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(record);
    bytes += size;
  }
  if (batch.length > 0) {
    out.push(batch);
  }
  return out;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Post one envelope, retrying only an answer that can succeed later.
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.token
 * @param {{schema: number, producer: string, records: Record<string, unknown>[]}} options.body
 * @param {typeof fetch} options.fetchImpl
 * @param {number} options.attempts
 * @param {number} options.retryDelayMs
 * @returns {Promise<Record<string, any>>}
 */
async function postBatch({ url, token, body, fetchImpl, attempts, retryDelayMs }) {
  /** @type {Record<string, any> | null} */
  let lastProblem = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    /** @type {Record<string, string>} */
    const headers = { "content-type": "application/json" };
    if (token) {
      headers["x-ingest-token"] = token;
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (error) {
      lastProblem = {
        status: 0,
        type: "transport-error",
        detail: error instanceof Error ? error.message : String(error),
      };
      if (attempt < attempts) {
        await sleep(retryDelayMs * 2 ** (attempt - 1));
        continue;
      }
      throw new IngestError("ingest transport failed", lastProblem);
    }
    if (response.ok) {
      try {
        return /** @type {Record<string, any>} */ (await response.json());
      } catch {
        // A 200 without a JSON ack is a contract violation, not a transient
        // failure: the daemon may already have appended the records, so a
        // retry could duplicate them. Fail closed; the caller keeps its
        // cursor and sources.
        throw new IngestError("ingest ack was not JSON", {
          status: response.status,
          type: "ack-error",
        });
      }
    }
    /** @type {{status: number, type: string, detail: string}} */
    let problem = {
      status: response.status,
      type: "",
      detail: `HTTP ${response.status}`,
    };
    try {
      /** @type {any} */
      const parsed = await response.json();
      problem = {
        status: response.status,
        type: typeof parsed?.type === "string" ? parsed.type : "",
        detail: typeof parsed?.detail === "string" ? parsed.detail : problem.detail,
      };
    } catch {
      // The body was not problem+json; the status is still the answer.
    }
    lastProblem = problem;
    if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
      await sleep(retryDelayMs * 2 ** (attempt - 1));
      continue;
    }
    throw new IngestError(problem.detail, problem);
  }
  throw new IngestError("ingest failed", lastProblem ?? {});
}

/**
 * Post records to the managed ingress. A repeated record is posted again: the
 * server appends it and the fold decides what the duplicate means.
 * @param {object} options
 * @param {string} options.route base URL, e.g. `http://127.0.0.1:8787`
 * @param {Record<string, unknown>[]} options.records
 * @param {string} [options.token]
 * @param {string} [options.producer]
 * @param {string} [options.path]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxRows]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.attempts]
 * @param {number} [options.retryDelayMs]
 * @returns {Promise<{accepted: number, append_ids: string[], batches: number}>}
 */
export async function postRecords({
  route,
  records,
  token = "",
  producer = "",
  path = DEFAULT_PATH,
  maxBytes = DEFAULT_MAX_BYTES,
  maxRows = DEFAULT_MAX_ROWS,
  fetchImpl = globalThis.fetch,
  attempts = 3,
  retryDelayMs = 250,
}) {
  if (!route) {
    throw new IngestError("route is required");
  }
  if (typeof fetchImpl !== "function") {
    throw new IngestError("this runtime has no fetch");
  }
  const url = `${route.replace(/\/+$/, "")}${path}`;
  const chunks = batches(records, maxBytes, maxRows);
  let accepted = 0;
  /** @type {string[]} */
  const appendIds = [];
  for (const chunk of chunks) {
    const result = await postBatch({
      url,
      token,
      body: envelope(chunk, producer),
      fetchImpl,
      attempts: Math.max(1, attempts),
      retryDelayMs: Math.max(0, retryDelayMs),
    });
    // The daemon's ack confirms every record of the batch: accepted equals
    // the chunk's record count and carries one append id per record. A
    // missing or short count must not read as success — the caller advances
    // its cursor and removes its sources on this answer.
    if (typeof result.accepted !== "number" || result.accepted !== chunk.length) {
      throw new IngestError(
        `ingest ack accounted for ${typeof result.accepted === "number" ? result.accepted : "no"} of ${chunk.length} record(s)`,
      );
    }
    if (
      !Array.isArray(result.append_ids) ||
      result.append_ids.length !== chunk.length ||
      !result.append_ids.every((id) => typeof id === "string")
    ) {
      throw new IngestError(`ingest ack did not carry one append id per record (${chunk.length})`);
    }
    accepted += result.accepted;
    appendIds.push(...result.append_ids);
  }
  return { accepted, append_ids: appendIds, batches: chunks.length };
}

/**
 * @param {string[]} argv
 * @returns {{route: string, token: string, producer: string, path: string, maxBytes: number, maxRows: number} | null}
 */
function parseArgs(argv) {
  const options = {
    route: process.env.MANAGED_INGEST_ROUTE || "http://127.0.0.1:8787",
    token: process.env.MANAGED_INGEST_TOKEN || "",
    producer: "",
    path: DEFAULT_PATH,
    maxBytes: DEFAULT_MAX_BYTES,
    maxRows: DEFAULT_MAX_ROWS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      const value = argv[i];
      if (typeof value !== "string") {
        throw new IngestError(`${arg} needs a value`);
      }
      return value;
    };
    switch (arg) {
      case "--route":
        options.route = next();
        break;
      case "--token":
        options.token = next();
        break;
      case "--producer":
        options.producer = next();
        break;
      case "--path":
        options.path = next();
        break;
      case "--max-bytes":
        options.maxBytes = Number(next());
        break;
      case "--max-rows":
        options.maxRows = Number(next());
        break;
      case "-h":
      case "--help":
        process.stdout.write(
          "usage: ingest-client.mjs [--route URL] [--token TOKEN] [--producer NAME]\n" +
            "                         [--path PATH] [--max-bytes N] [--max-rows N] < records.ndjson\n",
        );
        return null;
      default:
        throw new IngestError(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) {
    throw new IngestError("--max-bytes must be a positive number");
  }
  if (!Number.isInteger(options.maxRows) || options.maxRows <= 0) {
    throw new IngestError("--max-rows must be a positive integer");
  }
  return options;
}

/**
 * Read a JSON array or one JSON object per line. Blank lines are ignored.
 * @returns {Record<string, unknown>[]}
 */
function readInput() {
  const text = readFileSync(0, "utf8").trim();
  if (!text) {
    return [];
  }
  if (text.startsWith("[")) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new IngestError("a JSON input must be an array");
    }
    return parsed.map((row) => makeRecord(row));
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => makeRecord(JSON.parse(line)));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options === null) {
    return;
  }
  const result = await postRecords({
    route: options.route,
    token: options.token,
    producer: options.producer,
    path: options.path,
    records: readInput(),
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
    const status = error instanceof IngestError && error.status ? ` (${error.status})` : "";
    process.stderr.write(`ingest-client: ${error instanceof Error ? error.message : String(error)}${status}\n`);
    process.exit(1);
  });
}
