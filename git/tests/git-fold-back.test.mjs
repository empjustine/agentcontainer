/**
 * @fileoverview fold-back.test.mjs — end-to-end coverage for fold-back.mjs
 * against throwaway full-clone and bare-mirror roots. The fixtures exercise
 * the three outcomes (prune, orphan-empty, leave), the destructive guard's
 * re-verification, origin-URL mirror fallback, and dry-run/--apply split.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UNIT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(UNIT_DIR, "fold-back.mjs");

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.invalid",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.invalid",
	GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
	GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
};

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {Record<string, string>} [env]
 * @returns {string}
 */
function git(cwd, args, env = {}) {
	const res = spawnSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...GIT_ENV, ...env },
	});
	assert.equal(
		res.status,
		0,
		`git ${args.join(" ")} (in ${cwd}): ${res.stderr}`,
	);
	return res.stdout;
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} content
 */
function write(dir, name, content) {
	mkdirSync(dirname(join(dir, name)), { recursive: true });
	writeFileSync(join(dir, name), content);
}

/** @returns {{ base: string, full: string, mirrors: string, cleanup: () => void }} */
function fixture() {
	const base = mkdtempSync(join(tmpdir(), "fold-back-"));
	const full = join(base, "full");
	const mirrors = join(base, "mirrors");
	mkdirSync(full, { recursive: true });
	mkdirSync(mirrors, { recursive: true });
	return {
		base,
		full,
		mirrors,
		cleanup: () => rmSync(base, { recursive: true, force: true }),
	};
}

/**
 * Create a full clone at `<full>/<rel>` with a committed `file.txt` and an
 * origin URL carrying a userinfo segment (the shape real full clones have).
 * @param {string} base
 * @param {string} rel
 * @param {string} [origin]
 * @returns {string}
 */
function makeFull(base, rel, origin = `ssh://user@forge.example/${rel}.git`) {
	const dir = join(base, "full", rel);
	mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.name", "fixture"]);
	git(dir, ["config", "user.email", "fixture@example.invalid"]);
	write(dir, "file.txt", "initial\n");
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", "initial"]);
	git(dir, ["remote", "add", "origin", origin]);
	return dir;
}

/**
 * Clone the corresponding bare mirror into the parallel mirror root and set
 * its origin to the userinfo-free spelling of the clone's origin.
 * @param {string} base
 * @param {string} rel
 * @param {string} [mirrorRel]
 * @returns {string}
 */
function makeMirror(base, rel, mirrorRel = rel) {
	const parts = mirrorRel.split("/");
	const group = (parts[0] ?? "").toLowerCase().replaceAll("_", "-");
	const mirror = `${join(base, "mirrors", group, ...parts.slice(1))}.git`;
	mkdirSync(dirname(mirror), { recursive: true });
	git(base, ["clone", "-q", "--mirror", join(base, "full", rel), mirror]);
	const origin = git(join(base, "full", rel), [
		"config",
		"--get",
		"remote.origin.url",
	]).trim();
	git(mirror, [
		"remote",
		"set-url",
		"origin",
		origin.replace(/^ssh:\/\/[^@/]+@/, "ssh://"),
	]);
	return mirror;
}

/**
 * @param {string} base
 * @param {string[]} argv
 * @returns {{ status: number, report: any, stdout: string, stderr: string }}
 */
function run(base, argv) {
	const res = spawnSync(
		process.execPath,
		[
			ENTRY,
			"--root",
			join(base, "full"),
			"--mirrors",
			join(base, "mirrors"),
			"--json",
			...argv,
		],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
	);
	let report = null;
	if (res.stdout.trim().startsWith("{")) {
		report = JSON.parse(res.stdout);
	}
	return {
		status: res.status ?? 1,
		report,
		stdout: res.stdout,
		stderr: res.stderr,
	};
}

/** @param {any} report @param {string} rel */
function repo(report, rel) {
	const found = report.repos.find((/** @type {any} */ r) => r.path === rel);
	assert.ok(found, `report must contain ${rel}`);
	return found;
}

test("dry-run reports prune without touching the clone, and --apply removes a fully contained clone", () => {
	const f = fixture();
	const rel = "GRUPO_NOS_ADS/ADS-21";
	try {
		const full = makeFull(f.base, rel);
		const mirror = makeMirror(f.base, rel);

		// Mirror advances past the clone: the clone's branch is behind, hence
		// still contained in the mirror and safe to prune.
		const upstream = join(f.base, "upstream");
		git(f.base, ["clone", "-q", mirror, upstream]);
		write(upstream, "file.txt", "upstream advanced\n");
		git(upstream, ["add", "-A"]);
		git(upstream, ["commit", "-qm", "advance"]);
		git(upstream, ["push", "-q", "origin", "main"]);

		const dry = run(f.base, []);
		assert.equal(dry.status, 0, dry.stderr);
		assert.equal(repo(dry.report, rel).action, "prune");
		assert.equal(repo(dry.report, rel).applied, false);
		assert.ok(existsSync(full), "dry-run must leave the full clone in place");

		const applied = run(f.base, ["--apply"]);
		assert.equal(applied.status, 0, applied.stderr);
		assert.equal(repo(applied.report, rel).action, "prune");
		assert.equal(repo(applied.report, rel).applied, true);
		assert.ok(
			!existsSync(full),
			"applied prune must remove the clone directory",
		);
		assert.ok(existsSync(mirror), "the mirror itself must survive");
	} finally {
		f.cleanup();
	}
});

