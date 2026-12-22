/**
 * @fileoverview migrate-to-bare.mjs — mass-convert non-bare reference clones
 * into bare mirrors. The reference farm at `~/Downloads/references` is/was
 * ~776 full clones: each carries a checked-out working tree, which is most of
 * its disk AND essentially all of its file count (1.66M files → ~39 s of
 * podman `z,U` relabel on every container launch). A bare mirror keeps the
 * exact same history/refs in a handful of packfiles and answers every
 * history/pickaxe question without a checkout. Rationale: non-bare-issues.md.
 *
 * DEPRECATED (2026-11-29). Acquisition is forge-mirror.mjs, which clones bare
 * from the start ('clone --mirror'), so this tool's input — a legacy non-bare
 * farm — only shrinks. It stays runnable for the checkouts that are still full
 * clones, and it is not to be extended: a new acquisition need, URL shape or
 * layout belongs in forge-mirror.mjs, and a mirror's freshness belongs to
 * maintain-mirrors.mjs.
 *
 * Mirrors land in a SEPARATE root (`--dest`, default `<root>-bare`), not as
 * siblings of the clones. Some reference "owners" are themselves repos that
 * wrap further clones (github/duckdb contains the duckdb/* repos), so a
 * sibling mirror would sit inside another clone's working tree and be deleted
 * with it. The parallel root also makes the farm directly mountable/servable
 * and `--delete-originals` safe.
 *
 * Conversion is IN-PLACE by default and needs no network: it clones the
 * existing `.git` into the mirror root (hardlinking objects across the same
 * filesystem, so it is fast and nearly space-free), then re-points `origin`
 * at the real upstream captured from the old clone. `--redownload` forces a
 * fresh `--mirror` clone from upstream instead. Shallow clones
 * (`.git/shallow`) are ALWAYS re-downloaded — a mirror of a shallow clone is
 * still shallow, which defeats the deep pickaxe this migration exists to
 * enable. Submodules are not mirrored (a submodule's `.git` is a file, not a
 * directory, so discovery ignores it); re-download restores the superproject
 * refs but not submodule objects.
 *
 * Originals are KEPT by default: shrinking disk is a separate, deliberate
 * step (`--delete-originals`), and it can only fire after the conversion's
 * own `git fsck --connectivity-only` passed AND every ref the source names is
 * still represented in the mirror — same ref at the same tip, or a tip its
 * refs still reach. The clone being deleted is the only working copy
 * (docs/d044). Every conversion is fsck'd regardless, so "did it convert?" is
 * answered by the run itself rather than by remembering to pass a verifier
 * flag (docs/d060).
 *
 * CAVEAT on prune alignment: a mirror's refspec is `+refs/*:refs/*`, so the
 * later `maintain-mirrors.mjs` run treats upstream as the source of truth and
 * DELETES refs upstream no longer has — including a local-only branch that
 * happened to live in a reference clone. This farm is read-only reference
 * material, so that is the intended "exact replica" semantics; do not run it
 * against clones holding un-pushed work.
 *
 * Usage:
 *   ./git/migrate.sh [--root DIR] [--dest DIR] [--jobs N] [--max-depth N]
 *                    [--redownload] [--delete-originals] [--force]
 *
 *   --root DIR            reference root (default $REFERENCES_ROOT else
 *                         ~/Downloads/references)
 *   --dest DIR            bare-mirror root (default $REFERENCES_MIRRORS else
 *                         <root>-bare)
 *   --jobs N              parallel conversions (default 4)
 *   --max-depth N         discovery depth bound (default 5)
 *   --redownload          clone --mirror from the real upstream (network)
 *   --delete-originals    rm -rf each source clone after a successful convert
 *   --force               replace an existing mirror target
 *   --only GLOB           convert only clones whose relative path matches
 *                         (repeatable)
 *   --exclude GLOB        skip clones whose relative path matches (repeatable)
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { parseFlags, runEntry } from "./lib/cli.mjs";
import {
  DEFAULT_DEST,
  DEFAULT_MAX_DEPTH,
  DEFAULT_ROOT,
  filterByGlobs,
  findCloneRoots,
  git,
  logInfo,
  logWarn,
  originUrl,
  pool,
  requireReadableRoot,
  setLogTool,
} from "./lib/git-core.mjs";

setLogTool("git/migrate-to-bare");

/**
 * @typedef {object} Options
 * @property {string} root
 * @property {string} dest
 * @property {number} jobs
 * @property {number} maxDepth
 * @property {boolean} redownload
 * @property {boolean} deleteOriginals
 * @property {boolean} force
 * @property {string[]} only
 * @property {string[]} exclude
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  const { values: v, help } = parseFlags(argv, {
    root: { default: DEFAULT_ROOT },
    dest: { default: DEFAULT_DEST },
    jobs: { kind: "number", default: 4 },
    "max-depth": { kind: "number", default: DEFAULT_MAX_DEPTH },
    redownload: { kind: "bool" },
    "delete-originals": { kind: "bool" },
    force: { kind: "bool" },
    only: { kind: "list" },
    exclude: { kind: "list" },
  });
  /** @type {Options} */
  return {
    root: v.root,
    dest: v.dest,
    jobs: v.jobs,
    maxDepth: v["max-depth"],
    redownload: v.redownload,
    deleteOriginals: v["delete-originals"],
    force: v.force,
    only: v.only,
    exclude: v.exclude,
    help,
  };
}

