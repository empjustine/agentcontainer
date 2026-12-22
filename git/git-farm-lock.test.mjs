/**
 * @fileoverview The node side of the farm mutation lock (docs/d121). The lock
 * itself stays in `git/farm-lock.sh` — node only names it, probes it, and
 * reads/writes the holder description. These tests pin the two things that
 * could silently rot: the path rule (a hand copy, asserted against the shell
 * function that stays authoritative) and the "probe the truth, not a file's
 * existence" rule.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	farmMutationLockPath,
	probeFarmMutationLock,
	readLockHolder,
	writeLockStatus,
} from "./lib/farm-lock.mjs";

const UNIT_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * The shell copy's answer, for the same environment.
 * @param {Record<string, string>} env
 */
function shellLockPath(env) {
	return execFileSync(
		"sh",
		["-c", ". ./farm-lock.sh && farm_mutation_lock_path"],
		{ cwd: UNIT_DIR, env: { ...process.env, ...env }, encoding: "utf8" },
	);
}

test("the path rule agrees with farm-lock.sh — XDG runtime dir", () => {
	const env = { XDG_RUNTIME_DIR: "/run/user/1234" };
	assert.equal(farmMutationLockPath({ env, uid: 1234 }), shellLockPath(env));
});

test("the path rule agrees with farm-lock.sh — private per-user fallback dir", () => {
	// The fallback is a per-user DIRECTORY under TMPDIR (created 0700,
	// verified not-a-link and owner-chmodded), not a predictable file name in
	// shared /tmp: a pre-created symlink there would be followed by exec 9>
	// and writeFileSync. Both copies must agree, so the test uses the
	// process's own uid — the shell's `id -u` — and a scratch TMPDIR.
	const base = mkdtempSync(join(tmpdir(), "farm-lock-path-"));
	try {
		const env = { XDG_RUNTIME_DIR: "", TMPDIR: base };
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		const path = farmMutationLockPath({ env, uid });
		assert.equal(path, shellLockPath(env));
		assert.match(path, new RegExp(`agentcontainer-${uid}/agentcontainer-farm-mutation\\.lock$`));
		// The fallback directory is private to the user.
		assert.equal(statSync(dirname(path)).mode & 0o077, 0);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("a pre-created symlink at the fallback directory is refused by both copies", () => {
	const base = mkdtempSync(join(tmpdir(), "farm-lock-link-"));
	try {
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		const elsewhere = join(base, "elsewhere");
		mkdirSync(elsewhere);
		// A symlink where the private directory belongs: mkdir -p follows it,
		// so the not-a-link check is what refuses it.
		symlinkSync(elsewhere, join(base, `agentcontainer-${uid}`));
		const env = { XDG_RUNTIME_DIR: "", TMPDIR: base };
		assert.throws(() => farmMutationLockPath({ env, uid }), /symlink/);
		assert.throws(() => shellLockPath(env), /refusing to lock/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("a free lock probes free, and a held one probes held", async () => {
	const dir = mkdtempSync(join(tmpdir(), "farm-lock-"));
	const lock = join(dir, "mutation.lock");
	// Hold it the way the shell does (flock's fd mode) from ANOTHER process:
	// the probe must see a foreign holder, not its own file descriptor, which
	// is the whole reason the status file cannot answer this question.
	// `; :` is load-bearing, not noise: a POSIX shell exec-replaces itself with
	// the sole command of `-c`, so without it the pid below IS the `sleep` and
	// SIGTERM drops the lock instead of leaving a child holding fd 9 (measured
	// on dash, which every test host here runs as /bin/sh).
	const holder = spawn(
		"sh",
		["-c", `exec 9>"${lock}" && flock 9 && echo held && sleep 30; :`],
		// Its own process group: the holder is `sh` PLUS the `sleep` that
		// inherited fd 9, so killing sh alone would leave the lock held.
		{ stdio: ["ignore", "pipe", "ignore"], detached: true },
	);
	try {
		await new Promise((resolve, reject) => {
			holder.stdout.on("data", resolve);
			holder.on("error", reject);
		});
		assert.equal(probeFarmMutationLock(lock), "held");
		holder.kill("SIGTERM");
		await new Promise((resolve) => {
			holder.on("exit", resolve);
		});
		assert.equal(probeFarmMutationLock(lock), "held", "sleep still holds fd 9");
		if (holder.pid !== undefined) {
			process.kill(-holder.pid, "SIGKILL");
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 100);
		});
		assert.equal(probeFarmMutationLock(lock), "free", "a dead holder frees it");
	} finally {
		if (holder.pid !== undefined) {
			try {
				process.kill(-holder.pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the holder description round-trips and is cleared without the lock", () => {
	const dir = mkdtempSync(join(tmpdir(), "farm-lock-"));
	const lock = join(dir, "mutation.lock");
	try {
		assert.equal(readLockHolder(lock), null, "no status file → no holder");
		writeLockStatus(lock, { tool: "farm-tool", detail: "upsert_repo URL" });
		const holder = readLockHolder(lock);
		assert.equal(holder?.tool, "farm-tool");
		assert.equal(holder?.detail, "upsert_repo URL");
		assert.equal(holder?.pid, process.pid);
		assert.match(
			String(holder?.started),
			/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
		);
		// A half-written status file must not throw: the flock state above it
		// is still the answer.
		writeFileSync(`${lock}.status`, "{not json");
		assert.equal(readLockHolder(lock), null);
		assert.match(readFileSync(`${lock}.status`, "utf8"), /not json/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
