/**
 * @fileoverview git-local-changes.test.mjs — a probe that cannot answer is an
 * error, never a clean report. This tool precedes archiving and deletion, so
 * a failed git call must abort the run nonzero rather than emit empty
 * buckets that read as "nothing local" (docs/d229's receiver posture).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UNIT_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(UNIT_DIR, "local-changes.mjs");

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
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
	const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
	return res.stdout.trim();
}

test("a directory that is not a git repository is an error, not a clean report", () => {
	const dir = mkdtempSync(join(tmpdir(), "local-changes-nongit-"));
	try {
		const res = run(["--repo", dir]);
		assert.equal(res.status, 1, "a failed probe must abort the run nonzero");
		assert.ok(!res.stdout.includes("clean"), `stdout must not claim clean: ${res.stdout}`);
		assert.ok(res.stderr.includes("not a git repository"), res.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a clean repository still reports clean, and a dirty one still reports", () => {
	const dir = mkdtempSync(join(tmpdir(), "local-changes-repo-"));
	try {
		git(dir, ["init", "-q"]);
		const clean = run(["--repo", dir]);
		assert.equal(clean.status, 0, clean.stderr);
		assert.ok(clean.stdout.includes("clean"), clean.stdout);

		writeFileSync(join(dir, "f.txt"), "local\n");
		const dirty = run(["--repo", dir]);
		assert.equal(dirty.status, 0, dirty.stderr);
		assert.ok(!dirty.stdout.includes("clean"), dirty.stdout);
		assert.ok(dirty.stdout.includes("f.txt"), dirty.stdout);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
