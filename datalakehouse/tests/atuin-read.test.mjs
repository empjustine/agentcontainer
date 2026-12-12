import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { historyRecords, parseCursor, readHistory } from "../atuin-read.mjs";

/**
 * @returns {string}
 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "atuin-read-"));
  const path = join(dir, "history.db");
  const db = new DatabaseSync(path);
  db.exec(
    "create table history(id text primary key, timestamp integer, duration integer, command text)",
  );
  db.prepare("insert into history values(?,?,?,?)").run(
    "entry-a",
    1712345678901000000n,
    5_000_000_000n,
    "ls",
  );
  db.close();
  return path;
}

test("a history row keeps the exact timestamp and a JSON-safe duration", () => {
  const path = fixture();
  try {
    const rows = readHistory(path);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row);
    assert.equal(row.id, "entry-a");
    assert.equal(row.timestamp, "1712345678901000000");
    assert.equal(row.duration, 5_000_000_000);
    assert.equal(row.command, "ls");
  } finally {
    rmSync(path, { force: true });
    rmSync(join(path, ".."), { recursive: true, force: true });
  }
});

test("the producer envelope names the source, kind and key", () => {
  const path = fixture();
  try {
    const records = historyRecords(path);
    assert.deepEqual(
      records.map((record) => ({
        schema: record.schema,
        source: record.source,
        kind: record.kind,
        key: record.key,
        ts: record.ts,
      })),
      [
        {
          schema: 1,
          source: "atuin",
          kind: "history",
          key: "entry-a",
          ts: "1712345678901000000",
        },
      ],
    );
    const record = records[0];
    assert.ok(record);
    assert.equal(/** @type {any} */ (record.payload).command, "ls");
  } finally {
    rmSync(path, { force: true });
    rmSync(join(path, ".."), { recursive: true, force: true });
  }
});

test("a missing history table names the source file", () => {
  const dir = mkdtempSync(join(tmpdir(), "atuin-read-"));
  const path = join(dir, "empty.db");
  const db = new DatabaseSync(path);
  db.close();
  try {
    assert.throws(() => readHistory(path), new RegExp(`cannot read ${path}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cursor selects only the rows after it", () => {
  const dir = mkdtempSync(join(tmpdir(), "atuin-read-"));
  const path = join(dir, "history.db");
  const db = new DatabaseSync(path);
  db.exec("create table history(id text primary key, timestamp integer)");
  db.prepare("insert into history values(?,?)").run("a", 100n);
  db.prepare("insert into history values(?,?)").run("b", 200n);
  db.prepare("insert into history values(?,?)").run("c", 200n);
  db.close();
  try {
    assert.deepEqual(
      readHistory(path, { timestamp: "100", id: "a" }).map((row) => row.id),
      ["b", "c"],
    );
    assert.deepEqual(
      readHistory(path, { timestamp: "200", id: "b" }).map((row) => row.id),
      ["c"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an invalid cursor falls back to a full read", () => {
  assert.equal(parseCursor("not json"), null);
  assert.equal(parseCursor('{"timestamp":"one","id":"a"}'), null);
  assert.deepEqual(parseCursor('{"timestamp":"100","id":"a"}'), {
    timestamp: "100",
    id: "a",
  });
});
