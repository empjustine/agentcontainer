/**
 * @fileoverview 30-curate.mjs — curation: 07-model-entries.json -> the download
 * plan. It applies the quant-display rules, resolves each entry's projector,
 * shard fan and drafter from the committed repo manifests, and writes
 * lib/curated/<org>--<repo>.json — ONE repo's provisioning input.
 *
 * WHY it stops there (docs/d254): that plan is what 40-provision-models.py
 * fetches and what 80-generate-config.mjs checks its rendered paths against, so
 * a step between provisioning and rendering can exist at all. Nothing here reads
 * the host or the Hub, so a prep box curates with no GPU and no HF_HUB_CACHE:
 * the endpoint gate moved to 80, the only step that emits host-specific paths.
 *
 * Inputs, all committed: 07-model-entries.json (what is served), lib/hf-manifests/
 * (what each repo ships) and 05-repos.json (which repos this unit keeps — an
 * entry outside the listing warns, the entries still decide). Output: lib/curated/.
 * The quant-display decisions log at INFO (docs/d208), so a healthy run leaves
 * the WARN band empty.
 *
 * Usage: ./node-run.sh llm-local-inference/30-curate.mjs
 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { writeJsonArtifact } from "./lib/artifact.mjs";
import {
	DEFAULTS,
	entryShards,
	indexImageTokens,
	loadGgufFacts,
	pruneQuantDisplay,
	repoManifest,
	resolveEntryFiles,
} from "./lib/curation.mjs";
import { exitCodeOf, failure } from "./lib/failure.mjs";
import { logError, logInfo, logWarn, setLogTool } from "./lib/log.mjs";
import { shardOne } from "./lib/model-entries.mjs";

/** @typedef {import("./lib/curation.mjs").ManifestCache} ManifestCache */

/**
 * 05-repos.json — the repos this unit keeps: theirs are the Hub facts that get
 * refreshed and the cached bytes a prune leaves alone (docs/d254). It is the
 * only statement of in-scope, so the manifest refresh reads it and nothing
 * else; which of them serve is 07-model-entries.json's to declare.
 * @param {string} scriptDir this generator's own folder
 * @returns {Set<string>} repo ids
 */
function readRepos(scriptDir) {
	const path = join(scriptDir, "05-repos.json");
	let text;
	try {
		text = readFileSync(path, "utf-8");
	} catch (error) {
		// The read's errno answers the question the existence test used to ask,
		// and it can also say "unreadable", which the test reported as missing
		// (docs/d228).
		if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
			throw Object.assign(new Error("05-repos.json could not be read"), { path });
		}
		throw new Error(
			"05-repos.json is missing — it lists the repos whose facts this unit refreshes and whose bytes it keeps",
		);
	}
	const declared = JSON.parse(text);
	if (!Array.isArray(declared.repos)) {
		throw new Error("05-repos.json must carry a repos array");
	}
	return new Set(declared.repos);
}

/**
 * The model entries are AUTHORITATIVE about what is served: a repo with rows is
 * served, full stop. 05-repos.json states which repos this unit keeps and
 * cannot veto an entry (docs/d212, d254).
 *
 * WHY nothing here throws: the listing and the entries move independently, and
 * the first version of this check made a stale listing line a hard error — so
 * curating the manifest DOWN stopped generation, a bookkeeping file outvoting
 * the file it was derived from. Disagreement is REPORTED; the row edit is the
 * decision.
 * @param {Set<string>} listed repo ids from 05-repos.json
 * @param {Record<string, any>[]} rows the RAW models array
 * @returns {void}
 */
function validateRepos(listed, rows) {
	/** @type {string[]} */
	const unlisted = [];
	for (const row of rows) {
		const repo = row["hf-repo"].split(":")[0];
		if (!listed.has(repo) && !unlisted.includes(repo)) {
			unlisted.push(repo);
		}
	}
	for (const repo of unlisted) {
		logWarn(
			"the model entries serve a repo 05-repos.json does not list — its facts will not be refreshed and a prune may reclaim its bytes",
			{ repo },
		);
	}
}

/**
 * Fold one entry's FILES into its repo's curated record.
 *
 * WHY the resolved files and not the entry's own keys: they are exactly the files
 * 80-generate-config.mjs bakes paths for, so the provisioning list and the
 * serving list are ONE derivation. A curated file that re-derived the set from
 * the row would be a second source, and a projector is the case that bites — it
 * is a repo fact (resolveEntryFiles), never a model-entry key, so an
 * under-derived curated file lets a pruner erase a projector the emitted config
 * requires (docs/d218).
 *
 * WHY nothing here needs the hub (docs/d254): the names are repo-relative, and
 * the committed repo manifest is what proves they exist. Resolving the snapshot
 * dir is the renderer's job, which runs after provisioning.
 * @param {Map<string, {entries: Set<string>, files: Set<string>, optional: Set<string>}>} curated
 * @param {Set<string>} shipped the repo's committed manifest paths
 * @param {Record<string, any>} m one entry (with DEFAULTS applied and resolved)
 * @param {{model: string, shards: string[], mmproj: string|null, draft: string|null}} resolved
 *   repo-relative names from the committed manifest
 * @returns {void}
 */
