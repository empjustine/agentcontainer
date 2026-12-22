/**
 * @fileoverview git-migrate-to-bare.test.mjs — the legacy converter's
 * root/dest containment guard (docs/d044). A dest nested under root would put a
 * second mirror farm inside the discovery walk; the guard must reject both
 * directions, not only the one that contains root.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UNIT_DIR = dirname(fileURLToPath(import.meta.url));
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

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string} stdout, trimmed
 */
function git(args, cwd) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

test("an unmerged remote-tracking branch survives conversion and --delete-originals", () => {
  const base = mkdtempSync(join(tmpdir(), "migrate-refs-"));
  const root = join(base, "references");
  const dest = join(base, "mirrors");
  const upstream = join(base, "upstream.git");
  mkdirSync(root, { recursive: true });
  try {
    // An upstream with one commit on main, HEAD attached so clones check it
    // out as a local branch.
    execFileSync("git", ["init", "-q", "--bare", upstream]);
    const seed = join(base, "seed");
    execFileSync("git", ["clone", "-q", upstream, seed]);
    writeFileSync(join(seed, "f"), "one\n");
    git(["add", "f"], seed);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one"], seed);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], seed);
    execFileSync("git", ["-C", upstream, "symbolic-ref", "HEAD", "refs/heads/main"]);

    // The reference clone: main, plus a branch whose commits NO head or tag
    // reaches — it lives only as refs/remotes/origin/feature.
    const clone = join(root, "myrepo");
    execFileSync("git", ["clone", "-q", upstream, clone]);
    git(["checkout", "-q", "-b", "feature"], clone);
    writeFileSync(join(clone, "g"), "two\n");
    git(["add", "g"], clone);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "two"], clone);
    const featureSha = git(["rev-parse", "HEAD"], clone);
    git(["update-ref", "refs/remotes/origin/feature", featureSha], clone);
    git(["update-ref", "-d", "refs/heads/feature"], clone);
    git(["checkout", "-q", "main"], clone);

    const res = run(["--root", root, "--dest", dest, "--delete-originals"]);
    assert.equal(res.status, 0, res.stderr);
    const mirror = join(dest, "myrepo.git");
    assert.ok(!existsSync(clone), "the original goes only once every ref is represented");

    // The reachable duplicate (origin/main) is dropped; the ref heads/tags do
    // not reach (origin/feature) is KEPT — dropping it would strand the
    // feature commits once the source is gone.
    const remoteRefs = git(["for-each-ref", "--format=%(refname)", "refs/remotes"], mirror);
    assert.ok(remoteRefs.includes("refs/remotes/origin/feature"), remoteRefs);
    assert.ok(!remoteRefs.includes("refs/remotes/origin/main"), remoteRefs);
    assert.ok(
      git(["rev-list", "--all"], mirror).split("\n").includes(featureSha),
      "the kept ref must still name the feature commit in the mirror",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
