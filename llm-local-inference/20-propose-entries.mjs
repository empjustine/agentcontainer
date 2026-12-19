/**
 * @fileoverview 20-propose-entries.mjs — the promotion aid: the rows a candidate
 * repo could serve, or an undeclared quant a served repo has gained, offered
 * with the verdicts the flow would apply to them.
 *
 * Input is the two numbered surfaces plus each repo's committed manifest:
 * 05-repos.json (which repos this unit keeps), 07-model-entries.json (which of
 * them already serve, and which rows not to re-offer) and each repo's
 * lib/hf-manifests/ entry. Output is the {"models": [...]} fragment in the
 * entries file's own formatting, so a reviewed block pastes in as-is.
 *
 * WHY the annotations (docs/d254): the rules that decide which of these rows is
 * real — the display thresholds, the projector, the drafter — used to report only
 * at curation, two steps after the choice they inform. They come from
 * lib/curation.mjs here, so the offer carries its own objections: what curation
 * would hide and why, the projector the repo ships, the drafter and the macro it
 * implies, the bytes, the parameter count, whether the bytes are already cached,
 * and the Hub card to read before deciding.
 *
 * It still offers the RAW set (docs/d212): the display rules are applied at
 * curation, and a proposal that filtered here would pre-empt the decision. One
 * row is marked recommended — the heaviest quant that still leaves half the fleet
 * card for the KV cache — as a starting point, not a decision.
 *
 * Stdout is the fragment; the annotations are JSON log lines on stderr (docs/d045),
 * one candidate record per row. No flags: this is the whole job (docs/d212).
 *
 * Usage: ./node-run.sh llm-local-inference/20-propose-entries.mjs
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	FULL_PRECISION_MAX_VRAM_SHARE,
	bytesVramShare,
	factsCtxNative,
	loadGgufFacts,
	pruneQuantDisplay,
	repoMmproj,
	repoParamsEstimate,
} from "./lib/curation.mjs";
import { exitCodeOf, failure } from "./lib/failure.mjs";
import { logError, logInfo, setLogStream, setLogTool } from "./lib/log.mjs";
import { GGUF_SHARD_RE, QUANT_TOKEN_RE, mainGgufSizes } from "./lib/model-entries.mjs";

/** @typedef {import("./lib/curation.mjs").ManifestCache} ManifestCache */

/**
 * Drafter sidecars a repo may ship, and the spec macro each implies (docs/d206):
 * an MTP drafter emits one token at a time, dflash a whole block, dspark carries
 * its own type. The entry writes model-draft; the macro carries the span policy.
 * @type {ReadonlyArray<{prefix: RegExp, specType: string|null, macro: string}>}
 */
const DRAFTER_KINDS = [
	{ prefix: /(^|\/)mtp-/i, specType: null, macro: "${SPEC_MTP}" },
	{ prefix: /(^|\/)dflash-/i, specType: "draft-dflash", macro: "${SPEC_DFLASH}" },
	{ prefix: /(^|\/)dspark-/i, specType: "draft-dspark", macro: "${SPEC_DSPARK}" },
];

/**
 * The precision order a drafter is chosen in: a drafter's precision IS its
 * acceptance rate, so Q8_0 is a last resort rather than a default.
 * @type {readonly string[]}
 */
const DRAFTER_PRECISION = ["bf16", "f16", "f32", "q8_0", "q4_0"];

/**
 * The family macros a candidate row may reference: 03-llama-swap-core.json's
 * macros, minus the launcher, the span policies and the mode macro, which are
 * never a family's sampling flags.
 * @param {string} scriptDir this tool's own folder
 * @returns {string[]}
 */
function familyMacros(scriptDir) {
	const core = JSON.parse(
		readFileSync(join(scriptDir, "03-llama-swap-core.json"), "utf-8"),
	);
	const skip = new Set(["LLAMA_SERVER", "SPEC_MTP", "SPEC_DFLASH", "SPEC_DSPARK", "0text"]);
	return Object.keys(core.macros ?? {}).filter((name) => !skip.has(name));
}

/**
 * @param {string} model the entry's file name
 * @param {string[]} macros the family macros available
 * @returns {string|null} the macro whose name is a prefix of the model's own, or
 *   null — the offer names the reference it would use, and a family with none
 *   needs a macro written first
 */