function noteCurated(curated, shipped, m, resolved) {
	const repo = m["hf-repo"].split(":")[0];
	const files = [resolved.model, ...resolved.shards];
	if (resolved.mmproj) {
		files.push(resolved.mmproj);
	}
	if (resolved.draft) {
		files.push(resolved.draft);
	}
	const rec = curated.get(repo) ?? {
		entries: new Set(),
		files: new Set(),
		optional: new Set(),
	};
	rec.entries.add(m["hf-repo"]);
	for (const file of files) {
		rec.files.add(file);
	}
	const index = `${resolved.model}.index.json`;
	if (shipped.has(index)) {
		rec.optional.add(index);
	}
	curated.set(repo, rec);
}

/**
 * Write one curated manifest per served repo, and delete the ones whose repo
 * left the curated set — a stale file would keep a retired repo in the
 * provisioning loop, which a generated artifact must never do.
 * @param {string} curatedDir the curated-manifest directory
 * @param {Map<string, {entries: Set<string>, files: Set<string>, optional: Set<string>}>} curated
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @returns {void}
 */
function writeCurated(curatedDir, curated, manifests, libDir) {
	mkdirSync(curatedDir, { recursive: true });
	const written = new Set();
	const ordered = [...curated.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [repo, rec] of ordered) {
		const manifest = repoManifest(manifests, libDir, repo);
		const sizes = new Map(manifest.files.map((f) => [f.path, f.size ?? 0]));
		const files = [...rec.files].sort();
		const name = `${repo.replace("/", "--")}.json`;
		writeJsonArtifact(join(curatedDir, name), {
			repo,
			manifestCommit: manifest.commit,
			entries: [...rec.entries].sort(),
			files,
			optional: [...rec.optional].sort(),
			bytes: files.reduce((sum, file) => sum + (sizes.get(file) ?? 0), 0),
		});
		written.add(name);
	}
	for (const name of readdirSync(curatedDir)) {
		if (name.endsWith(".json") && !written.has(name)) {
			rmSync(join(curatedDir, name));
			logInfo("curated manifest removed (repo no longer served)", { file: name });
		}
	}
}

// --- orchestration ----------------------------------------------------------

/**
 * THE entry point: reads the entries once, derives the files each one serves and
 * writes the plan. Every input is a committed file, so a rerun is the only
 * recovery path — there is no argv and no env (docs/d212, d215).
 * @returns {void}
 */
function main() {
	setLogTool("llm-local-inference/curate");
	// d215: no accepted arguments. Ignoring argv would run the full effect
	// anyway: a stray --help once provisioned the whole catalog.
	if (process.argv.length > 2) {
		throw failure("usage: 30-curate.mjs   # takes no arguments", 64);
	}

	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const libDir = join(scriptDir, "lib");
	const curatedDir = join(libDir, "curated");
	/** @type {ManifestCache} */
	const manifests = new Map();
	const modelData = JSON.parse(
		readFileSync(join(scriptDir, "07-model-entries.json"), "utf-8"),
	);
	const imageTokens = indexImageTokens(modelData.models);
	validateRepos(readRepos(scriptDir), modelData.models);
	const entries = pruneQuantDisplay(modelData.models, {
		manifests,
		libDir,
		facts: loadGgufFacts(libDir),
	});
	const curated = new Map();

	for (const raw of entries) {
		const m = { ...DEFAULTS, ...raw };
		resolveEntryFiles(m, manifests, libDir, imageTokens);
		const repo = m["hf-repo"].split(":")[0];
		noteCurated(
			curated,
			new Set(repoManifest(manifests, libDir, repo).files.map((f) => f.path)),
			m,
			{
				model: shardOne(m.model),
				shards: entryShards(m, manifests, libDir),
				mmproj: m.mmproj ?? null,
				draft: m["model-draft"] ?? null,
			},
		);
	}
	writeCurated(curatedDir, curated, manifests, libDir);
	logInfo("curation done", { repos: curated.size, entries: entries.length });
}

if (import.meta.main) {
	try {
		main();
	} catch (error) {
		// One handler (docs/d225 R3): log once, set the status, return.
		const exitCode = exitCodeOf(error);
		if (exitCode === undefined) {
			logError("curation failed", {
				error: String(
					error instanceof Error ? (error.stack ?? error.message) : error,
				),
			});
			process.exitCode = 1;
		} else {
			// exitCodeOf only answers for this tree's own Error construct (d045).
			const failure = /** @type {{message: string, fields?: Record<string, unknown>}} */ (
				error
			);
			logError(failure.message, failure.fields ?? {});
			process.exitCode = exitCode;
		}
	}
}
