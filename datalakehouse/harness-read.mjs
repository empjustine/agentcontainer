#!/usr/bin/env node
/**
 * @fileoverview Reads mistral-vibe session stores and OpenCode's SQLite database
 * into the warehouse row shape.
 *
 * WHY its own node entry (docs/d221): the postmortem sweep also runs inside the
 * launcher's sandbox, where node is the image's own runtime, and the unified
 * store is a private format whose document digests, chunk pool and gzip codec
 * are arithmetic a shell does badly. The module therefore holds discovery, the
 * source gates and the per-source report; it owns no schema, no token and no
 * uploader — the sweep hands its rows to the sender (docs/d217).
 *
 * WHY a gate per source (docs/d167): vibe persists two generations side by
 * side, and a source is never inferred from a body. The legacy folder is a
 * `session_<id>/` folder with `meta.json` and `messages.jsonl` and a
 * `session_id`; a unified session is a directory holding `CURRENT`. A store
 * whose pointer declares a minor above the readable one is refused, as the
 * harness itself refuses it, because a guess would mis-read a private format
 * rather than fail it. OpenCode is a SQLite database with two incompatible
 * lineages; the table set the installed build left behind says which one is on
 * disk (`session_v2` present = v2, else `session` = v1), and neither shape is
 * hardcoded (docs/d148, d167).
 *
 * Usage: harness-read.mjs [--vibe-dir DIR] [--opencode-db FILE] [--out DIR]
 *                         [--dry] [--print-roots]
 *   --vibe-dir DIR     the save directory, when it is already known; otherwise
 *                      vibe's own layering resolves it (below)
 *   --opencode-db FILE the SQLite database, when it is already known; otherwise
 *                      OpenCode's own layering resolves it (below)
 *   --out DIR          write sessions.ndjson, entries.ndjson, summary.json and
 *                      removable into DIR (the sweep's mode)
 *   --dry              write nothing; print the summary JSON
 *   --print-roots      print the resolved roots, then exit
 *
 * Env: VIBE_HOME (a set value is expanded and resolved, as vibe does),
 *      VIBE_SESSION_LOGGING__SAVE_DIR (the config layer that outranks TOML),
 *      OPENCODE_DB / OPENCODE_CHANNEL / OPENCODE_DISABLE_CHANNEL_DB (the
 *      database OpenCode itself would open, resolved against its data dir).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { backup, DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

/** The store format this reader understands (vibe's own literal). */
const STORE_FORMAT = "mistral.vibe.unified-session-store/v1";

/**
 * The highest store minor readable here. Minor 11 names a chunk held only as
 * `.json.gz`, which this reader decompresses; a higher minor is refused rather
 * than parsed on a guess (docs/d167).
 */
const READABLE_STORE_MINOR = 11;

/** A generation directory; vibe names them with a 16-digit counter. */
const GENERATION_NAME = /^\d{16}$/;

/** The legacy session folder: `session_<id>` under the save directory. */
const LEGACY_FOLDER = /^session_(.+)$/;

const USAGE = [
	"Usage: harness-read.mjs [--vibe-dir DIR] [--opencode-db FILE] [--out DIR]",
	"                         [--dry] [--print-roots]",
	"",
	"  The harness reader (docs/d167, d221): mistral-vibe's two persistence",
	"  generations and OpenCode's SQLite database as warehouse rows on NDJSON,",
	"  tagged with their source, with counts per source.",
	"",
].join("\n");

/**
 * @typedef {"vibe_legacy" | "vibe_unified" | "opencode_v1" | "opencode_v2" | "opencode"} Source
 * @typedef {{ source: Source, path: string, reason: string }} Skip
 * @typedef {{ sessions: number, entries: number }} Counts
 * @typedef {{ path: string, newest_ms: number }} Removable
 */

/**
 * The JSON-typed columns of OpenCode's session tables (drizzle `text({ mode:
 * "json" })`): the stored row keeps them as text, and the payload carries the
 * parsed value so a reader of the warehouse does not parse twice. A value that
 * is not JSON stays the raw text — a field the reader does not understand is
 * payload, never a drop (docs/d167).
 */
const OPENCODE_SESSION_JSON_COLUMNS = new Set([
	"summary_diffs",
	"metadata",
	"revert",
	"permission",
	"model",
	"fork_boundary",
]);

/**
 * @param {number} code
 * @param {string} message
 * @returns {never}
 */
function die(code, message) {
	process.stderr.write(`harness-read: ${message}\n`);
	process.exit(code);
}

/**
 * @param {string} name
 * @returns {string}
 */
function envOr(name) {
	const value = process.env[name];
	return value === undefined ? "" : value;
}

/**
 * The expansion vibe applies to its own paths: `` expands and a relative path
 * resolves against the process CWD (docs/d167). The launcher's literal-value
 * rule (docs/d250) is a mount rule, not this one.
 * @param {string} value
 * @returns {string}
 */
function vibePath(value) {
	const expanded =
		value === "~" || value.startsWith("~/")
			? path.join(os.homedir(), value.slice(1))
			: value;
	return path.resolve(expanded);
}