function macroFor(model, macros) {
	/** @param {string} s */
	const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
	const name = norm(model.split("/").pop() ?? model);
	// Longest prefix wins: "qwen38" must beat "qwen3" when both exist.
	const hits = macros.filter((macro) => name.startsWith(norm(macro)));
	hits.sort((a, b) => b.length - a.length);
	// The binding's own spelling, not an interpolated value: the escaped dollar opens
	// a macro reference in the manifest (docs/d254).
	return hits.length > 0 ? `\${${hits[0]}}` : null;
}

/**
 * The shard-1 filename an entry must name, from the de-sharded manifest key: a
 * whole upload is its own name, a split one is reconstructed at 00001.
 * @param {Array<{path: string}>} files repo manifest files
 * @param {string} key de-sharded path
 * @returns {string}
 */
function shardOneName(files, key) {
	const candidates = files
		.map((f) => f.path)
		.filter((path) => path.replace(GGUF_SHARD_RE, ".gguf") === key);
	const whole = candidates.find((p) => !GGUF_SHARD_RE.test(p));
	if (whole !== undefined) {
		return whole;
	}
	const first = candidates.find((p) => /-00001-of-/.test(p));
	return first ?? key;
}

/**
 * A build variant of a quant, not a quant of its own: the ISTA repos ship
 * `...-IQ2_S.gguf` beside `...-IQ2_S-mtp.gguf`, and the trailing token of the
 * variant names the build, so a name-only reader labels it with the whole
 * filename (docs/d254 — a candidate the operator cannot paste is not an offer).
 * @type {RegExp}
 */
const VARIANT_RE = /-(mtp|dflash|dspark)\.gguf$/i;

/**
 * @param {string} model de-sharded or shard-1 GGUF path
 * @returns {string} the label to write after ":"
 */
function quantLabel(model) {
	const base = model.split("/").pop() ?? model;
	/** @type {RegExpExecArray|null} */
	let last = null;
	for (const m of base.matchAll(QUANT_TOKEN_RE)) {
		last = m;
	}
	if (last?.[1]) {
		return last[1];
	}
	return base.replace(GGUF_SHARD_RE, "").replace(/\.gguf$/i, "");
}


/**
 * The repo's committed manifest, or null when it has none. The read's own ENOENT
 * is the answer (docs/d228); without facts nothing can be proposed, and
 * 10-fetch-hf-manifests.py --repo is the fix (docs/d212).
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @returns {{files: Array<{path: string, size: number}>}|null}
 */
function manifestFor(libDir, repo) {
	const path = join(libDir, "hf-manifests", `${repo.replace("/", "--")}.json`);
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
			throw error;
		}
		return null;
	}
}

/**
 * The drafter a repo ships, highest precision first — the suggestion an entry's
 * model-draft needs, with the spec type and span macro it implies.
 * @param {Array<{path: string}>} files repo manifest files
 * @returns {{file: string, specType: string|null, macro: string}|null}
 */
function drafterFor(files) {
	/** @type {{file: string, specType: string|null, macro: string, rank: number}[]} */
	const found = [];
	for (const { path } of files) {
		const base = (path.split("/").pop() ?? path).toLowerCase();
		// The file, not its directory: Qwen4 ships `mtp-patch/mtp-patch-*.bin`,
		// whose directory name starts with mtp- but which is a patch, not a drafter.
		if (!base.endsWith(".gguf")) {
			continue;
		}
		const kind = DRAFTER_KINDS.find((k) => k.prefix.test(base));
		if (kind === undefined) {
			continue;
		}
		const rank = DRAFTER_PRECISION.findIndex((tag) => base.includes(tag));
		found.push({
			file: path,
			specType: kind.specType,
			macro: kind.macro,
			rank: rank < 0 ? DRAFTER_PRECISION.length : rank,
		});
	}
	found.sort((a, b) => a.rank - b.rank || (a.file < b.file ? -1 : 1));
	const best = found[0];
	return best
		? { file: best.file, specType: best.specType, macro: best.macro }
		: null;
}

/**
 * Whether the host cache already holds this file (any snapshot): the offer says
 * what the choice costs, and a repo already cached costs nothing to try.
 * @param {string} hubRoot the host HF hub cache root
 * @param {string} repo "org/repo"
 * @param {string} file repo-relative file name
 * @returns {boolean}
 */
