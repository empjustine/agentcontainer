/**
 * @fileoverview git-migrate-to-bare.test.mjs — the legacy converter's
 * root/dest containment guard (docs/d044). A dest nested under root would put a
 * second mirror farm inside the discovery walk; the guard must reject both
 * directions, not only the one that contains root.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UNIT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(UNIT_DIR, "migrate-to-bare.mjs");

/**
 * @param {string[]} args
 * @returns {{ status: number|null, stdout: string, stderr: string }}
 */
function run(args) {
  const res = spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: "utf8",
    env: { ...process.env },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/**
 * @param {string} root
 * @param {string} dest
 * @returns {{ status: number|null, stdout: string, stderr: string }}
 */
function migrate(root, dest) {
  return run(["--root", root, "--dest", dest]);
}

test("rejects every root/dest overlap direction", () => {
  const base = mkdtempSync(join(tmpdir(), "migrate-to-bare-"));
  const root = join(base, "references");
  mkdirSync(root);
  try {
    for (const dest of [root, base, join(root, "mirrors")]) {
      const res = migrate(root, dest);
      assert.equal(res.status, 1, `dest ${dest} must be refused`);
      assert.match(
        res.stderr,
        /--dest must not overlap --root/,
        `dest ${dest} must name the overlap contract`,
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("allows a separate mirror root", () => {
  const base = mkdtempSync(join(tmpdir(), "migrate-to-bare-"));
  const root = join(base, "references");
  mkdirSync(root);
  const dest = join(base, "mirrors");
  try {
    const res = migrate(root, dest);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
