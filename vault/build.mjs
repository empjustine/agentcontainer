/**
 * @fileoverview build.mjs — the vault unit's build entry: obtain the CLI that
 * this host's env chain runs (docs/d255).
 *
 * One target, "infisical", and it registers on Termux only. That is a host
 * fact, not a flag: Termux has no official release binary and no mise, so the
 * CLI must be compiled there, while a dev host takes it from mise or a release
 * artifact and builds nothing. A host where no target registers exits 91 with
 * the alternative named — the entry never pretends it has work.
 *
 * It replaces the "termux-provisioning" stage that estige/build.mjs used to run
 * first: a build entry must not provision another unit's dependencies
 * (docs/d113), and estige needs nothing from here. Device provisioning is its
 * own command now, which is what a unit that owns secrets should have had.
 *
 * WHY the child's streams are inherited rather than captured: this entry runs
 * ONE serial step, so the line-interleaving problem the per-unit builders solve
 * with a capture layer cannot arise, and provision-infisical.sh already emits
 * the structured records itself (docs/d045).
 *
 * Usage: ./node-run.sh vault/build.mjs            # every registered target
 *        ./node-run.sh vault/build.mjs infisical # just this one
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const provisioning = join(here, "provision-infisical.sh");

/**
 * Severity bands per level (docs/d151): the three this entry emits sit on their
 * band's floor. No wider table — a level this file does not emit is not a level
 * it should be able to name.
 * @type {Record<string, number>}
 */
const SEVERITY = { info: 9, warn: 13, error: 17 };

/**
 * One record per line on stdout: the event leads, the bookkeeping trails it
 * (docs/d151). The full JSON kernel the other units carry would be overkill for
 * three messages, so this writes the same field order directly.
 * @param {keyof typeof SEVERITY} level
 * @param {string} msg
 * @param {Record<string, string>} [fields]
 * @returns {void}
 */
function emit(level, msg, fields = {}) {
	const record = {
		msg,
		...fields,
		ts: Date.now(),
		severityNumber: SEVERITY[level],
		tool: "vault/build",
	};
	process.stdout.write(`${JSON.stringify(record)}\n`);
}

/**
 * Is this Termux? $PREFIX is the platform's own answer — the same test
 * dev-tools.sh and provision-infisical.sh make — so no flag can disagree with
 * it.
 * @returns {boolean}
 */
function isTermux() {
	return /\/com\.termux\//.test(process.env.PREFIX ?? "");
}

/**
 * @param {string} script
 * @returns {Promise<boolean>} success
 */
async function runScript(script) {
	return await new Promise((resolve) => {
		const child = spawn("sh", [script], { stdio: ["ignore", "inherit", "inherit"] });
		child.on("close", (code) => resolve(code === 0));
		child.on("error", (error) => {
			emit("error", "could not start the provisioning script", {
				script,
				error: String(error),
			});
			resolve(false);
		});
	});
}

/**
 * @returns {Promise<void>}
 */
async function main() {
	const requested = process.argv.slice(2);
	const known = isTermux() ? ["infisical"] : [];
	const unknown = requested.filter((name) => !known.includes(name));
	if (unknown.length > 0) {
		emit("error", "unknown build target", {
			unknown: unknown.join(","),
			known: known.length > 0 ? known.join(",") : "(none on this host)",
		});
		process.exitCode = 94;
		return;
	}
	if (known.length === 0) {
		emit("error", "nothing to build: no registered target", {
			reason: "not Termux — the CLI comes from mise or a release binary here",
			hint: "./vault/environment.sh names the alternatives",
		});
		process.exitCode = 91;
		return;
	}

	const selected = requested.length > 0 ? requested : known;
	emit("info", "building", { targets: selected.join(",") });
	let failed = 0;
	for (const target of selected) {
		emit("info", "building", { target });
		if (!(await runScript(provisioning))) {
			failed += 1;
			emit("error", "build failed", { target });
		}
	}
	if (failed > 0) {
		process.exitCode = 1;
		return;
	}
	emit("info", "build complete", { targets: String(selected.length) });
}

await main();