function cached(hubRoot, repo, file) {
	const dir = join(hubRoot, `models--${repo.split("/").join("--")}`, "snapshots");
	let shas;
	try {
		shas = readdirSync(dir);
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
			throw error;
		}
		return false;
	}
	return shas.some((sha) => existsSync(join(dir, sha, file)));
}

/**
 * Annotate one repo's candidate rows, and return the raw fragment rows.
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @param {{manifests: ManifestCache, macros: string[], ggufFacts: Parameters<typeof factsCtxNative>[0], hubRoot: string}} context
 *   the run's shared inputs
 * @param {Record<string, any>[]} declared rows already in 07-model-entries.json
 *   for this repo; their quants are skipped so a served repo only offers NEW
 *   quants (Qwen4 gaining Q3_K) without re-offering rows already declared.
 * @returns {Record<string, string>[]}
 */
function proposeFor(libDir, repo, context, declared = []) {
	const manifest = manifestFor(libDir, repo);
	if (manifest === null) {
		logInfo("no committed repo manifest — run 10-fetch-hf-manifests.py --repo", { repo });
		return [];
	}
	const sizes = mainGgufSizes(manifest.files);
	/** @type {{row: {"hf-repo": string, model: string}, bytes: number}[]} */
	const candidates = [];
	for (const [key, bytes] of sizes) {
		// The plain build wins where a repo ships both: a row whose label is the
		// whole filename cannot be pasted as a ":quant", and two rows of one quant
		// would collide on the same id (docs/d210, d254).
		const base = key.replace(VARIANT_RE, ".gguf");
		if (base !== key && sizes.has(base)) {
			logInfo("variant skipped — the base build is on offer too", {
				repo,
				file: key,
				base,
			});
			continue;
		}
		const model = shardOneName(manifest.files, key);
		const label = quantLabel(base);
		candidates.push({ row: { "hf-repo": `${repo}:${label}`, model }, bytes });
	}
	const declaredLabels = new Set(declared.map((row) => String(row["hf-repo"])));
	const declaredModels = new Set(declared.map((row) => String(row.model)));
	const offered = candidates.filter(
		(c) =>
			!declaredLabels.has(c.row["hf-repo"]) && !declaredModels.has(c.row.model),
	);
	if (offered.length === 0) {
		return [];
	}
	// The rules run HERE, on the whole repo's offer, so a missing row is judged
	// in the same group as the rows that already serve (a lone missing full-
	// precision row must not look like a repo's only row). Only the undeclared
	// rows cross the boundary; every decision reads the full group's manifest.
	const visible = new Set(
		pruneQuantDisplay(candidates.map((c) => c.row), {
			manifests: context.manifests,
			libDir,
			facts: context.ggufFacts,
		}),
	);
	const projector = repoMmproj(context.manifests, libDir, repo);
	const drafter = drafterFor(manifest.files);
	const estimate = repoParamsEstimate(context.manifests, libDir, repo, context.ggufFacts);
	const card = `https://huggingface.co/${repo}`;
	// The count and its evidence, once per repo: a row's log line carries the
	// class, this line says whether the class was measured or inferred, on how
	// many witnesses, and which files were left out as outliers (docs/d276).
	logInfo("params estimate", {
		repo,
		paramsB: estimate.paramsB === null ? null : Math.round(estimate.paramsB * 10) / 10,
		source: estimate.source,
		spread: estimate.spread === null ? null : Math.round(estimate.spread * 100) / 100,
		excluded: estimate.excluded.map((path) => path.split("/").pop() ?? path),
	});

	for (const candidate of offered) {
		const share = bytesVramShare(candidate.bytes);
		logInfo("candidate", {
			repo,
			entry: candidate.row["hf-repo"],
			model: candidate.row.model,
			verdict: visible.has(candidate.row) ? "visible" : "hidden",
			gib: Math.round((candidate.bytes / 2 ** 30) * 10) / 10,
			cardShare: Math.round(share * 100) / 100,
			paramsB: estimate.paramsB === null ? null : Math.round(estimate.paramsB * 10) / 10,
			paramsSource: estimate.source,
			projector: projector ?? "text-only",
			drafter: drafter?.file ?? null,
			specType: drafter?.specType ?? null,
			macro: macroFor(candidate.row.model, context.macros),
			drafterMacro: drafter?.macro ?? null,
			cached: cached(context.hubRoot, repo, candidate.row.model),
			ctxNative: factsCtxNative(context.ggufFacts, candidate.row) ?? null,
			card,
		});
	}
	// The starting point, not the decision: the heaviest visible row that still
	// leaves half the fleet card for the KV cache, else the smallest visible one.
	const visibleCandidates = offered.filter((c) => visible.has(c.row));
	const fitting = visibleCandidates
		.filter((c) => bytesVramShare(c.bytes) <= FULL_PRECISION_MAX_VRAM_SHARE)
		.sort((a, b) => b.bytes - a.bytes);
	const smallest = visibleCandidates.sort((a, b) => a.bytes - b.bytes)[0];
	const pick = fitting[0] ?? smallest;
	if (pick !== undefined) {
		logInfo("recommended", {
			entry: pick.row["hf-repo"],
			gib: Math.round((pick.bytes / 2 ** 30) * 10) / 10,
			// The reason differs, so the offer cannot claim a fit it did not find.
			why:
				fitting.length > 0
					? "the heaviest row inside half the fleet card"
					: "no row fits half the card — the smallest on offer",
			card,
		});
	}
	return offered.map((c) => c.row);
}