/**
 * Remove the remote-tracking refs a `--local` mirror inherits from its source
 * clone (`refs/remotes/origin/*`) — the duplicates whose commits the heads and
 * tags still reach. A mirror's truth is `refs/heads` + `refs/tags`; leaving the
 * duplicates would make the next pruned fetch churn them.
 *
 * The reachability half is the load-bearing one: a remote-tracking ref can be
 * the ONLY ref a branch's commits have (an unmerged branch that was never
 * pushed back), and dropping it would strand those commits as unreachable
 * objects while `--delete-originals` removes the source that still names them.
 * Such refs are kept, and said so in the log. Every step fails safe: a
 * listing, reachability or deletion that fails leaves the ref in place.
 * @param {string} repo
 * @returns {Promise<number>} refs deleted
 */
async function dropRemoteTrackingRefs(repo) {
  const listed = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/remotes"], {
    must: false,
  });
  if (listed.code !== 0) {
    logWarn("could not list remote-tracking refs — keeping them all", {
      repo,
      stderr: listed.stderr.trim(),
    });
    return 0;
  }
  const refs = listed.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (refs.length === 0) {
    return 0;
  }
  // Every commit the kept refs (heads and tags) reach. A remote ref whose tip
  // is outside this set is the only name those commits have, so it stays.
  const reachable = await git(repo, ["rev-list", "--branches", "--tags"], { must: false });
  if (reachable.code !== 0) {
    logWarn("could not compute reachable commits — keeping all remote-tracking refs", {
      repo,
      stderr: reachable.stderr.trim(),
    });
    return 0;
  }
  const kept = new Set(reachable.stdout.split("\n").filter(Boolean));
  let dropped = 0;
  for (const ref of refs) {
    const tip = await git(repo, ["rev-parse", "--verify", ref], { must: false });
    if (tip.code !== 0 || !kept.has(tip.stdout.trim())) {
      logWarn("keeping a remote-tracking ref heads/tags do not reach", { repo, ref });
      continue;
    }
    const del = await git(repo, ["update-ref", "-d", ref], { must: false });
    if (del.code !== 0) {
      logWarn("could not drop a remote-tracking ref — keeping it", {
        repo,
        ref,
        stderr: del.stderr.trim(),
      });
      continue;
    }
    dropped += 1;
  }
  return dropped;
}

/**
 * Every ref the SOURCE clone names must still be named by the mirror — the
 * same ref at the same tip, or at least a tip the mirror's refs still
 * reach — before `--delete-originals` removes the source. The conversion
 * deliberately drops remote-tracking refs whose commits the heads and tags
 * reach, so a missing ref name is not by itself a loss: the reachability
 * fallback is what makes the check exact. Any step that fails fails safe
 * (the original is kept).
 * @param {string} source
 * @param {string} mirror
 * @returns {Promise<boolean>}
 */
async function refsRepresented(source, mirror) {
  const listed = await git(source, ["for-each-ref", "--format=%(refname) %(objectname)"], {
    must: false,
  });
  const mirrored = await git(mirror, ["for-each-ref", "--format=%(refname) %(objectname)"], {
    must: false,
  });
  const reachable = await git(mirror, ["rev-list", "--all"], { must: false });
  if (listed.code !== 0 || mirrored.code !== 0 || reachable.code !== 0) {
    return false;
  }
  const mirrorTips = new Map(
    mirrored.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, tip] = line.split(" ");
        return [name, tip];
      }),
  );
  const reachableSet = new Set(reachable.stdout.split("\n").filter(Boolean));
  for (const line of listed.stdout.split("\n").filter(Boolean)) {
    const [name, tip] = line.split(" ");
    if (mirrorTips.get(name) === tip || reachableSet.has(tip)) {
      continue;
    }
    logWarn("a source ref is not represented in the mirror", { source, mirror, ref: name, tip });
    return false;
  }
  return true;
}

/**
 * @param {string} clone
 * @param {Options} o
 * @returns {string} the mirror path for a clone, preserving its relative path
 */
