/**
 * @fileoverview fold-back.mjs — fold full clones back into their bare mirror
 * farm. The farm's canonical copies are the bare mirrors; a full clone is a
 * checkout that duplicates one. This tool classifies every clone under a
 * full-clone root against the matching bare mirror and reclaims only what is
 * provably redundant.
 *
 * A clean clone whose refs are all contained in its mirror, with no stash and
 * no untracked/ignored worktree files, is `prune`: the mirror already holds
 * everything the clone has, so the directory is removed (docs/d228 R10: after
 * re-verifying the mirror still contains every ref and the worktree is still
 * clean, immediately before the single destructive act).
 *
 * A clean clone that is not fully mirrored (a local branch/tag is absent or
 * not contained, a stash exists, or no mirror matches) is `orphan-empty`: its
 * `.git` carries local-only commits that must survive, while its clean
 * checkout is just a duplicate of one committed tree. The tool preserves
 * `.git` and points HEAD at a root commit with an empty tree on the branch
 * `fold-back/orphan-empty`, then resets the worktree to it. All original
 * branches, tags, stashes and a detached HEAD's commit remain reachable, and
 * the checkout bytes disappear.
 *
 * Any clone with uncommitted worktree content (staged, unstaged, untracked
 * or IGNORED — `.gitignore` hides files, it does not preserve them), or a
 * nested clone inside its working tree, is `leave` and is never touched.
 *
 * Usage:
 *   ./node-run.sh git/fold-back.mjs [--root DIR] [--mirrors DIR]
 *                                  [--jobs N] [--max-depth N] [--apply]
 *                                  [--json] [--only GLOB]... [--exclude GLOB]...
 *
 *   --root DIR       full-clone root (default $GRUPONOSRMS_ROOT else
 *                    ~/gruponosrms)
 *   --mirrors DIR    bare-mirror root (default $GRUPONOS_MIRRORS_ROOT else
 *                    ~/refs-gruponos-gruponosrms)
 *   --jobs N         parallel clone inspections/actions (default 4)
 *   --max-depth N    discovery depth bound (default 5)
 *   --apply          perform the destructive actions (default: dry-run)
 *   --json           print the structured report on stdout
 *   --only GLOB      inspect only clones whose relative path matches
 *   --exclude GLOB   skip clones whose relative path matches
 */

import { lstatSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import { parseFlags, runEntry } from "./lib/cli.mjs";
import {
	DEFAULT_MAX_DEPTH,
	filterByGlobs,
	findBareMirrors,
	findCloneRoots,
	git,
	logInfo,
	logWarn,
	originUrl,
	pool,
	requireReadableRoot,
	setLogTool,
} from "./lib/git-core.mjs";
import { StopRequested } from "./lib/stop-signal.mjs";

setLogTool("git/fold-back");

/**
 * The branch whose tip is the orphan root commit a preserved clone is pointed
 * at. The slash keeps it out of the ordinary branch namespaces an operator
 * might create by hand.
 */
const ORPHAN_BRANCH = "fold-back/orphan-empty";

const DEFAULT_CLONE_ROOT =
	process.env.GRUPONOSRMS_ROOT ?? join(homedir(), "gruponosrms");
const DEFAULT_MIRROR_ROOT =
	process.env.GRUPONOS_MIRRORS_ROOT ??
	join(homedir(), "refs-gruponos-gruponosrms");

/**
 * @typedef {object} Options
 * @property {string} root
 * @property {string} mirrors
 * @property {number} jobs
 * @property {number} maxDepth
 * @property {boolean} apply
 * @property {boolean} json
 * @property {string[]} only
 * @property {string[]} exclude
 * @property {boolean} help
 */

/**
 * @typedef {object} Uncommitted
 * @property {number} staged
 * @property {number} unstaged
 * @property {number} untracked
 * @property {number} ignored
 */

/**
 * @typedef {object} MirrorIndex
 * @property {Map<string, string[]>} byOrigin
 */

/**
 * @typedef {object} RepoResult
 * @property {string} path
 * @property {string|null} mirror
 * @property {"prune"|"orphan-empty"|"leave"} action
 * @property {string[]} reasons
 * @property {Uncommitted} uncommitted
 * @property {number} stashes
 * @property {boolean} applied
 * @property {boolean} failed
 * @property {string} [error]
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
	const { values: v, help } = parseFlags(argv, {
		root: { default: DEFAULT_CLONE_ROOT },
		mirrors: { default: DEFAULT_MIRROR_ROOT },
		jobs: { kind: "number", default: 4 },
		"max-depth": { kind: "number", default: DEFAULT_MAX_DEPTH },
		apply: { kind: "bool" },
		json: { kind: "bool" },
		only: { kind: "list" },
		exclude: { kind: "list" },
	});
	return {
		root: resolve(v.root),
		mirrors: resolve(v.mirrors),
		jobs: v.jobs,
		maxDepth: v["max-depth"],
		apply: v.apply,
		json: v.json,
		only: v.only,
		exclude: v.exclude,
		help,
	};
}

/**
 * True when two roots are equal or one contains the other. The tool refuses
 * an overlap: a full clone under a mirror root (or a mirror under a full
 * clone) could be removed by the same run whose classification walks it.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function rootsOverlap(a, b) {
	return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

/**
 * Map a full-clone relative path to its mirror path under the farm's naming
 * rule: the group segment is lowercased with `_` -> `-`, the repository name
 * is preserved, and the mirror directory ends in `.git`.
 * @param {string} rel
 * @param {string} mirrorsRoot
 * @returns {string|null}
 */
function mirrorCandidate(rel, mirrorsRoot) {
	const parts = rel.split(sep);
	const group = parts[0];
	if (group === undefined || parts.length === 0) {
		return null;
	}
	const mapped = group.toLowerCase().replaceAll("_", "-");
	return `${join(mirrorsRoot, mapped, ...parts.slice(1))}.git`;
}

/**
 * Normalize a remote URL to host + path, dropping userinfo and trailing
 * slashes. Full clones carry an SSH user in the origin URL while the mirror
 * farm's origin omits it; the repository is the same. Returns null when no
 * URL exists.
 * @param {string|null} url
 * @returns {string|null}
 */
function normalizeRemote(url) {
	if (!url) {
		return null;
	}
	let text = url.trim();
	if (!text) {
		return null;
	}
	if (!text.includes("://")) {
		const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(text);
		if (scp) {
			const host = scp[1];
			const path = scp[2];
			if (host !== undefined && path !== undefined) {
				text = `ssh://${host}/${path.replace(/^\/+/, "")}`;
			}
		}
	}
	try {
		const parsed = new URL(text);
		return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
	} catch {
		return text.replace(/\/+$/, "");
	}
}

/**
 * @param {string} repo
 * @returns {Promise<boolean>}
 */
async function isBareRepo(repo) {
	const r = await git(repo, ["rev-parse", "--is-bare-repository"], {
		must: false,
	});
	return r.code === 0 && r.stdout.trim() === "true";
}

/**
 * @param {Options} o
 * @returns {Promise<MirrorIndex>}
 */
async function buildMirrorIndex(o) {
	const mirrors = findBareMirrors(o.mirrors, o.maxDepth);
	const rows = await pool(mirrors, 8, async (path) => ({
		path,
		key: normalizeRemote(await originUrl(path)),
	}));
	/** @type {Map<string, string[]>} */
	const byOrigin = new Map();
	for (const row of rows) {
		if (!row.key) {
			continue;
		}
		const list = byOrigin.get(row.key) ?? [];
		list.push(row.path);
		byOrigin.set(row.key, list);
	}
	return { byOrigin };
}

/**
 * Find the bare mirror for one clone: the parallel-path candidate first (its
 * origin is checked when both sides have one), then the origin-URL index for
 * a farm whose naming differs.
 * @param {string} clone
 * @param {string} rel
 * @param {Options} o
 * @param {{ index: Promise<MirrorIndex> }} ctx
 * @returns {Promise<string|null>}
 */
async function mirrorFor(clone, rel, o, ctx) {
	const fullOrigin = normalizeRemote(await originUrl(clone));
	const candidate = mirrorCandidate(rel, o.mirrors);
	if (candidate && (await isBareRepo(candidate))) {
		const candidateOrigin = normalizeRemote(await originUrl(candidate));
		if (!fullOrigin || !candidateOrigin || fullOrigin === candidateOrigin) {
			return candidate;
		}
	}
	if (!fullOrigin) {
		return null;
	}
	const { byOrigin } = await ctx.index;
	const matches = byOrigin.get(fullOrigin);
	return matches?.[0] ?? null;
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all --ignored` into
 * counts. With `-z` a rename/copy emits the new path then the old path as the
 * next NUL token, which the loop skips.
 * @param {string} stdout
 * @returns {Uncommitted}
 */
function parseStatus(stdout) {
	const tokens = stdout.split("\0");
	/** @type {Uncommitted} */
	const counts = { staged: 0, unstaged: 0, untracked: 0, ignored: 0 };
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token) {
			continue;
		}
		const xy = token.slice(0, 2);
		if (xy === "??") {
			counts.untracked += 1;
			continue;
		}
		if (xy === "!!") {
			counts.ignored += 1;
			continue;
		}
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			i += 1;
		}
		if (xy[0] !== " " && xy[0] !== "?") {
			counts.staged += 1;
		}
		if (xy[1] !== " " && xy[1] !== "?") {
			counts.unstaged += 1;
		}
	}
	return counts;
}

/**
 * @param {string} repo
 * @returns {Promise<Uncommitted>}
 */
async function worktreeStatus(repo) {
	const r = await git(
		repo,
		["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"],
		{ must: false },
	);
	if (r.code !== 0) {
		throw Object.assign(new Error("git status failed"), {
			repo,
			detail: r.stderr.trim(),
		});
	}
	return parseStatus(r.stdout);
}

/**
 * @param {Uncommitted} u
 * @returns {number}
 */
function uncommittedTotal(u) {
	return u.staged + u.unstaged + u.untracked + u.ignored;
}

/**
 * @param {string} repo
 * @returns {Promise<number>}
 */
async function stashCount(repo) {
	const r = await git(repo, ["stash", "list", "--format=%gd"], { must: false });
	if (r.code !== 0) {
		throw Object.assign(new Error("git stash list failed"), {
			repo,
			detail: r.stderr.trim(),
		});
	}
	return r.stdout.split("\n").filter(Boolean).length;
}

/**
 * @param {string} repo
 * @param {string} prefix
 * @returns {Promise<Map<string, string>>}
 */
async function refsMap(repo, prefix) {
	const r = await git(
		repo,
		["for-each-ref", "--format=%(refname) %(objectname)", prefix],
		{ must: false },
	);
	if (r.code !== 0) {
		throw Object.assign(new Error("git for-each-ref failed"), {
			repo,
			prefix,
			detail: r.stderr.trim(),
		});
	}
	/** @type {Map<string, string>} */
	const map = new Map();
	for (const line of r.stdout.split("\n")) {
		if (!line) {
			continue;
		}
		const space = line.indexOf(" ");
		if (space < 0) {
			continue;
		}
		map.set(line.slice(0, space), line.slice(space + 1));
	}
	return map;
}

/**
 * Everything in the full clone that its mirror does not already hold. A local
 * branch must exist on the mirror with the same name and the local tip must
 * be an ancestor of (or equal to) the mirror tip — a behind branch is
 * contained, an ahead/diverged or local-only branch is not. Tags must match
 * their mirror tag exactly, every other ref namespace (remote-tracking,
 * notes, replace, custom) must have its commits reachable from some mirror
 * ref, and a detached HEAD must be reachable from some mirror ref.
 * @param {string} clone
 * @param {string} mirror
 * @returns {Promise<string[]>} human-readable mismatch descriptions
 */
async function mirrorProblems(clone, mirror) {
	/** @type {string[]} */
	const problems = [];
	const localHeads = await refsMap(clone, "refs/heads");
	const mirrorHeads = await refsMap(mirror, "refs/heads");
	for (const [ref, oid] of localHeads) {
		const name = ref.slice("refs/heads/".length);
		const mirrorOid = mirrorHeads.get(ref);
		if (mirrorOid === undefined) {
			problems.push(`branch missing in mirror: ${name}`);
			continue;
		}
		if (mirrorOid === oid) {
			continue;
		}
		const ancestor = await git(
			mirror,
			["merge-base", "--is-ancestor", oid, mirrorOid],
			{ must: false },
		);
		if (ancestor.code !== 0) {
			problems.push(`branch not contained in mirror: ${name}`);
		}
	}

	const localTags = await refsMap(clone, "refs/tags");
	const mirrorTags = await refsMap(mirror, "refs/tags");
	for (const [ref, oid] of localTags) {
		if (mirrorTags.get(ref) !== oid) {
			problems.push(
				`tag missing or different in mirror: ${ref.slice("refs/tags/".length)}`,
			);
		}
	}

	// Every OTHER ref — remote-tracking, notes, replace, custom: the mirror
	// need not carry the same NAME, but the commits the ref names must be
	// reachable from some mirror ref. A remote-tracking ref can be the only
	// name a branch's commits have, and pruning the clone would delete them;
	// the fileoverview's "refs are all contained" holds only when every
	// namespace is checked, not just heads and tags.
	const localOther = await refsMap(clone, "refs");
	for (const [ref, oid] of localOther) {
		if (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/")) {
			continue;
		}
		const contains = await git(
			mirror,
			["for-each-ref", "--count=1", `--contains=${oid}`, "--format=%(refname)"],
			{ must: false },
		);
		if (contains.code !== 0 || !contains.stdout.trim()) {
			problems.push(`ref not contained in mirror: ${ref}`);
		}
	}

	const head = await git(clone, ["rev-parse", "--verify", "HEAD"], {
		must: false,
	});
	const headOid = head.code === 0 ? head.stdout.trim() : "";
	if (headOid) {
		const symbolic = await git(clone, ["symbolic-ref", "-q", "HEAD"], {
			must: false,
		});
		const branch =
			symbolic.code === 0
				? symbolic.stdout.trim().replace(/^refs\/heads\//, "")
				: null;
		if (branch === null || !localHeads.has(`refs/heads/${branch}`)) {
			// Any mirror ref may hold the commit, not only heads and tags.
			const contains = await git(
				mirror,
				["for-each-ref", "--count=1", `--contains=${headOid}`, "--format=%(refname)"],
				{ must: false },
			);
			if (contains.code !== 0 || !contains.stdout.trim()) {
				problems.push(`HEAD not contained in mirror: ${headOid.slice(0, 12)}`);
			}
		}
	}
	return problems;
}

/**
 * True when the clone is already pointed at the empty root commit this tool
 * creates, so a rerun recognizes its own previous action instead of trying to
 * fold it again.
 * @param {string} clone
 * @returns {Promise<boolean>}
 */
async function alreadyOrphaned(clone) {
	const symbolic = await git(clone, ["symbolic-ref", "-q", "HEAD"], {
		must: false,
	});
	if (
		symbolic.code !== 0 ||
		symbolic.stdout.trim() !== `refs/heads/${ORPHAN_BRANCH}`
	) {
		return false;
	}
	const head = await git(clone, ["rev-parse", "--verify", "HEAD"], {
		must: false,
	});
	if (head.code !== 0) {
		return false;
	}
	const oid = head.stdout.trim();
	const parents = await git(clone, ["rev-list", "--parents", "-n", "1", oid], {
		must: false,
	});
	const parentTokens = parents.stdout.trim().split(/\s+/).filter(Boolean);
	if (parents.code !== 0 || parentTokens.length !== 1) {
		return false;
	}
	const tree = await git(clone, ["ls-tree", "-r", "--name-only", oid], {
		must: false,
	});
	return tree.code === 0 && tree.stdout.trim() === "";
}

/**
 * Build (or reuse) the root commit with an empty tree and return its object
 * id. An existing script-owned branch that is not that shape is refused
 * before any mutation: overwriting it could lose the operator's branch.
 * @param {string} clone
 * @returns {Promise<string>}
 */
async function ensureOrphanCommit(clone) {
	const ref = `refs/heads/${ORPHAN_BRANCH}`;
	const existing = await git(clone, ["rev-parse", "--verify", "-q", ref], {
		must: false,
	});
	if (existing.code === 0 && existing.stdout.trim()) {
		const oid = existing.stdout.trim();
		const parents = await git(
			clone,
			["rev-list", "--parents", "-n", "1", oid],
			{
				must: false,
			},
		);
		const ls = await git(clone, ["ls-tree", "-r", "--name-only", oid], {
			must: false,
		});
		if (
			parents.code !== 0 ||
			parents.stdout.trim().split(/\s+/).filter(Boolean).length !== 1 ||
			ls.code !== 0 ||
			ls.stdout.trim() !== ""
		) {
			throw Object.assign(
				new Error("existing fold-back branch is not an orphan empty commit"),
				{ ref, oid },
			);
		}
		return oid;
	}

	const tree = await git(clone, [
		"hash-object",
		"-t",
		"tree",
		"-w",
		"/dev/null",
	]);
	const treeOid = tree.stdout.trim();
	if (!treeOid) {
		throw new Error("could not write the empty tree object");
	}
	const commit = await git(clone, [
		"-c",
		"user.name=fold-back",
		"-c",
		"user.email=fold-back@localhost",
		"commit-tree",
		treeOid,
		"-m",
		"fold-back orphan empty commit",
	]);
	const commitOid = commit.stdout.trim();
	if (!commitOid) {
		throw new Error("could not create the orphan empty commit");
	}
	await git(clone, ["update-ref", ref, commitOid]);
	return commitOid;
}

/**
 * Preserve the clone's `.git` and clear its checkout by pointing HEAD at the
 * orphan empty commit. A detached HEAD's commit is first anchored on a branch
 * so it cannot become unreachable when HEAD moves.
 * @param {string} clone
 * @returns {Promise<void>}
 */
async function foldToOrphanEmpty(clone) {
	const status = await worktreeStatus(clone);
	if (uncommittedTotal(status) > 0) {
		throw new Error("worktree changed before folding; refusing to clear it");
	}

	const symbolic = await git(clone, ["symbolic-ref", "-q", "HEAD"], {
		must: false,
	});
	if (symbolic.code !== 0) {
		const detached = await git(clone, ["rev-parse", "--verify", "HEAD"], {
			must: false,
		});
		const oid = detached.stdout.trim();
		if (detached.code === 0 && oid) {
			const ref = `refs/heads/fold-back/detached-${oid.slice(0, 12)}`;
			const exists = await git(clone, ["rev-parse", "--verify", "-q", ref], {
				must: false,
			});
			if (exists.code !== 0) {
				await git(clone, ["update-ref", ref, oid]);
			}
		}
	}

	const commit = await ensureOrphanCommit(clone);
	// Re-check immediately before the destructive step: the operations above
	// spawn git processes, and an edit landing in that window would be
	// destroyed by the reset (docs/d228 R10). The check runs against the
	// current HEAD, before the symbolic-ref switch below changes what status
	// compares against.
	const late = await worktreeStatus(clone);
	if (uncommittedTotal(late) > 0) {
		throw new Error("worktree changed before folding; refusing to clear it");
	}
	await git(clone, ["symbolic-ref", "HEAD", `refs/heads/${ORPHAN_BRANCH}`]);
	await git(clone, ["reset", "--hard", commit]);
}

/**
 * Remove a full clone only after re-proving both sides of the decision at the
 * irreversible step: the worktree is still clean with no stash, and the
 * mirror still contains every one of its refs (docs/d228 R5, R10).
 * @param {string} clone
 * @param {string|null} mirror
 * @returns {Promise<void>}
 */
async function pruneClone(clone, mirror) {
	if (!mirror || !(await isBareRepo(mirror))) {
		throw Object.assign(
			new Error("matching mirror is gone; refusing to prune"),
			{
				mirror,
			},
		);
	}
	const problems = await mirrorProblems(clone, mirror);
	if (problems.length > 0) {
		throw Object.assign(
			new Error("mirror no longer contains local refs; refusing to prune"),
			{ problems },
		);
	}
	const stat = lstatSync(clone);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error("clone path is not a directory; refusing to remove it");
	}
	// Cleanliness is re-checked LAST, immediately before the destructive
	// act: the mirror verification above spawns several git processes, and
	// an edit landing in that window must not be deleted with the clone
	// (docs/d228 R10).
	if ((await stashCount(clone)) > 0) {
		throw new Error("stash appeared; refusing to prune");
	}
	const status = await worktreeStatus(clone);
	if (uncommittedTotal(status) > 0) {
		throw new Error("worktree holds uncommitted changes; refusing to prune");
	}
	// Rename aside before deleting: the path stops existing at once, so a
	// concurrent editor gets a visible ENOENT instead of silently losing an
	// edit inside the doomed directory, and a failed delete leaves the clone
	// recoverable under the quarantine name. The dot-prefix keeps the
	// quarantine out of the discovery walk.
	const quarantine = join(dirname(clone), `.fold-back-pruned-${process.pid}`);
	renameSync(clone, quarantine);
	rmSync(quarantine, { recursive: true, force: true });
}

/**
 * Inspect one clone, classify it, and optionally apply its action.
 * @param {string} clone
 * @param {string} rel
 * @param {Options} o
 * @param {{ index: Promise<MirrorIndex>, clones: string[] }} ctx
 * @returns {Promise<RepoResult>}
 */
async function processOne(clone, rel, o, ctx) {
	const mirror = await mirrorFor(clone, rel, o, ctx);
	const uncommitted = await worktreeStatus(clone);
	const stashes = await stashCount(clone);
	const nested = ctx.clones.some(
		(other) => other !== clone && other.startsWith(`${clone}${sep}`),
	);

	/** @type {RepoResult} */
	const result = {
		path: rel,
		mirror: mirror ? relative(o.mirrors, mirror) : null,
		action: "leave",
		reasons: [],
		uncommitted,
		stashes,
		applied: false,
		failed: false,
	};

	if (await alreadyOrphaned(clone)) {
		result.reasons.push("already points at the fold-back orphan empty commit");
		return result;
	}
	if (nested) {
		result.reasons.push("contains a nested clone");
		return result;
	}
	if (uncommittedTotal(uncommitted) > 0) {
		result.reasons.push("local uncommitted changes or ignored/untracked files");
		if (stashes > 0) {
			result.reasons.push(`local stash present: ${stashes}`);
		}
		return result;
	}

	if (mirror) {
		const problems = await mirrorProblems(clone, mirror);
		if (problems.length === 0 && stashes === 0) {
			result.action = "prune";
			result.reasons.push("clean and fully contained in the mirror");
		} else {
			result.action = "orphan-empty";
			if (problems.length > 0) {
				result.reasons.push(...problems);
			}
			if (stashes > 0) {
				result.reasons.push(`local stash preserved: ${stashes}`);
			}
		}
	} else {
		result.action = "orphan-empty";
		result.reasons.push("no matching bare mirror found");
	}

	if (!o.apply) {
		return result;
	}
	try {
		if (result.action === "prune") {
			await pruneClone(clone, mirror);
			logInfo("full clone pruned", {
				clone: rel,
				mirror: result.mirror ?? "",
			});
		} else if (result.action === "orphan-empty") {
			await foldToOrphanEmpty(clone);
			logInfo("full clone folded to orphan empty commit", {
				clone: rel,
				mirror: result.mirror ?? "",
			});
		}
		result.applied = true;
	} catch (err) {
		if (err instanceof StopRequested) {
			throw err;
		}
		result.failed = true;
		result.error = err instanceof Error ? err.message : String(err);
		logWarn("fold-back action failed", {
			clone: rel,
			action: result.action,
			error: err,
		});
	}
	return result;
}

/**
 * @param {RepoResult} result
 * @param {boolean} apply
 * @returns {string}
 */
function formatResult(result, apply) {
	const state = result.failed
		? "FAILED"
		: result.applied
			? "applied"
			: apply
				? "unchanged"
				: "dry-run";
	const lines = [
		`${result.action}\t${result.path}\t${state}${result.mirror ? `\tmirror=${result.mirror}` : ""}`,
	];
	if (result.reasons.length > 0) {
		lines.push(`  ${result.reasons.join("; ")}`);
	}
	const u = result.uncommitted;
	if (uncommittedTotal(u) > 0) {
		lines.push(
			`  uncommitted: staged=${u.staged} unstaged=${u.unstaged} untracked=${u.untracked} ignored=${u.ignored}`,
		);
	}
	if (result.stashes > 0) {
		lines.push(`  stashes=${result.stashes}`);
	}
	if (result.error) {
		lines.push(`  error: ${result.error}`);
	}
	return lines.join("\n");
}

/** @returns {Promise<void>} */
async function main() {
	const o = parseArgs(process.argv.slice(2));
	if (o.help) {
		process.stdout.write(
			"usage: ./node-run.sh git/fold-back.mjs [--root DIR] [--mirrors DIR]\n" +
				"                                  [--jobs N] [--max-depth N] [--apply]\n" +
				"                                  [--json] [--only GLOB]... [--exclude GLOB]...\n",
		);
		return;
	}
	if (rootsOverlap(o.root, o.mirrors)) {
		throw Object.assign(new Error("--root and --mirrors must not overlap"), {
			root: o.root,
			mirrors: o.mirrors,
		});
	}
	requireReadableRoot(o.root, "full-clone root not found");
	requireReadableRoot(o.mirrors, "mirror root not found");

	const discovered = findCloneRoots(o.root, o.maxDepth);
	const rels = discovered.map((p) => relative(o.root, p));
	const kept = new Set(filterByGlobs(rels, o.only, o.exclude));
	const clones = discovered.filter((p) => kept.has(relative(o.root, p)));
	logInfo("discovered full clones", {
		root: o.root,
		mirrors: o.mirrors,
		count: clones.length,
		skippedByFilter: discovered.length - clones.length,
		apply: o.apply,
	});

	/** @type {Promise<MirrorIndex>|null} */
	let indexPromise = null;
	const ctx = {
		get index() {
			indexPromise ??= buildMirrorIndex(o);
			return indexPromise;
		},
		clones: discovered,
	};
	const results = await pool(clones, o.jobs, async (clone) => {
		const rel = relative(o.root, clone);
		try {
			return await processOne(clone, rel, o, ctx);
		} catch (err) {
			if (err instanceof StopRequested) {
				throw err;
			}
			logWarn("fold-back inspection failed", { clone: rel, error: err });
			return /** @type {RepoResult} */ ({
				path: rel,
				mirror: null,
				action: "leave",
				reasons: ["inspection failed"],
				uncommitted: { staged: 0, unstaged: 0, untracked: 0, ignored: 0 },
				stashes: 0,
				applied: false,
				failed: true,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	});

	const summary = {
		discovered: results.length,
		prune: results.filter((r) => r.action === "prune").length,
		"orphan-empty": results.filter((r) => r.action === "orphan-empty").length,
		leave: results.filter((r) => r.action === "leave").length,
		applied: results.filter((r) => r.applied).length,
		failed: results.filter((r) => r.failed).length,
	};
	const report = {
		root: o.root,
		mirrors: o.mirrors,
		apply: o.apply,
		summary,
		repos: results,
	};

	if (o.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else if (results.length === 0) {
		process.stdout.write("no full clones found\n");
	} else {
		process.stdout.write(
			`${results.map((r) => formatResult(r, o.apply)).join("\n\n")}\n`,
		);
	}
	logInfo("fold-back summary", {
		...summary,
		root: o.root,
		mirrors: o.mirrors,
		apply: o.apply,
	});
	if (summary.failed > 0) {
		process.exitCode = 1;
	}
}

await runEntry("fold-back", main);
