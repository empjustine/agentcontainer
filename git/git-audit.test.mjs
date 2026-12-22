/**
 * @fileoverview git-audit.test.mjs — a repo whose probes fail is reported as a
 * probe error and fails the run. Before the probeErrors list, a `git status`
 * that failed left stdout empty and the repo was silently absent from `dirty`:
 * unknown read as clean, ahead of archiving or deletion.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UNIT_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(UNIT_DIR, "audit.mjs");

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

test("a repo whose probes fail is a probe error and fails the run", () => {
	const root = mkdtempSync(join(tmpdir(), "audit-probe-"));
	try {
		// A good clean clone beside a discovered repo whose `.git` is a
		// directory but not a gitdir: findCloneRoots sees the directory, and
		// every git call inside it fails.
		const good = join(root, "good");
		mkdirSync(good);
		git(good, ["init", "-q"]);
		mkdirSync(join(root, "broken", ".git"), { recursive: true });

		const res = run(["--root", root]);
		assert.equal(res.status, 1, "a failed probe must fail the audit");
		const report = JSON.parse(res.stdout);
		assert.ok(!report.dirty.includes("broken"), "a failed probe is unknown, not dirty");
		assert.ok(!report.detached.includes("broken"), "a failed probe is not a detached HEAD");
		assert.ok(report.probeErrors.length >= 1, "the probe failure must be reported");
		assert.ok(
			report.probeErrors.every((/** @type {{ path: string }} */ e) => e.path === "broken"),
			JSON.stringify(report.probeErrors),
		);
		assert.ok(
			report.probeErrors.some((/** @type {{ step: string }} */ e) => e.step === "status"),
			JSON.stringify(report.probeErrors),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a clean farm audits clean and exits zero", () => {
	const root = mkdtempSync(join(tmpdir(), "audit-clean-"));
	try {
		const good = join(root, "good");
		mkdirSync(good);
		git(good, ["init", "-q"]);
		const res = run(["--root", root]);
		assert.equal(res.status, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.deepEqual(report.probeErrors, []);
		assert.deepEqual(report.dirty, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