function targetFor(clone, o) {
  return join(o.dest, `${relative(o.root, clone)}.git`);
}

/**
 * The filesystem device that owns `path`, walking up to the nearest existing
 * ancestor (the dest usually does not exist yet). null when even `/` is gone,
 * which cannot happen in practice.
 * @param {string} path
 * @returns {number|null}
 */
function deviceOf(path) {
  let probe = path;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) {
      return null;
    }
    probe = parent;
  }
  return statSync(probe).dev;
}

/**
 * `clone --mirror --local` hardlinks objects to make conversion fast and
 * space-free — but ONLY on one filesystem. The work farm deliberately puts
 * the dest on Windows NTFS (`/mnt/c/…`, docs/d044) while the clones live on
 * the WSL2 ext4 root, so the fallback is a full copy. Warn before a run that
 * would unexpectedly double the disk it was meant to save.
 * @param {string} root
 * @param {string} dest
 * @returns {void}
 */
function warnIfCrossFilesystem(root, dest) {
  const rootDev = deviceOf(root);
  const destDev = deviceOf(dest);
  if (rootDev === null || destDev === null || rootDev === destDev) {
    return;
  }
  logWarn(
    "dest is on a different filesystem — --local mirrors copy objects instead of hardlinking",
    { root, dest },
  );
}

/**
 * Convert one non-bare clone to a bare mirror.
 * @param {string} clone
 * @param {Options} o
 * @returns {Promise<"migrated"|"skipped"|"failed">}
 */
async function convertOne(clone, o) {
  const target = targetFor(clone, o);
  const realUrl = await originUrl(clone);
  const shallow = existsSync(join(clone, ".git", "shallow"));

  if (existsSync(target) && !o.force) {
    logInfo("mirror already exists — skipping", { clone, target });
    return "skipped";
  }
  if (!realUrl) {
    logWarn("no remote.origin.url — mirroring locally; maintenance cannot fetch it", {
      clone,
    });
  }
  if (shallow) {
    logWarn("shallow clone — re-downloading from upstream to get full history", {
      clone,
    });
  }
  const useDownload = o.redownload || shallow || !realUrl;

  mkdirSync(dirname(target), { recursive: true });

  // Built beside the target and published by rename, so a clone that fails — or
  // a mirror that fails verification — leaves the mirror that was already there
  // (docs/d228 R10): `rm` before `clone` had a window in which the failure was
  // total, the old mirror gone and the new one never arriving. The leading dot
  // keeps a crashed build out of findBareMirrors' walk.
  const dir = dirname(target);
  const staging = join(dir, `.${basename(target)}.new-${process.pid}`);

  // A crash between the two renames below leaves the previous mirror under the
  // aside name with nothing at the target. The rename's own errno says which
  // case this is — occupied means a later build published, so the aside is
  // stale; free means it IS the previous mirror and is restored in one rename.
  // This is the rerun-as-recovery path (docs/d228 R11, R10).
  const asidePrefix = `.${basename(target)}.old-`;
  const stagingPrefix = `.${basename(target)}.new-`;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(stagingPrefix)) {
      // A build a killed run left behind: never history, so it goes now.
      rmSync(join(dir, name), { recursive: true, force: true });
      continue;
    }
    if (!name.startsWith(asidePrefix)) {
      continue;
    }
    const aside = join(dir, name);
    try {
      renameSync(aside, target);
      logInfo("restored the mirror a previous run moved aside", { target, aside });
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") {
        throw error;
      }
      rmSync(aside, { recursive: true, force: true });
    }
  }

  try {
    if (useDownload && realUrl) {
      await git(o.root, ["clone", "--mirror", realUrl, staging]);
    } else {
      // --local hardlinks objects on the same filesystem, so this is fast
      // and near-space-free; the origin URL is corrected below.
      await git(o.root, ["clone", "--mirror", "--local", clone, staging]);
      if (realUrl) {
        await git(staging, ["remote", "set-url", "origin", realUrl]);
      }
    }
  } catch (err) {
    logWarn("conversion failed", {
      clone,
      error: err,
    });
    rmSync(staging, { recursive: true, force: true });
    return "failed";
  }

  const bare = await git(staging, ["rev-parse", "--is-bare-repository"], {
    must: false,
  });
  if (bare.stdout.trim() !== "true") {
    logWarn("converted target is not bare — the build is left beside it", {
      target,
      staging,
    });
    return "failed";
  }

  if (!(useDownload && realUrl)) {
    const dropped = await dropRemoteTrackingRefs(staging);
    if (dropped) {
      logInfo("dropped inherited remote-tracking refs", { target, dropped });
    }
  }

  const head = await git(staging, ["rev-parse", "--verify", "HEAD"], {
    must: false,
  });
  if (head.code !== 0) {
    logWarn("mirror has an unborn HEAD (upstream empty or default branch missing)", {
      target,
    });
  }

  // Unconditional: a mirror whose objects do not connect is not a conversion,
  // and --delete-originals may not have a source clone left to re-derive it
  // from (docs/d044, docs/d060).
  const fsck = await git(staging, ["fsck", "--connectivity-only"], {
    must: false,
  });
  if (fsck.code !== 0) {
    logWarn("fsck --connectivity-only reported problems", {
      target,
      staging,
      stderr: fsck.stderr.trim().split("\n").slice(-3).join(" | "),
    });
    return "failed";
  }

  // Before --delete-originals removes the source — the only working copy
  // (docs/d044) — every ref it names must still be represented in the
  // mirror. A conversion that cannot prove that keeps the original and
  // leaves the staging build beside the target for inspection.
  if (o.deleteOriginals && !(await refsRepresented(clone, staging))) {
    logWarn("source refs are not all represented in the mirror — keeping the original clone", {
      clone,
      target,
      staging,
    });
    return "failed";
  }

  // Publish. The rename's own errno says whether a mirror is already in the
  // way, so no test precedes it: free target → one rename; occupied → the old
  // mirror moves aside, the new one takes the name, and the old copy is dropped
  // only once that succeeded (docs/d228 R10).
  try {
    renameSync(staging, target);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") {
      logWarn("publishing the new mirror failed", { clone, target, staging, error });
      return "failed";
    }
    const aside = join(dir, `.${basename(target)}.old-${process.pid}`);
    rmSync(aside, { recursive: true, force: true });
    renameSync(target, aside);
    try {
      renameSync(staging, target);
    } catch (publishError) {
      renameSync(aside, target);
      logWarn("publishing the new mirror failed — the previous mirror is back", {
        clone,
        target,
        error: publishError,
      });
      return "failed";
    }
    rmSync(aside, { recursive: true, force: true });
  }

  // Last, and only once the mirror stands under its own name: the source clone
  // is the only copy of what this mirror was made from (R10).
  if (o.deleteOriginals) {
    rmSync(clone, { recursive: true, force: true });
    logInfo("removed original clone", { clone });
  }

  logInfo("mirror created", {
    clone,
    target,
    mode: useDownload && realUrl ? "download" : "local",
    origin: realUrl ?? "",
  });
  return "migrated";
}