test("ignored, untracked and unstaged work is left untouched", () => {
	const f = fixture();
	const ignoredRel = "A/ignored";
	const untrackedRel = "A/untracked";
	const unstagedRel = "A/unstaged";
	const rels = [ignoredRel, untrackedRel, unstagedRel];
	try {
		for (const rel of rels) {
			makeFull(f.base, rel);
			if (rel.endsWith("/ignored")) {
				const full = join(f.base, "full", rel);
				write(full, ".gitignore", "ignored.txt\n");
				git(full, ["add", "-A"]);
				git(full, ["commit", "-qm", "ignore rule"]);
				makeMirror(f.base, rel);
				write(full, "ignored.txt", "hidden work\n");
			} else if (rel.endsWith("/untracked")) {
				makeMirror(f.base, rel);
				write(join(f.base, "full", rel), "new.txt", "untracked\n");
			} else {
				makeMirror(f.base, rel);
				write(join(f.base, "full", rel), "file.txt", "modified\n");
			}
		}
		const res = run(f.base, ["--apply"]);
		assert.equal(res.status, 0, res.stderr);
		for (const rel of rels) {
			assert.equal(repo(res.report, rel).action, "leave");
			assert.equal(repo(res.report, rel).applied, false);
			assert.ok(existsSync(join(f.base, "full", rel)), `${rel} must stay`);
		}
		const ignored = repo(res.report, ignoredRel);
		assert.equal(ignored.uncommitted.ignored, 1);
		const untracked = repo(res.report, untrackedRel);
		assert.equal(untracked.uncommitted.untracked, 1);
		const unstaged = repo(res.report, unstagedRel);
		assert.equal(unstaged.uncommitted.unstaged, 1);
		assert.equal(
			readFileSync(join(f.base, "full", unstagedRel, "file.txt"), "utf8"),
			"modified\n",
		);
	} finally {
		f.cleanup();
	}
});

test("clean non-mirrored commits are preserved by pointing HEAD at an orphan empty commit", () => {
	const f = fixture();
	const rel = "GRUPO_NOS_RH/portal-rh-backend";
	try {
		const full = makeFull(f.base, rel);
		const mirror = makeMirror(f.base, rel);
		// Local-only branch with a commit the mirror lacks, plus a stash.
		git(full, ["checkout", "-q", "-b", "feature/local"]);
		write(full, "file.txt", "local branch work\n");
		git(full, ["add", "-A"]);
		git(full, ["commit", "-qm", "local commit"]);
		git(full, ["checkout", "-q", "main"]);
		write(full, "file.txt", "stashed work\n");
		git(full, ["stash", "push", "-qm", "wip"]);
		assert.equal(git(full, ["status", "--porcelain"]).trim(), "");

		const res = run(f.base, ["--apply"]);
		assert.equal(res.status, 0, res.stderr);
		const r = repo(res.report, rel);
		assert.equal(r.action, "orphan-empty");
		assert.equal(r.applied, true);
		assert.ok(
			r.reasons.some((/** @type {string} */ s) => s.includes("feature/local")),
		);

		assert.ok(existsSync(join(full, ".git")));
		assert.ok(
			!existsSync(join(full, "file.txt")),
			"the checkout must be empty after folding",
		);
		assert.equal(git(full, ["status", "--porcelain", "--ignored"]).trim(), "");
		assert.equal(
			git(full, ["symbolic-ref", "-q", "HEAD"]).trim(),
			"refs/heads/fold-back/orphan-empty",
		);
		const head = git(full, ["rev-parse", "HEAD"]).trim();
		assert.equal(
			git(full, ["rev-list", "--parents", "-n", "1", head]).trim(),
			head,
		);
		assert.equal(git(full, ["ls-tree", "-r", "--name-only", head]).trim(), "");
		assert.equal(
			git(full, ["show", "feature/local:file.txt"]).trim(),
			"local branch work",
		);
		assert.match(git(full, ["stash", "list"]), /wip/);
		assert.ok(existsSync(mirror));

		const rerun = run(f.base, ["--apply"]);
		assert.equal(rerun.status, 0, rerun.stderr);
		assert.equal(repo(rerun.report, rel).action, "leave");
		assert.equal(repo(rerun.report, rel).applied, false);
		assert.ok(existsSync(full));
	} finally {
		f.cleanup();
	}
});