/**
 * Every candidate repo's rows, plus the undeclared quants of repos that already
 * serve, with the annotations emitted as log lines. A served repo proposes only
 * rows it does not declare yet — re-offering its existing quants would flood the
 * fragment, while a new quant (Qwen4 gaining Q3_K) must still be suggestible.
 * @param {string} scriptDir this tool's own folder, where the numbered surfaces sit
 * @returns {Record<string, string>[]}
 */
function propose(scriptDir) {
	const libDir = join(scriptDir, "lib");
	/** @type {string[]} */
	const listed = JSON.parse(
		readFileSync(join(scriptDir, "05-repos.json"), "utf-8"),
	).repos;
	/** @type {Map<string, Record<string, any>[]>} */
	const declaredByRepo = new Map();
	for (const row of JSON.parse(
		readFileSync(join(scriptDir, "07-model-entries.json"), "utf-8"),
	).models) {
		const repo = String(row["hf-repo"]).split(":")[0];
		const rows = declaredByRepo.get(repo) ?? [];
		rows.push(row);
		declaredByRepo.set(repo, rows);
	}
	const context = {
		/** @type {ManifestCache} */
		manifests: new Map(),
		macros: familyMacros(scriptDir),
		ggufFacts: loadGgufFacts(libDir),
		hubRoot:
			process.env.HF_HUB_CACHE ??
			join(
				process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
				"huggingface",
				"hub",
			),
	};
	/** @type {Record<string, string>[]} */
	const entries = [];
	for (const repo of [...listed].sort()) {
		entries.push(...proposeFor(libDir, repo, context, declaredByRepo.get(repo) ?? []));
	}
	return entries;
}

/**
 * The fragment is tab-indented to match 07-model-entries.json, so a reviewed
 * block pastes into the models array without reformatting.
 * @param {Record<string, string>[]} entries
 * @returns {string}
 */
function render(entries) {
	return `${JSON.stringify({ models: entries }, null, "\t")}\n`;
}

/**
 * THE entry point: reads argv/env and writes the fragment to stdout.
 * @returns {void}
 */
function main() {
	setLogTool("llm-local-inference/propose-entries");
	// d215: no accepted arguments. Ignoring argv would run the full effect
	// anyway: a stray --help once provisioned the whole catalog.
	if (process.argv.length > 2) {
		throw failure("usage: 20-propose-entries.mjs   # takes no arguments", 64);
	}
	// stdout carries the fragment, so the log lines move beside it (log.mjs's
	// setLogStream exists for exactly this).
	setLogStream(process.stderr);

	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const proposed = propose(scriptDir);
	process.stdout.write(render(proposed));
	logInfo("proposal written", {
		entries: proposed.length,
		repos: new Set(proposed.map((e) => String(e["hf-repo"]).split(":")[0])).size,
	});
}

if (import.meta.main) {
	try {
		main();
	} catch (error) {
		// One handler (docs/d225 R3): log once, set the status, return.
		const exitCode = exitCodeOf(error);
		if (exitCode === undefined) {
			logError("proposal failed", {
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