/** @returns {Promise<void>} */
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(
      "usage: ./node-run.sh git/migrate-to-bare.mjs [--root DIR] [--dest DIR] [--jobs N]\n" +
        "                       [--max-depth N] [--redownload]\n" +
        "                       [--delete-originals] [--force]\n" +
        "                       [--only GLOB]... [--exclude GLOB]\n",
    );
    return;
  }
  logWarn(
    "migrate-to-bare is deprecated — acquisition is forge-mirror.mjs (which clones bare); this converts a legacy non-bare farm only",
  );
  requireReadableRoot(o.root, "reference root not found");
  // Reject both containment directions: a dest inside root would put a second
  // farm inside the discovery walk even though findCloneRoots ignores bare
  // mirrors today (docs/d044).
  if (o.dest === o.root || o.root.startsWith(`${o.dest}/`) || o.dest.startsWith(`${o.root}/`)) {
    throw Object.assign(new Error("--dest must not overlap --root"), {
      dest: o.dest,
      root: o.root,
    });
  }
  warnIfCrossFilesystem(o.root, o.dest);

  const discovered = findCloneRoots(o.root, o.maxDepth);
  const rels = discovered.map((p) => relative(o.root, p));
  const kept = new Set(filterByGlobs(rels, o.only, o.exclude));
  const clones = discovered.filter((p) => kept.has(relative(o.root, p)));
  logInfo("discovered non-bare clones", {
    root: o.root,
    dest: o.dest,
    count: clones.length,
    skippedByFilter: discovered.length - clones.length,
    jobs: o.jobs,
    mode: o.redownload ? "redownload" : "local",
  });
  if (clones.length === 0) {
    return;
  }

  const results = await pool(clones, o.jobs, (clone) => convertOne(clone, o));
  const tally = { migrated: 0, skipped: 0, failed: 0 };
  for (const r of results) {
    tally[r] += 1;
  }

  logInfo("migration summary", {
    discovered: clones.length,
    migrated: tally.migrated,
    skipped: tally.skipped,
    failed: tally.failed,
    deletedOriginals: o.deleteOriginals ? tally.migrated : 0,
    dest: o.dest,
  });
  if (tally.failed) {
    process.exitCode = 1;
  }
}

await runEntry("migration", main);
