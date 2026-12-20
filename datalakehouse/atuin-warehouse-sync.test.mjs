/**
 * @fileoverview atuin source-resolution tests — pure path logic mirroring
 * atuin's precedence; no token, no duckdb, no network.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const unit = dirname(fileURLToPath(import.meta.url));
const script = join(unit, "atuin-warehouse-sync.mjs");

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "atuin-resolve-"));
  /** @param {string[]} args @param {Record<string,string>} [env] @param {string} [cwd] */
  const run = (args, env = {}, cwd = process.cwd()) => spawnSync(
    process.execPath,
    [script, ...args],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH || "", ...env },
    },
  );
  return { tmp, run };
}

test("source resolution mirrors atuin precedence", () => {
  const { tmp, run } = setup();
  try {
    // 1 explicit file beats the cwd copy
    mkdirSync(join(tmp, "cwd1"));
    writeFileSync(join(tmp, "cwd1/history.db"), "");
    const direct = join(tmp, "direct.db");
    writeFileSync(direct, "");
    let res = run(["--print-source", direct], { HOME: join(tmp, "nohome") }, join(tmp, "cwd1"));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), direct);

    // 2 explicit directory appends history.db
    mkdirSync(join(tmp, "adir"));
    writeFileSync(join(tmp, "adir/history.db"), "");
    res = run(["--print-source", join(tmp, "adir")], { HOME: join(tmp, "nohome") });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), join(tmp, "adir/history.db"));

    // 3 explicit missing path exits 66 with no fallback
    res = run(["--print-source", join(tmp, "missing.db")], { HOME: join(tmp, "nohome") }, join(tmp, "cwd1"));
    assert.equal(res.status, 66);
    assert.match(res.stderr, /not a file|no history\.db found/);

    // 4 cwd copy first, then atuin dir
    mkdirSync(join(tmp, "cwd4"));
    writeFileSync(join(tmp, "cwd4/history.db"), "");
    mkdirSync(join(tmp, "h4/.local/share/atuin"), { recursive: true });
    writeFileSync(join(tmp, "h4/.local/share/atuin/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h4") }, join(tmp, "cwd4"));
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split("\n"), [
      join(tmp, "cwd4/history.db"),
      join(tmp, "h4/.local/share/atuin/history.db"),
    ]);

    // 5 ATUIN_HOME/data
    mkdirSync(join(tmp, "ah5/data"), { recursive: true });
    writeFileSync(join(tmp, "ah5/data/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h5"), ATUIN_HOME: join(tmp, "ah5") });
    assert.equal(res.stdout.trim(), join(tmp, "ah5/data/history.db"));

    // 6 XDG_DATA_HOME/atuin
    mkdirSync(join(tmp, "h6"));
    mkdirSync(join(tmp, "xdg6/atuin"), { recursive: true });
    writeFileSync(join(tmp, "xdg6/atuin/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h6"), XDG_DATA_HOME: join(tmp, "xdg6") });
    assert.equal(res.stdout.trim(), join(tmp, "xdg6/atuin/history.db"));

    // 7 default legacy
    mkdirSync(join(tmp, "h7/.local/share/atuin"), { recursive: true });
    writeFileSync(join(tmp, "h7/.local/share/atuin/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h7") });
    assert.equal(res.stdout.trim(), join(tmp, "h7/.local/share/atuin/history.db"));

    // 8 both standard dirs: new-style first, both read
    mkdirSync(join(tmp, "h8/.atuin/data"), { recursive: true });
    mkdirSync(join(tmp, "h8/.local/share/atuin"), { recursive: true });
    writeFileSync(join(tmp, "h8/.atuin/data/history.db"), "");
    writeFileSync(join(tmp, "h8/.local/share/atuin/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h8") });
    assert.deepEqual(res.stdout.trim().split("\n"), [
      join(tmp, "h8/.atuin/data/history.db"),
      join(tmp, "h8/.local/share/atuin/history.db"),
    ]);

    // 9 config db_path
    mkdirSync(join(tmp, "cfg9"));
    mkdirSync(join(tmp, "custom"));
    writeFileSync(join(tmp, "custom/h.db"), "");
    writeFileSync(join(tmp, "cfg9/config.toml"), `db_path = "${join(tmp, "custom/h.db")}"\n`);
    res = run(["--print-source"], { HOME: join(tmp, "h9"), ATUIN_CONFIG_DIR: join(tmp, "cfg9") });
    assert.equal(res.stdout.trim(), join(tmp, "custom/h.db"));

    // 10 config data_dir
    mkdirSync(join(tmp, "cfg10"));
    mkdirSync(join(tmp, "dd10"));
    writeFileSync(join(tmp, "dd10/history.db"), "");
    writeFileSync(join(tmp, "cfg10/config.toml"), `data_dir = "${join(tmp, "dd10")}"\n`);
    res = run(["--print-source"], { HOME: join(tmp, "h10"), ATUIN_CONFIG_DIR: join(tmp, "cfg10") });
    assert.equal(res.stdout.trim(), join(tmp, "dd10/history.db"));

    // 11 keyless config falls through
    mkdirSync(join(tmp, "cfg11"));
    mkdirSync(join(tmp, "ah11/data"), { recursive: true });
    writeFileSync(join(tmp, "ah11/data/history.db"), "");
    writeFileSync(join(tmp, "cfg11/config.toml"), "# nothing\n");
    res = run(["--print-source"], {
      HOME: join(tmp, "h11"),
      ATUIN_CONFIG_DIR: join(tmp, "cfg11"),
      ATUIN_HOME: join(tmp, "ah11"),
    });
    assert.equal(res.stdout.trim(), join(tmp, "ah11/data/history.db"));

    // 12 stale ATUIN_HOME falls through to legacy
    mkdirSync(join(tmp, "ah12"));
    mkdirSync(join(tmp, "h12/.local/share/atuin"), { recursive: true });
    writeFileSync(join(tmp, "h12/.local/share/atuin/history.db"), "");
    res = run(["--print-source"], { HOME: join(tmp, "h12"), ATUIN_HOME: join(tmp, "ah12") });
    assert.equal(res.stdout.trim(), join(tmp, "h12/.local/share/atuin/history.db"));

    // 13 nothing anywhere exits 66 with tried paths
    mkdirSync(join(tmp, "h13"));
    res = run(["--print-source"], { HOME: join(tmp, "h13") }, join(tmp, "h13"));
    assert.equal(res.status, 66);
    assert.match(res.stderr, /tried:/);

    // 14 unknown flag exits 64
    res = run(["--frobnicate"], { HOME: join(tmp, "nohome") });
    assert.equal(res.status, 64);

    // 15 one file spelled two ways collapses on the physical dir
    mkdirSync(join(tmp, "real15/.local/share/atuin"), { recursive: true });
    writeFileSync(join(tmp, "real15/.local/share/atuin/history.db"), "");
    symlinkSync(join(tmp, "real15"), join(tmp, "link15"));
    res = run(["--print-source"], { HOME: join(tmp, "link15") }, join(tmp, "real15/.local/share/atuin"));
    assert.deepEqual(res.stdout.trim().split("\n"), [join(tmp, "real15/.local/share/atuin/history.db")]);

    // 16 multiple explicit paths kept
    res = run(["--print-source", direct, join(tmp, "adir")], { HOME: join(tmp, "nohome") });
    assert.deepEqual(res.stdout.trim().split("\n"), [direct, join(tmp, "adir/history.db")]);

    // 17 one missing among explicit still fails
    res = run(["--print-source", direct, join(tmp, "missing2.db")], { HOME: join(tmp, "nohome") });
    assert.equal(res.status, 66);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