test("a clean clone with no mirror is preserved rather than deleted", () => {
	const f = fixture();
	const rel = "GRUPO_NOS_ADS/artefatos";
	try {
		const full = makeFull(f.base, rel);
		const res = run(f.base, ["--apply"]);
		assert.equal(res.status, 0, res.stderr);
		const r = repo(res.report, rel);
		assert.equal(r.action, "orphan-empty");
		assert.equal(r.mirror, null);
		assert.equal(r.applied, true);
		assert.ok(existsSync(join(full, ".git")));
		assert.ok(!existsSync(join(full, "file.txt")));
		assert.match(git(full, ["log", "--oneline", "main"]), /initial/);
	} finally {
		f.cleanup();
	}
});

test("mirror lookup falls back to normalized origin URLs when the path layout differs", () => {
	const f = fixture();
	const rel = "GRUPO_NOS_ADS/weird-layout";
	try {
		const full = makeFull(
			f.base,
			rel,
			"ssh://user@forge.example/team/repo.git",
		);
		const mirror = makeMirror(f.base, rel, "custom/other-name");
		git(mirror, [
			"remote",
			"set-url",
			"origin",
			"ssh://forge.example/team/repo.git",
		]);
		const res = run(f.base, ["--apply"]);
		assert.equal(res.status, 0, res.stderr);
		const r = repo(res.report, rel);
		assert.equal(r.mirror, "custom/other-name.git");
		assert.equal(r.action, "prune");
		assert.equal(r.applied, true);
		assert.ok(!existsSync(full));
	} finally {
		f.cleanup();
	}
});

test("--only and --exclude filter the discovered clones", () => {
	const f = fixture();
	const a = "A/keep";
	const b = "A/skip";
	const c = "B/other";
	try {
		for (const rel of [a, b, c]) {
			makeFull(f.base, rel);
			makeMirror(f.base, rel);
		}
		const res = run(f.base, ["--apply", "--only", "A/*", "--exclude", a]);
		assert.equal(res.status, 0, res.stderr);
		assert.equal(repo(res.report, b).applied, true);
		assert.ok(!existsSync(join(f.base, "full", b)));
		assert.ok(existsSync(join(f.base, "full", a)));
		assert.ok(existsSync(join(f.base, "full", c)));
		assert.ok(!res.report.repos.some((/** @type {any} */ r) => r.path === c));
	} finally {
		f.cleanup();
	}
});

test("overlapping root and mirror roots are refused", () => {
	const f = fixture();
	try {
		const res = spawnSync(
			process.execPath,
			[
				ENTRY,
				"--root",
				join(f.base, "full"),
				"--mirrors",
				join(f.base, "full", "nested"),
			],
			{ encoding: "utf8" },
		);
		assert.equal(res.status, 1);
		assert.match(res.stderr, /must not overlap/);
	} finally {
		f.cleanup();
	}
});

test("a branch that lives only in refs/remotes is never pruned", () => {
	const f = fixture();
	const rel = "GRUPO_NOS_ADS/ADS-21";
	try {
		const full = makeFull(f.base, rel);
		makeMirror(f.base, rel);
		// A branch fetched into the clone AFTER the mirror was made: it lives
		// only as refs/remotes/origin/feature, and its commits are in no
		// head, tag or mirror ref. Before the all-namespaces check,
		// mirrorProblems looked only at refs/heads and refs/tags and the
		// clone — commits and all — was pruned.
		git(full, ["checkout", "-q", "-b", "feature"]);
		write(full, "feature.txt", "feature work\n");
		git(full, ["add", "-A"]);
		git(full, ["commit", "-qm", "feature work"]);
		const featureSha = git(full, ["rev-parse", "HEAD"]).trim();
		// Switch back to main BEFORE deleting the branch ref: deleting the
		// branch HEAD points at leaves the index dirty (feature.txt staged),
		// which would classify the clone "leave" and never reach the ref
		// comparison this test pins.
		git(full, ["checkout", "-q", "main"]);
		git(full, ["update-ref", "refs/remotes/origin/feature", featureSha]);
		git(full, ["update-ref", "-d", "refs/heads/feature"]);

		const dry = run(f.base, []);
		assert.equal(dry.status, 0, dry.stderr);
		assert.notEqual(
			repo(dry.report, rel).action,
			"prune",
			"a remote-tracking-only branch must not be pruned",
		);
		const applied = run(f.base, ["--apply"]);
		assert.equal(applied.status, 0, applied.stderr);
		assert.ok(existsSync(full), "the clone must survive --apply");
		assert.ok(
			git(full, ["rev-list", "--all"]).includes(featureSha),
			"the feature commits must still be named by the clone",
		);
	} finally {
		f.cleanup();
	}
});
