/**
 * @fileoverview cold-export tests — the backup covers both datasets by
 * default, every parquet reads back to the manifest, empty tables are allowed,
 * a failure publishes nothing, and <out>/current only moves after a success
 * (docs/d275/d288). Needs a real duckdb; skips loudly without one.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const unit = dirname(fileURLToPath(import.meta.url));
const script = join(unit, "cold-export.mjs");
const probe = spawnSync("duckdb", ["--version"], { stdio: "ignore" });
const duckdbBin = process.env.DUCKDB_BIN || (probe.status === 0 ? "duckdb" : "");

test("cold-export", { skip: duckdbBin === "" ? "no duckdb on PATH to run it" : false }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "cold-export-test-"));
  try {
    const real = join(tmp, "real");
    mkdirSync(join(real, "bin"), { recursive: true });
    const stub = join(real, "bin", "duckdb");
    writeFileSync(
      stub,
      `#!/bin/sh
sql=\${3:-}
sql=$(printf '%s' "$sql" | sed -e 's/INSTALL motherduck; LOAD motherduck;//g' \\
  -e "s|ATTACH 'md:[A-Za-z0-9_]*' AS mdw;|ATTACH '$LOCALDB' AS mdw;|g")
exec "$DUCKDB_BIN" -json -c "$sql"
`,
    );
    chmodSync(stub, 0o755);

    const fixture = spawnSync(duckdbBin, ["-c", `
ATTACH '${real}/wh.db' AS mdw;
CREATE SCHEMA mdw.pi;
CREATE SCHEMA mdw.harness;
CREATE SCHEMA mdw.atuin;
CREATE TABLE mdw.pi.session(session_id VARCHAR);
CREATE TABLE mdw.pi.entry(session_id VARCHAR, id VARCHAR, ts TIMESTAMP, payload JSON, row_hash VARCHAR);
CREATE TABLE mdw.harness.session(source VARCHAR, session_id VARCHAR);
CREATE TABLE mdw.harness.entry(source VARCHAR, session_id VARCHAR, ts TIMESTAMP, id VARCHAR);
CREATE TABLE mdw.main.history(session VARCHAR, timestamp BIGINT, id VARCHAR, command VARCHAR);
CREATE TABLE mdw.atuin.history(id VARCHAR, timestamp TIMESTAMP, command VARCHAR, payload JSON, row_hash VARCHAR);
INSERT INTO mdw.pi.entry
SELECT 'sess-' || (i/50), 'e' || i, TIMESTAMP '2026-01-01 00:00:00' + INTERVAL (i) SECOND,
       json_object('id','e'||i,'message',json_object('text',repeat('sample ', 40))), md5(i::VARCHAR)
FROM range(0, 500) t(i);
INSERT INTO mdw.main.history VALUES
  ('atuin-s1', 1000, 'h1', 'ls'),
  ('atuin-s1', 1001, 'h2', 'pwd'),
  ('atuin-s2', 1002, 'h3', 'cd /tmp');
INSERT INTO mdw.atuin.history VALUES
  ('h1', TIMESTAMP '2026-01-01 00:00:00', 'ls', json_object('id','h1'), md5('h1')),
  ('h2', TIMESTAMP '2026-01-01 00:00:01', 'pwd', json_object('id','h2'), md5('h2'));`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(fixture.status, 0, fixture.stderr);

    /** @param {string[]} args @param {Record<string,string>} [extraEnv] */
    const exportIt = (args, extraEnv = {}) => spawnSync(
      process.execPath,
      [script, "--out", join(real, "out"), ...args],
      {
        encoding: "utf8",
        env: {
          PATH: `${join(real, "bin")}:${process.env.PATH || ""}`,
          HOME: join(tmp, "nohome"),
          LOCALDB: join(real, "wh.db"),
          DUCKDB_BIN: duckdbBin,
          motherduck_token: "stub",
          ...extraEnv,
        },
      },
    );

    const first = exportIt([]);
    assert.equal(first.status, 0, first.stderr);
    const snapshot = first.stdout.trim().split("\n")[0] ?? "";
    assert.ok(snapshot !== "", "a snapshot path is printed");
    assert.ok(existsSync(snapshot), "a snapshot directory is published");
    const manifestPath = join(snapshot, "manifest.json");
    assert.ok(existsSync(manifestPath), "the manifest is inside the snapshot");
    /** @type {any} */
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.deepEqual(manifest.sources, ["md:agent", "md:atuin"]);
    assert.ok(existsSync(join(snapshot, "agent/pi.entry.parquet")));
    assert.ok(existsSync(join(snapshot, "atuin/main.history.parquet")));
    assert.ok(existsSync(join(snapshot, "agent/atuin.history.parquet")));
    assert.equal(manifest.tables["atuin.main.history"].source, "md:atuin");
    assert.equal(manifest.tables["atuin.main.history"].file, "atuin/main.history.parquet");
    assert.equal(manifest.tables["atuin.main.history"].rows, 3);
    assert.equal(manifest.tables["agent.atuin.history"].rows, 2);
    assert.equal(manifest.tables["agent.pi.entry"].rows, 500);
    assert.equal(manifest.tables["agent.pi.session"].rows, 0);
    const entryFile = join(snapshot, "agent/pi.entry.parquet");
    assert.equal(manifest.tables["agent.pi.entry"].bytes, statSync(entryFile).size);
    assert.equal(
      manifest.tables["agent.pi.entry"].sha256,
      createHash("sha256").update(readFileSync(entryFile)).digest("hex"),
    );
    const parquetCount = spawnSync(
      duckdbBin,
      ["-json", "-c", `SELECT count(*) AS n FROM read_parquet('${join(snapshot, "atuin/main.history.parquet")}');`],
      { encoding: "utf8" },
    );
    assert.equal(parquetCount.status, 0, parquetCount.stderr);
    assert.equal(JSON.parse(parquetCount.stdout)[0].n, 3);

    const current = join(real, "out/current");
    assert.equal(readlinkSync(current), snapshot.slice(snapshot.lastIndexOf("/") + 1));
    assert.ok(existsSync(join(current, "atuin/main.history.parquet")));

    const beforeCurrent = readlinkSync(current);
    const beforeSnapshots = spawnSync("find", [join(real, "out"), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", "snapshot-*"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
    const failure = exportIt(["--db", "agent", "--table", "pi.entry", "--table", "missing.table"]);
    assert.equal(failure.status, 1);
    assert.equal(readlinkSync(current), beforeCurrent);
    const afterSnapshots = spawnSync("find", [join(real, "out"), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", "snapshot-*"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
    assert.equal(afterSnapshots, beforeSnapshots);
    const stagingLeft = spawnSync("find", [join(real, "out"), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", ".staging-*"], { encoding: "utf8" }).stdout.trim();
    assert.equal(stagingLeft, "");

    const dry = exportIt(["--dry"]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /agent\.pi\.entry rows=500/);
    assert.match(dry.stdout, /atuin\.main\.history rows=3/);
    assert.match(dry.stdout, /agent\.atuin\.history rows=2/);
    assert.equal(readlinkSync(current), beforeCurrent);

    const narrowed = exportIt(["--dataset", "atuin"]);
    assert.equal(narrowed.status, 0, narrowed.stderr);
    const narrowedSnapshot = narrowed.stdout.trim().split("\n")[0] ?? "";
    assert.ok(narrowedSnapshot !== "");
    const narrowedManifest = JSON.parse(readFileSync(join(narrowedSnapshot, "manifest.json"), "utf8"));
    assert.deepEqual(narrowedManifest.sources, ["md:atuin"]);
    assert.equal(narrowedManifest.tables["agent.pi.entry"], undefined);
    assert.equal(readlinkSync(current), narrowedSnapshot.slice(narrowedSnapshot.lastIndexOf("/") + 1));

    const explicit = exportIt(["--db", "agent", "--table", "pi.entry"]);
    assert.equal(explicit.status, 0, explicit.stderr);
    const explicitSnapshot = explicit.stdout.trim().split("\n")[0] ?? "";
    assert.ok(explicitSnapshot !== "");
    const explicitManifest = JSON.parse(readFileSync(join(explicitSnapshot, "manifest.json"), "utf8"));
    assert.deepEqual(explicitManifest.sources, ["md:agent"]);
    assert.equal(explicitManifest.tables["agent.pi.entry"].rows, 500);

    const noToken = spawnSync(process.execPath, [script, "--out", join(real, "out2")], {
      encoding: "utf8",
      env: {
        PATH: `${join(real, "bin")}:${process.env.PATH || ""}`,
        HOME: join(tmp, "nohome"),
        LOCALDB: join(real, "wh.db"),
      },
    });
    assert.equal(noToken.status, 1);
    assert.equal(existsSync(join(real, "out2")), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