/**
 * `VIBE_HOME`, resolved the harness's way.
 * @returns {string}
 */
function vibeHome() {
	const set = envOr("VIBE_HOME");
	return set ? vibePath(set) : path.join(os.homedir(), ".vibe");
}

/**
 * Drops a TOML comment without touching a `#` inside a quoted value.
 * @param {string} line
 * @returns {string}
 */
function stripTomlComment(line) {
	let quote = "";
	for (let index = 0; index < line.length; index += 1) {
		const character = line[index];
		if (quote) {
			if (character === quote) { quote = ""; }
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			continue;
		}
		if (character === "#") { return line.slice(0, index); }
	}
	return line;
}

/**
 * The value of `save_dir` under `[session_logging]` in a TOML document, if the
 * file has one. A minimal reader on purpose: the sweep needs two facts from that
 * file and will not carry a TOML engine for them, and a value it cannot parse
 * leaves the default in place rather than guessing (docs/d167 names the
 * deviation — vibe's TOML semantics stay its own).
 * @param {string} file
 * @returns {string | null}
 */
function readSaveDirConfig(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	let section = "";
	for (const rawLine of text.split("\n")) {
		const line = stripTomlComment(rawLine).trim();
		if (!line) { continue; }
		const table = /^\[([^\]]+)\]$/.exec(line);
		if (table) {
			section = (table[1] ?? "").trim();
			continue;
		}
		const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
		if (!pair) { continue; }
		const key = (pair[1] ?? "").trim();
		const value = (pair[2] ?? "").trim();
		const qualified =
			section === "session_logging"
				? key
				: key.startsWith("session_logging.")
					? key.slice("session_logging.".length)
					: "";
		if (qualified !== "save_dir") { continue; }
		const literal = /^(['"])(.*)\1$/.exec(value);
		return literal ? (literal[2] ?? null) : value;
	}
	return null;
}

/**
 * The save directory in vibe's own precedence: the flag, then the environment
 * layer (which outranks TOML), then `[session_logging] save_dir` in
 * `$VIBE_HOME/config.toml`, then the default. Vibe's trusted project layer is
 * CWD-dependent, so a sweep does not consult it (docs/d167).
 * @param {string} flag
 * @returns {{ saveDir: string, home: string }}
 */
function resolveSaveDir(flag) {
	const home = vibeHome();
	const chosen =
		flag ||
		envOr("VIBE_SESSION_LOGGING__SAVE_DIR") ||
		readSaveDirConfig(path.join(home, "config.toml")) ||
		path.join(home, "logs", "session");
	return { saveDir: vibePath(chosen), home };
}

/**
 * OpenCode's data directory: \$XDG_DATA_HOME/opencode, else the XDG default
 * under the home. Both lineages keep their database here, so this is also the
 * base the database override resolves against.
 * @returns {string}
 */
function opencodeDataDir() {
	const xdg = envOr("XDG_DATA_HOME");
	const base = xdg === "" ? path.join(os.homedir(), ".local", "share") : xdg;
	return path.resolve(base, "opencode");
}

/**
 * The database file this sweep reads: the explicit flag (a path as given), else
 * OpenCode's own `OPENCODE_DB` (a name the harness resolves against its data
 * dir), else the channel database name — `opencode.db` on the release channels
 * and with `OPENCODE_DISABLE_CHANNEL_DB`, `opencode-<channel>.db` otherwise.
 * Both the override and the channel rule are the harness's own (docs/d148,
 * d167); second-guessing them would read the wrong file.
 * @param {string} flag
 * @returns {string}
 */
function resolveOpencodeDb(flag) {
	const dataDir = opencodeDataDir();
	if (flag !== "") { return path.resolve(flag); }
	const override = envOr("OPENCODE_DB");
	if (override !== "") { return path.resolve(dataDir, override); }
	const channel = envOr("OPENCODE_CHANNEL") || "latest";
	const plain =
		["latest", "dev", "beta", "next", "prod"].includes(channel) ||
		["1", "true"].includes(envOr("OPENCODE_DISABLE_CHANNEL_DB"));
	const filename = plain
		? "opencode.db"
		: `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`;
	return path.resolve(dataDir, filename);
}

/**
 * A json-typed column as JSON when it parses (objects and arrays only), and the
 * raw text when it does not: a field the reader does not understand stays in the
 * payload (docs/d167).
 * @param {unknown} value
 * @returns {unknown}
 */
function parseJsonText(value) {
	if (typeof value !== "string" || value.trim() === "") { return value; }
	const head = value.trim()[0];
	if (head !== "{" && head !== "[") { return value; }
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/**
 * A sqlite row as a plain JSON object: node:sqlite rows are null-prototype and
 * a BLOB column would serialize as a buffer object otherwise.
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
function rowObject(raw) {
	/** @type {Record<string, unknown>} */
	const out = {};
	for (const [key, value] of Object.entries(asObject(raw))) {
		out[key] = Buffer.isBuffer(value) ? value.toString("base64") : value;
	}
	return out;
}

/**
 * The session row as the payload keeps it: every column verbatim, with the
 * harness's json-typed columns parsed.
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
function sessionPayload(row) {
	const out = { ...row };
	for (const key of OPENCODE_SESSION_JSON_COLUMNS) {
		if (Object.hasOwn(out, key)) { out[key] = parseJsonText(out[key]); }
	}
	return out;
}

/**
 * A millisecond epoch column as the ISO string the warehouse timestamp columns
 * carry, or null when the column is absent (docs/d167's timestamp promotion).
 * @param {unknown} value
 * @returns {string | null}
 */
function isoFromMs(value) {
	const ms = asNumber(value);
	return ms === null ? null : new Date(ms).toISOString();
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} table
 * @returns {Set<string>}
 */
function columnNames(db, table) {
	const rows = db.prepare(`PRAGMA table_info("${table}")`).all();
	return new Set(rows.map((row) => String(asObject(row).name)));
}

/**
 * The v1 lineage: `session` sessions, `message` message bodies and `part`
 * content rows. The message and part tables have no order column, so the order
 * the harness itself reads them in — message (time_created, id) and part id —
 * becomes the entry `seq` (docs/d167, d148).
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Sink} sink
 * @returns {Counts}
 */
function readOpencodeV1(db, sink) {
	/** @type {Counts} */
	const counts = { sessions: 0, entries: 0 };
	for (const row of db.prepare("SELECT * FROM session ORDER BY id").all().map(rowObject)) {
		sink.sessions.write({
			source: "opencode_v1",
			kind: "session",
			session_id: asString(row.id) ?? "",
			parent_session: asString(row.parent_id),
			cwd: asString(row.directory),
			started_at: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			payload: sessionPayload(row),
		});
		counts.sessions += 1;
	}
	/** @type {Map<string, number>} */
	const messageSeq = new Map();
	for (const row of db.prepare("SELECT * FROM message ORDER BY session_id, time_created, id").all().map(rowObject)) {
		const sessionId = asString(row.session_id) ?? "";
		const data = parseJsonText(row.data);
		const seq = messageSeq.get(sessionId) ?? 0;
		messageSeq.set(sessionId, seq + 1);
		sink.entries.write({
			source: "opencode_v1",
			session_id: sessionId,
			id: asString(row.id) ?? "",
			seq,
			type: asString(asObject(data).role),
			ts: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			store: "message",
			payload: data ?? row,
		});
		counts.entries += 1;
	}
	/** @type {Map<string, number>} */
	const partSeq = new Map();
	for (const row of db.prepare("SELECT * FROM part ORDER BY message_id, id").all().map(rowObject)) {
		const messageId = asString(row.message_id) ?? "";
		const data = parseJsonText(row.data);
		const seq = partSeq.get(messageId) ?? 0;
		partSeq.set(messageId, seq + 1);
		sink.entries.write({
			source: "opencode_v1",
			session_id: asString(row.session_id) ?? "",
			id: asString(row.id) ?? "",
			parent_id: messageId,
			seq,
			type: asString(asObject(data).type),
			ts: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			store: "part",
			payload: data ?? row,
		});
		counts.entries += 1;
	}
	return counts;
}

/**
 * The v2 lineage: `session_v2` sessions, `session_message` message rows (the
 * store's own `seq` is the order; a build without the column falls back to the
 * harness's (time_created, id) order) and `session_part` content rows, whose
 * key is (message_id, ordinal) and which are addressed here as
 * `<message_id>#<ordinal>` (docs/d167, d148).
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Set<string>} tables
 * @param {Sink} sink
 * @returns {Counts}
 */
function readOpencodeV2(db, tables, sink) {
	/** @type {Counts} */
	const counts = { sessions: 0, entries: 0 };
	for (const row of db.prepare("SELECT * FROM session_v2 ORDER BY id").all().map(rowObject)) {
		sink.sessions.write({
			source: "opencode_v2",
			kind: "session",
			session_id: asString(row.id) ?? "",
			parent_session: asString(row.parent_id),
			cwd: asString(row.directory),
			started_at: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			payload: sessionPayload(row),
		});
		counts.sessions += 1;
	}
	const hasSeq = columnNames(db, "session_message").has("seq");
	/** @type {Map<string, number>} */
	const messageSeq = new Map();
	const messageOrder = hasSeq ? "session_id, seq, id" : "session_id, time_created, id";
	for (const row of db.prepare(`SELECT * FROM session_message ORDER BY ${messageOrder}`).all().map(rowObject)) {
		const sessionId = asString(row.session_id) ?? "";
		const data = parseJsonText(row.data);
		const seq = hasSeq
			? asNumber(row.seq)
			: (messageSeq.get(sessionId) ?? 0);
		if (!hasSeq) { messageSeq.set(sessionId, (seq ?? 0) + 1); }
		sink.entries.write({
			source: "opencode_v2",
			session_id: sessionId,
			id: asString(row.id) ?? "",
			seq,
			type: asString(row.type),
			ts: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			store: "message",
			payload: data ?? row,
		});
		counts.entries += 1;
	}
	if (!tables.has("session_part")) { return counts; }
	for (const row of db.prepare("SELECT * FROM session_part ORDER BY message_id, ordinal").all().map(rowObject)) {
		const messageId = asString(row.message_id) ?? "";
		const ordinal = asNumber(row.ordinal);
		const data = parseJsonText(row.data);
		sink.entries.write({
			source: "opencode_v2",
			session_id: asString(row.session_id) ?? "",
			id: `${messageId}#${String(ordinal ?? 0)}`,
			parent_id: messageId,
			seq: ordinal,
			type: asString(row.type) ?? asString(asObject(data).type),
			ts: isoFromMs(row.time_created),
			rev: asNumber(row.time_updated),
			store: "part",
			payload: data ?? row,
		});
		counts.entries += 1;
	}
	return counts;
}

/**
 * Snapshot the database first (OpenCode may be writing, and a WAL needs its
 * sidecars copied with the file; SQLite's backup API is the consistent copy,
 * docs/d148), then dispatch on the lineage the installed build left behind.
 * A file that is neither lineage is skipped, never guessed.
 * @param {string} dbFile
 * @param {Sink} sink
 * @returns {Promise<{ opencode_v1: Counts, opencode_v2: Counts }>}
 */
async function readOpencode(dbFile, sink) {
	const empty = {
		opencode_v1: { sessions: 0, entries: 0 },
		opencode_v2: { sessions: 0, entries: 0 },
	};
	if (!isRealFile(dbFile)) { return empty; }
	let dir = "";
	/** @type {import("node:sqlite").DatabaseSync | null} */
	let db = null;
	try {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-read-"));
		const snapshot = path.join(dir, "opencode.db");
		const source = new DatabaseSync(dbFile, { readOnly: true });
		try {
			await backup(source, snapshot);
		} finally {
			source.close();
		}
		db = new DatabaseSync(snapshot, { readOnly: true });
		const tables = new Set(
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all()
				.map((row) => String(asObject(row).name)),
		);
		if (tables.has("session_v2")) {
			return { ...empty, opencode_v2: readOpencodeV2(db, tables, sink) };
		}
		if (tables.has("session")) {
			return { ...empty, opencode_v1: readOpencodeV1(db, sink) };
		}
		sink.skip("opencode", dbFile, "not an OpenCode database (no session or session_v2 table)");
		return empty;
	} catch (error) {
		sink.skip("opencode", dbFile, `database unreadable: ${messageOf(error)}`);
		return empty;
	} finally {
		if (db !== null) { db.close(); }
		if (dir !== "") { fs.rmSync(dir, { recursive: true, force: true }); }
	}
}

/**
 * A regular directory, never a symlink: vibe refuses a linked store, and a sweep
 * that followed one would read a tree the harness would not open.
 * @param {string} candidate
 * @returns {boolean}
 */
function isRealDir(candidate) {
	try {
		return fs.lstatSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

/**
 * @param {string} candidate
 * @returns {boolean}
 */
function isRealFile(candidate) {
	try {
		return fs.lstatSync(candidate).isFile();
	} catch {
		return false;
	}
}

/**
 * @param {Buffer} value
 * @returns {string}
 */
function sha256Hex(value) {
	return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * A stored document is canonical JSON plus one trailing newline, and its digest
 * covers the bytes without that newline (docs/d167's layout table). The digest
 * is what a reader can check without re-deriving canonicality, and a mismatch is
 * a refusal: the store's own writer never emits one.
 * @param {string} file
 * @returns {{ bytes: Buffer, value: unknown }}
 */
function readDocument(file) {
	const bytes = fs.readFileSync(file);
	if (bytes.length === 0 || bytes.at(-1) !== 0x0a) {
		throw new Error(`${path.basename(file)} is not newline-terminated`);
	}
	const body = bytes.subarray(0, bytes.length - 1);
	return { bytes: body, value: JSON.parse(body.toString("utf8")) };
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function asObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? /** @type {Record<string, unknown>} */ (value)
		: {};
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function asArray(value) {
	return Array.isArray(value) ? value : [];
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function asNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asString(value) {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * One NDJSON target. Rows are appended as they are read: an entry can carry
 * 100 KB and a session thousands of them.
 */
class RowWriter {
	/**
	 * @param {string} file
	 */
	constructor(file) {
		this.fd = fs.openSync(file, "w");
	}

	/**
	 * @param {Record<string, unknown>} row
	 * @returns {void}
	 */
	write(row) {
		fs.writeSync(this.fd, `${JSON.stringify(row)}\n`);
	}

	/** @returns {void} */
	close() {
		fs.closeSync(this.fd);
	}
}

/** A writer for the report modes, which must leave no row behind. */
class NullWriter {
	/**
	 * @param {Record<string, unknown>} _row
	 * @returns {void}
	 */
	write(_row) {
		// A report run has no row sink: this is the absence of one, not a stub
		// waiting for a body.
	}

	/** @returns {void} */
	close() {
		// Nothing was opened.
	}
}

/** The collector a source writes through, so a skip cannot be lost silently. */
class Sink {
	/**
	 * @param {RowWriter | NullWriter} sessions
	 * @param {RowWriter | NullWriter} entries
	 */
	constructor(sessions, entries) {
		this.sessions = sessions;
		this.entries = entries;
		/** @type {Skip[]} */
		this.skipped = [];
		/** @type {Removable[]} */
		this.removable = [];
	}

	/**
	 * @param {Source} source
	 * @param {string} where
	 * @param {string} reason
	 * @returns {void}
	 */
	skip(source, where, reason) {
		this.skipped.push({ source, path: where, reason });
	}
}

/**
 * The working directory a metadata document records. The legacy `meta.json` and
 * the unified `runtime-state.json` carry it in different places, and the app
 * server's `meta.json` uses the legacy shape even in a unified store.
 * @param {Record<string, unknown>} meta
 * @returns {string | null}
 */
function cwdOf(meta) {
	const environment = asObject(meta.environment);
	return asString(environment.working_directory) ?? asString(meta.origin_directory);
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function sortedNames(dir) {
	try {
		return fs.readdirSync(dir).sort();
	} catch {
		return [];
	}
}

/**
 * Reads the legacy generation: one folder per session, `meta.json` for the
 * session and `messages.jsonl` for the entries. Vibe's own listing rules are
 * mirrored so the skip set matches the harness's (docs/d167): no metadata, no
 * log, no `session_id`, and an empty log only when the metadata records
 * `total_messages == 0`.
 * @param {string} saveDir
 * @param {Sink} sink
 * @returns {Counts}
 */
function readLegacy(saveDir, sink) {
	/** @type {Counts} */
	const counts = { sessions: 0, entries: 0 };
	for (const name of sortedNames(saveDir)) {
		if (!LEGACY_FOLDER.test(name)) { continue; }
		const folder = path.join(saveDir, name);
		if (!isRealDir(folder)) { continue; }
		const metaFile = path.join(folder, "meta.json");
		const logFile = path.join(folder, "messages.jsonl");
		if (!isRealFile(metaFile) || !isRealFile(logFile)) {
			sink.skip("vibe_legacy", folder, "meta.json and messages.jsonl are required");
			continue;
		}
		/** @type {Record<string, unknown>} */
		let meta;
		try {
			meta = asObject(JSON.parse(fs.readFileSync(metaFile, "utf8")));
		} catch (error) {
			sink.skip("vibe_legacy", folder, `metadata unreadable: ${messageOf(error)}`);
			continue;
		}
		const sessionId = asString(meta.session_id);
		if (sessionId === null) {
			sink.skip("vibe_legacy", folder, "metadata has no session_id");
			continue;
		}
		const logBytes = fs.readFileSync(logFile);
		if (logBytes.length === 0 && meta.total_messages !== 0) {
			sink.skip("vibe_legacy", folder, "empty log for a recorded non-empty session");
			continue;
		}
		/** @type {{ line: Record<string, unknown>, seq: number }[]} */
		const rows = [];
		let broken = "";
		const lines = logBytes.toString("utf8").split("\n");
		if (lines.at(-1) === "") { lines.pop(); }
		lines.forEach((line, index) => {
			if (broken || line.trim() === "") { return; }
			let parsed;
			try {
				parsed = JSON.parse(line);
			} catch {
				broken = `line ${String(index + 1)} is not JSON`;
				return;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				broken = `line ${String(index + 1)} is not an object`;
				return;
			}
			rows.push({
				line: /** @type {Record<string, unknown>} */ (parsed),
				seq: index + 1,
			});
		});
		if (broken) {
			// The harness refuses the whole log on one unreadable line
			// (`_parse_message_lines` answers null), so the rows stay unread
			// rather than landing a truncated transcript.
			sink.skip("vibe_legacy", folder, broken);
			continue;
		}
		sink.sessions.write({
			source: "vibe_legacy",
			kind: "session",
			session_id: sessionId,
			parent_session: asString(meta.parent_session_id),
			cwd: cwdOf(meta),
			started_at: asString(meta.start_time),
			payload: meta,
		});
		counts.sessions += 1;
		for (const row of rows) {
			sink.entries.write({
				source: "vibe_legacy",
				session_id: sessionId,
				id: asString(row.line.message_id),
				seq: row.seq,
				store: "legacy",
				payload: row.line,
			});
			counts.entries += 1;
		}
		const newest = Math.max(
			fs.statSync(metaFile).mtimeMs,
			fs.statSync(logFile).mtimeMs,
		);
		sink.removable.push({ path: folder, newest_ms: Math.trunc(newest) });
	}
	return counts;
}

/**
 * Reads one chunk run: the pool names each file by the digest of its
 * uncompressed bytes, and a chunk is either plain or gzip, so a store holding
 * both still reads. Chunks concatenate into the detached transcript.
 * @param {string} sessionRoot
 * @param {unknown} digests
 * @returns {unknown[]}
 */
function readChunks(sessionRoot, digests) {
	/** @type {unknown[]} */
	const items = [];
	for (const digest of asArray(digests)) {
		if (typeof digest !== "string") { throw new Error("chunk name is not a digest"); }
		const pool = path.join(sessionRoot, "chunks");
		const plain = path.join(pool, `${digest}.json`);
		const packed = path.join(pool, `${digest}.json.gz`);
		const file = isRealFile(plain) ? plain : packed;
		if (!isRealFile(file)) { throw new Error(`chunk ${digest} is missing`); }
		const stored = fs.readFileSync(file);
		const body = file.endsWith(".gz") ? zlib.gunzipSync(stored) : stored;
		const trimmed =
			body.length > 0 && body.at(-1) === 0x0a
				? body.subarray(0, body.length - 1)
				: body;
		if (sha256Hex(trimmed) !== digest) {
			throw new Error(`chunk ${digest} is corrupt`);
		}
		const parsed = JSON.parse(trimmed.toString("utf8"));
		if (!Array.isArray(parsed)) { throw new Error(`chunk ${digest} is not a run`); }
		items.push(...parsed);
	}
	return items;
}

/**
 * Applies one journal projection delta. `set_envelope` touches no entry, and
 * `set_history_entries` is the writer's own fallback for the advance a by-id
 * diff cannot rebuild — two entries may share an id.
 * @param {unknown[]} entries
 * @param {unknown} ops
 * @returns {void}
 */
function applyDelta(entries, ops) {
	for (const raw of asArray(ops)) {
		const op = asObject(raw);
		switch (op.op) {
			case "append_entry":
				entries.push(op.entry);
				break;
			case "replace_entry": {
				const at = entries.findIndex((item) => asObject(item).id === op.id);
				if (at >= 0) { entries[at] = op.entry; }
				break;
			}
			case "remove_entry": {
				const at = entries.findIndex((item) => asObject(item).id === op.id);
				if (at >= 0) { entries.splice(at, 1); }
				break;
			}
			case "set_history_entries":
				entries.length = 0;
				entries.push(...asArray(op.entries));
				break;
			default:
				break;
		}
	}
}

/**
 * The digest of a journal line. The writer hashes the record bytes without the
 * `record_sha256` field, so a line that fails this check is not the tail this
 * store wrote (docs/d167).
 * @param {Buffer} raw
 * @returns {string | null}
 */
function journalRecordDigest(raw) {
	const marker = Buffer.from(',"record_sha256":"', "utf8");
	const at = raw.lastIndexOf(marker);
	if (at < 0) { return null; }
	const start = at + marker.length;
	const end = start + 64;
	if (raw[end] !== 0x22) { return null; }
	const stored = raw.subarray(start, end).toString("ascii");
	const body = Buffer.concat([raw.subarray(0, at), raw.subarray(end + 1)]);
	return sha256Hex(body) === stored ? stored : null;
}

/**
 * Replays the recovery journal on top of the generation's history. An advance is
 * journalled as `projection_advanced` (the whole snapshot) or
 * `projection_delta` (the ops), and a relocation carries ops too. A partial
 * final line is the writer's open tail and is ignored, exactly as the store
 * ignores it.
 * @param {string} sessionRoot
 * @param {string} relativePath
 * @param {number} firstSequence
 * @param {unknown[]} entries
 * @returns {void}
 */
function replayJournal(sessionRoot, relativePath, firstSequence, entries) {
	const file = path.join(sessionRoot, relativePath);
	if (!isRealFile(file)) { return; }
	const lines = fs.readFileSync(file).toString("utf8").split("\n");
	// Split leaves an empty tail behind a terminating newline, and a
	// non-newline-terminated last line is the record being written right now.
	lines.pop();
	let expected = firstSequence;
	/** @type {string | null} */
	let previous = null;
	for (const line of lines) {
		if (line.trim() === "") { continue; }
		const digest = journalRecordDigest(Buffer.from(line, "utf8"));
		if (digest === null) { throw new Error("journal record digest mismatch"); }
		const record = asObject(JSON.parse(line));
		if (asNumber(record.sequence) !== expected) {
			throw new Error("journal sequence gap");
		}
		if (record.previous_record_sha256 !== previous) {
			throw new Error("journal digest chain mismatch");
		}
		previous = digest;
		expected += 1;
		const payload = asObject(record.payload);
		if (record.type === "projection_advanced") {
			const snapshot = asObject(payload.snapshot);
			const advanced = asArray(asObject(snapshot.history).entries);
			if (advanced.length > 0) {
				entries.length = 0;
				entries.push(...advanced);
			}
			continue;
		}
		if (record.type === "projection_delta" || record.type === "session_relocated") {
			applyDelta(entries, payload.delta);
		}
	}
}

/**
 * The unified generation's start: the first entry's `created_at`, which is the
 * only timestamp a store without the app server's `meta.json` carries.
 * @param {unknown[]} entries
 * @returns {string | null}
 */
function firstEntryTimestamp(entries) {
	for (const raw of entries) {
		const created = asNumber(asObject(raw).created_at);
		if (created !== null) { return new Date(created).toISOString(); }
	}
	return null;
}

/**
 * Reads one unified store. A refusal is the caller's skip, never a guess: the
 * pointer's minor bounds the readers it admits, and the manifest digest pins the
 * generation the pointer names.
 * @param {string} sessionRoot
 * @returns {{ sessionId: string, entries: unknown[], storedMetadata: Record<string, unknown> }}
 */
function readUnifiedSession(sessionRoot) {
	const sessionId = path.basename(sessionRoot);
	const pointer = asObject(readDocument(path.join(sessionRoot, "CURRENT")).value);
	if (asString(pointer.store_format) !== STORE_FORMAT) {
		throw new Error("unknown store format");
	}
	const minor = asNumber(pointer.store_format_minor);
	if (minor !== null && minor > READABLE_STORE_MINOR) {
		throw new Error(
			"store minor " +
				String(minor) +
				" needs a newer reader (this one reads " +
				String(READABLE_STORE_MINOR) +
				")",
		);
	}
	if (asString(pointer.session_id) !== sessionId) {
		throw new Error("CURRENT names another session");
	}
	const generation = asString(pointer.generation);
	if (generation === null || !GENERATION_NAME.test(generation)) {
		throw new Error("CURRENT names no generation");
	}
	const generationRoot = path.join(sessionRoot, "generations", generation);
	const manifest = readDocument(path.join(generationRoot, "manifest.json"));
	if (sha256Hex(manifest.bytes) !== asString(pointer.manifest_sha256)) {
		throw new Error("manifest digest mismatch");
	}
	const record = asObject(manifest.value);
	if (
		asString(record.session_id) !== sessionId ||
		record.generation !== generation ||
		record.snapshot_sequence !== pointer.snapshot_sequence
	) {
		throw new Error("CURRENT and manifest disagree");
	}
	const projection = asObject(record.projection_state);
	const projectionDoc = readDocument(
		path.join(generationRoot, String(projection.path)),
	);
	if (sha256Hex(projectionDoc.bytes) !== asString(projection.sha256)) {
		throw new Error("projection digest mismatch");
	}
	const history = asObject(asObject(asObject(projectionDoc.value).snapshot).history);
	const detached = projection.chunks;
	// A detached transcript leaves an EMPTY list behind, so the chunk list is the
	// only signal that the envelope's history is not the history.
	const entries =
		Array.isArray(detached) && detached.length > 0
			? readChunks(sessionRoot, detached)
			: asArray(history.entries).slice();
	const runtime = asObject(record.runtime_state);
	const runtimeDoc = readDocument(path.join(generationRoot, String(runtime.path)));
	if (sha256Hex(runtimeDoc.bytes) !== asString(runtime.sha256)) {
		throw new Error("runtime state digest mismatch");
	}
	const storedMetadata = asObject(asObject(runtimeDoc.value).session_metadata);
	const journal = asObject(record.recovery_journal_segment);
	const journalPath = asString(journal.path);
	const firstSequence = asNumber(journal.first_sequence);
	if (journalPath !== null && firstSequence !== null) {
		replayJournal(sessionRoot, journalPath, firstSequence, entries);
	}
	return { sessionId, entries, storedMetadata };
}

/**
 * The app server's `meta.json`, when it wrote one: a CLI-only session has
 * none, and the store's own runtime state is the fallback (docs/d167).
 * @param {string} sessionRoot
 * @returns {Record<string, unknown>}
 */
function appMetadata(sessionRoot) {
	const file = path.join(sessionRoot, "meta.json");
	if (!isRealFile(file)) { return {}; }
	try {
		return asObject(JSON.parse(fs.readFileSync(file, "utf8")));
	} catch {
		return {};
	}
}

/**
 * @param {string} saveDir
 * @param {Sink} sink
 * @returns {Counts}
 */
function readUnified(saveDir, sink) {
	/** @type {Counts} */
	const counts = { sessions: 0, entries: 0 };
	const unifiedRoot = path.join(saveDir, "unified");
	if (!isRealDir(unifiedRoot)) { return counts; }
	for (const name of sortedNames(unifiedRoot)) {
		const sessionRoot = path.join(unifiedRoot, name);
		if (!isRealDir(sessionRoot)) { continue; }
		/** @type {{ sessionId: string, entries: unknown[], storedMetadata: Record<string, unknown> }} */
		let store;
		try {
			store = readUnifiedSession(sessionRoot);
		} catch (error) {
			sink.skip("vibe_unified", sessionRoot, messageOf(error));
			continue;
		}
		const meta = appMetadata(sessionRoot);
		sink.sessions.write({
			source: "vibe_unified",
			kind: "session",
			session_id: store.sessionId,
			parent_session:
				asString(meta.parent_session_id) ??
				asString(store.storedMetadata.parent_session_id),
			cwd:
				cwdOf(meta) ??
				asString(store.storedMetadata.cwd) ??
				asString(store.storedMetadata.origin_cwd),
			started_at: asString(meta.start_time) ?? firstEntryTimestamp(store.entries),
			payload: meta,
		});
		counts.sessions += 1;
		// Entry ids repeat in the store (the subagent catch-up appends an
		// identical user message twice) and the warehouse key is
		// (source, session_id, id): the ordinal keeps the second copy instead of
		// letting ON CONFLICT DO NOTHING drop it silently.
		/** @type {Map<string, number>} */
		const seen = new Map();
		for (const raw of store.entries) {
			const entry = asObject(raw);
			const entryId = asString(entry.id);
			const created = asNumber(entry.created_at);
			const ordinal = entryId === null ? 0 : (seen.get(entryId) ?? 0);
			if (entryId !== null) { seen.set(entryId, ordinal + 1); }
			sink.entries.write({
				source: "vibe_unified",
				session_id: store.sessionId,
				id:
					entryId === null
						? null
						: ordinal === 0
							? entryId
							: `${entryId}#${String(ordinal)}`,
				seq: asNumber(entry.index),
				ts: created === null ? null : new Date(created).toISOString(),
				rev: asNumber(entry.updated_at),
				store: "unified",
				payload: entry,
			});
			counts.entries += 1;
		}
	}
	return counts;
}

/**
 * @param {string[]} argv
 * @returns {{ vibeDir: string, opencodeDb: string, out: string, dry: boolean, printRoots: boolean }}
 */
function parseArgs(argv) {
	const options = { vibeDir: "", opencodeDb: "", out: "", dry: false, printRoots: false };
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index];
		if (flag === "-h" || flag === "--help") {
			process.stdout.write(USAGE);
			process.exit(0);
		}
		if (flag === "--dry") {
			options.dry = true;
			continue;
		}
		if (flag === "--print-roots") {
			options.printRoots = true;
			continue;
		}
		if (flag === "--vibe-dir" || flag === "--opencode-db" || flag === "--out") {
			const value = argv[index + 1];
			if (value === undefined) { die(64, `${flag} needs a value`); }
			if (flag === "--vibe-dir") { options.vibeDir = value; }
			else if (flag === "--opencode-db") { options.opencodeDb = value; }
			else { options.out = value; }
			index += 1;
			continue;
		}
		die(64, `unknown flag: ${String(flag)}`);
	}
	return options;
}

/** @returns {Promise<void>} */
async function main() {
	const options = parseArgs(process.argv.slice(2));
	const roots = resolveSaveDir(options.vibeDir);
	const opencodeDb = resolveOpencodeDb(options.opencodeDb);
	if (options.printRoots) {
		process.stdout.write(
			"vibe_home=" +
				roots.home +
				"\nvibe_save_dir=" +
				roots.saveDir +
				"\nvibe_present=" +
				(isRealDir(roots.saveDir) ? "1" : "0") +
				"\nopencode_db=" +
				opencodeDb +
				"\nopencode_present=" +
				(isRealFile(opencodeDb) ? "1" : "0") +
				"\n",
		);
		return;
	}
	const report = options.dry || options.out === "";
	if (!report) { fs.mkdirSync(options.out, { recursive: true }); }
	const sink = report
		? new Sink(new NullWriter(), new NullWriter())
		: new Sink(
				new RowWriter(path.join(options.out, "sessions.ndjson")),
				new RowWriter(path.join(options.out, "entries.ndjson")),
			);
	const legacy = readLegacy(roots.saveDir, sink);
	const unified = readUnified(roots.saveDir, sink);
	const opencode = await readOpencode(opencodeDb, sink);
	const summary = {
		vibe_save_dir: roots.saveDir,
		opencode_db: opencodeDb,
		sources: {
			vibe_legacy: { sessions: legacy.sessions, entries: legacy.entries },
			vibe_unified: { sessions: unified.sessions, entries: unified.entries },
			opencode_v1: opencode.opencode_v1,
			opencode_v2: opencode.opencode_v2,
		},
		skipped: sink.skipped,
	};
	if (report) {
		// A report run writes nothing and needs no directory: the counts are the
		// whole answer.
		process.stdout.write(`${JSON.stringify(summary)}\n`);
		return;
	}
	sink.sessions.close();
	sink.entries.close();
	fs.writeFileSync(
		path.join(options.out, "summary.json"),
		`${JSON.stringify(summary)}\n`,
	);
	fs.writeFileSync(
		path.join(options.out, "removable"),
		sink.removable
			.map((item) => `${String(item.newest_ms)}\t${item.path}\n`)
			.join(""),
	);
	for (const skip of sink.skipped) {
		process.stderr.write(
			`harness-read: skipping ${skip.path} (${skip.reason})\n`,
		);
	}
	const sessions =
		legacy.sessions + unified.sessions +
		opencode.opencode_v1.sessions + opencode.opencode_v2.sessions;
	const entries =
		legacy.entries + unified.entries +
		opencode.opencode_v1.entries + opencode.opencode_v2.entries;
	// Silent on a host with no harness data: the sweep calls this module on every
	// run, and a host without ~/.vibe or an OpenCode database is the common case,
	// not a finding.
	if (sessions + sink.skipped.length > 0) {
		process.stderr.write(
			"harness-read: " + String(sessions) + " session(s), " +
				String(entries) + " entry(ies)\n",
		);
	}
}

main().catch((error) => {
	process.stderr.write(`harness-read: ${messageOf(error)}\n`);
	process.exit(1);
});
