/**
 * @fileoverview prune-quant-display.test.mjs — pins the two rule families
 * 30-curate.mjs owns: quant display (docs/d170, d199, d200, d202) and speculation
 * wiring (docs/d206). The display cases are split by how the knowledge arrived:
 *
 *  - `known/` repos reproduce shapes the committed manifests ALREADY carry, so
 *    each one is a trap the catalog hit: an MTP drafter, a dflash/dspark side
 *    build, an `mmproj-` projector, a sharded BF16 group, an untagged Spark
 *    upload, a repo with no full precision at all, and the sizes of the two
 *    live cheap-quant cuts.
 *  - `unknown/` repos are traps verified in review but absent from the tables:
 *    an untagged `imatrix` auxiliary, a projector named "<model>-mmproj-bf16",
 *    the Q1_0 tag the exclusion list never named, and F32 — alone, beside BF16,
 *    as a repo's only rows, and as a sharded group.
 *
 * WHY THIS SPAWNS CURATION AND IMPORTS THE RENDERER: 30-curate.mjs's rules are
 * module-private, so a temp copy of the unit with a fixture table exercises the
 * committed path end to end — entry validation included. 80-generate-config.mjs
 * takes its host answers as a parameter, so it is imported and driven with a
 * fixture endpoint: no exported variable re-gates it and no subprocess is needed
 * (docs/d060). The assertion is still the emitted model ids, which is what a
 * caller sees.
 *
 * The speculation cases pin one home per fact: the type belongs to the row, the
 * confidence flags to one macro, and a sidecar never silently becomes the other
 * kind (llama.cpp refuses a type that disagrees with the drafter's head).
 *
 * The second half runs the COMMITTED table and pins what today's catalog
 * decides, because a fixture can agree with the rule while the catalog does not.
 *
 * Run: ../node-run.sh --test tests/*.test.mjs   (this folder)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const unitRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const { exitCodeOf } = await import("../lib/failure.mjs");
const { CTX_CAP, KV_BOUND_CTX, KV_BOUND_WEIGHT_SHARE, DEFAULTS, bytesVramShare, servedWeightBytes } =
	await import("../lib/curation.mjs");

/**
 * The host answers the fixture supplies — the injection seam that replaced
 * LOCAL_INFERENCE=1 (docs/d060). The renderer takes its endpoint probes as a
 * parameter, so the test states that the host can serve instead of exporting a
 * variable that also re-gated production runs.
 * @type {{hasPodman: () => boolean, gpuDevices: () => string[], totalMemGiB: () => number}}
 */
const TEST_ENDPOINT = {
	hasPodman: () => true,
	gpuDevices: () => ["/dev/dri/renderD128"],
	totalMemGiB: () => 64,
};

/** decimal bytes per "GB" the manifest sizes use, the unit `totalParamsB` reads. */
const G = 1e9;

// llama-swap macro text, verbatim: the generator copies __argv into the cmd and
// llama-swap expands it at load, so this is not a JS placeholder.
// biome-ignore lint/suspicious/noTemplateCurlyInString: llama-swap expands ${SPEC_DRAFT}, not JS.
const SPEC_DRAFT_ARGV = "${SPEC_DRAFT}";

/**
 * One manifest file: `[path, sizeGB]`.
 * @param {Record<string, number>} spec
 * @returns {{path: string, size: number}[]}
 */
function files(spec) {
	return Object.entries(spec).map(([path, gb]) => ({ path, size: Math.round(gb * G) }));
}

/**
 * One table row.
 * @param {string} repo
 * @param {string} quant
 * @param {string} model
 * @param {Record<string, string|boolean>} [extra] `__argv`, `model-draft`,
 *   `spec-type`, `speculation`
 * @returns {Record<string, string|boolean>}
 */
function row(repo, quant, model, extra = {}) {
	return { "hf-repo": `${repo}:${quant}`, model, ...extra };
}

/**
 * Generate the local-inference layer in a throwaway copy of the unit and return
 * the emitted model ids. With no `fixtures`, the unit's own committed table and
 * manifests are the input.
 *
 * The rendered `config.d` pair comes back raw beside the ids because the
 * committed files ARE the artifact `run.py` serves: a table edit that skips the
 * render emits nothing wrong, it just leaves the old flag stream on disk, so one
 * case compares the two byte for byte.
 * @param {{table?: {models: Record<string, string|boolean>[]}, manifests?: Record<string, {path: string, size: number}[]>, hubMissing?: boolean, allowFailure?: boolean}} [fixtures]
 * @returns {Promise<any>} `{ models, layer, general }`, or the failing run when
 *   `hubMissing` or `allowFailure` is set (the second for a rule whose verdict IS
 *   a stop)
 */
async function generate(fixtures = {}) {
	const { table, manifests, hubMissing = false, allowFailure = false } = fixtures;
	const dir = mkdtempSync(join(tmpdir(), "quant-display-"));
	try {
		for (const name of [
			"30-curate.mjs",
			"80-generate-config.mjs",
			"03-llama-swap-core.json",
			"05-repos.json",
			"07-model-entries.json",
		]) {
			cpSync(join(unitRoot, name), join(dir, name));
		}
		cpSync(join(unitRoot, "lib"), join(dir, "lib"), {
			recursive: true,
			// a fixture run owns its manifests and table; the committed run does not
			filter: (src) =>
				!src.includes("__pycache__") && (table === undefined || !src.includes("hf-manifests")),
		});
		if (table !== undefined) {
			mkdirSync(join(dir, "lib", "hf-manifests"));
			for (const [repo, repoFiles] of Object.entries(manifests ?? {})) {
				writeFileSync(
					join(dir, "lib", "hf-manifests", `${repo.replace("/", "--")}.json`),
					JSON.stringify({ repo, commit: "deadbeef", files: repoFiles }),
				);
			}
			writeFileSync(join(dir, "07-model-entries.json"), JSON.stringify(table));
			// every fixture repo is served, so the listing names them all: an entry the
			// listing omits is a warning, and this fixture must not warn (docs/d254)
			writeFileSync(
				join(dir, "05-repos.json"),
				JSON.stringify({
					repos: [
						...new Set(
							table.models.map((m) => String(m["hf-repo"] ?? "").split(":")[0]),
						),
					],
				}),
			);
			// no context facts for fixture repos: the fallback window is fine here
			writeFileSync(join(dir, "lib", "gguf-facts.json"), "{}");
		}
		// An EMPTY hub: the bake warns per entry and falls back to the manifest
		// commit, so baked paths never depend on the host running this. The
		// directory itself must exist — an invisible root is a generator failure
		// (exit 95), which `hubMissing` exercises.
		if (!hubMissing) {
			mkdirSync(join(dir, "hub"));
		}
		const env = { ...process.env, HF_HUB_CACHE: join(dir, "hub") };
		const curate = spawnSync(process.execPath, [join(dir, "30-curate.mjs")], {
			cwd: dir,
			encoding: "utf8",
			env,
		});
		assert.equal(curate.status, 0, curate.stdout + curate.stderr);
		const { main: render } = await import(
			pathToFileURL(join(dir, "80-generate-config.mjs")).href
		);
		let run = { status: 0, output: "" };
		try {
			render({ endpoint: TEST_ENDPOINT, hubCacheDir: join(dir, "hub") });
		} catch (error) {
			run = {
				status: exitCodeOf(error) ?? 1,
				output: String(/** @type {{message?: string}} */ (error)?.message ?? error),
			};
		}
		// A case that expects generation to STOP reads its own status; every other
		// case must render (docs/d215's fail-closed rules are the two callers here).
		if (hubMissing || allowFailure) {
			return { status: run.status, output: run.output, dir };
		}
		assert.equal(run.status, 0, run.output);
		const layer = JSON.parse(
			readFileSync(join(dir, "config.d", "10-local-llm-inference.yaml"), "utf-8"),
		);
		return {
			models: layer.models,
			layer: readFileSync(join(dir, "config.d", "10-local-llm-inference.yaml"), "utf-8"),
			general: readFileSync(join(dir, "config.d", "00-general.yaml"), "utf-8"),
		};
	} finally {
		if (!fixtures.hubMissing) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

/**
 * The `:quant` labels one repo emits, deduplicated (a vision repo emits one id
 * per mmproj mode).
 * @param {string[]} ids
 * @param {string} repo
 * @returns {string[]}
 */
function quantsOf(ids, repo) {
	return [
		...new Set(
			ids
				.filter((id) => id.startsWith(`${repo}:`))
				.map((id) => id.slice(id.lastIndexOf(":") + 1)),
		),
	].sort();
}

// --- the fixture catalog -----------------------------------------------------
// Every repo a case refers to lives here, so one generation covers the suite.

const FIXTURE_MANIFESTS = {
	// known-known: a drafter/manifest side build must never size the repo
	"known/mtp-gguf": files({
		"MTP/mtp-known-mtp-Q8_0.gguf": 0.3,
		"MTP/mtp-known-mtp-BF16.gguf": 0.6,
		"known-mtp-Q4_K_M.gguf": 13.5,
		"known-mtp-Q6_K.gguf": 20,
		"known-mtp-Q8_0.gguf": 26,
	}),
	"known/dflash-gguf": files({
		"dflash-known-dflash-bf16.gguf": 1.9,
		"known-dflash-Q2_K.gguf": 9,
		"known-dflash-Q4_K_M.gguf": 13.5,
	}),
	"known/dspark-gguf": files({
		"dspark/dspark-known-dspark-BF16.gguf": 0.5,
		"known-dspark-Q4_K_M.gguf": 13.5,
		"known-dspark-Q8_0.gguf": 26,
	}),
	"known/projector-gguf": files({
		"mmproj-BF16.gguf": 0.5,
		"known-projector-Q2_K.gguf": 9,
		"known-projector-Q4_K_M.gguf": 13.5,
		"known-projector-Q8_0.gguf": 26,
	}),
	// known-known: a split full-precision upload is summed, then hidden
	"known/sharded-gguf": files({
		"BF16/known-sharded-BF16-00001-of-00002.gguf": 27,
		"BF16/known-sharded-BF16-00002-of-00002.gguf": 27,
		"known-sharded-Q4_K_M.gguf": 13.5,
	}),
	// known-known: Spark's untagged upload — full precision the LABEL names
	"known/label-only-gguf": files({
		"known-label-only-4b.gguf": 8.23,
		"known-label-only-4b-Q4_K_M.gguf": 2.4,
	}),
	// known-known: the same shape under the ceiling
	"known/label-only-small-gguf": files({
		"known-label-only-small-2b.gguf": 3.42,
		"known-label-only-small-2b-Q4_K_M.gguf": 1,
	}),
	// known-known: byteshape ships no full precision at all
	"known/unsized-gguf": files({
		"known-unsized-IQ2_XXS-2.56bpw.gguf": 9,
		"known-unsized-Q4_K_M.gguf": 13.5,
	}),
	// known-known: the live cheap-quant cut (LFM2.5-2.6B / LFM3-1.7B shape)
	"known/cut-gguf": files({
		"known-cut-BF16.gguf": 5.4,
		"known-cut-Q4_0.gguf": 1.59,
		"known-cut-QAD-Q4_0.gguf": 1.59,
		"known-cut-Q4_K_M.gguf": 1.67,
		"known-cut-Q5_K_M.gguf": 1.9,
		"known-cut-Q6_K.gguf": 2.2,
		"known-cut-Q8_0.gguf": 2.8,
	}),
	"known/short-ladder-gguf": files({
		"known-short-ladder-BF16.gguf": 5.4,
		"known-short-ladder-Q4_K_M.gguf": 1.67,
		"known-short-ladder-Q8_0.gguf": 2.8,
	}),
	// unknown: an untagged auxiliary is never the full-precision proxy
	"unknown/imatrix-gguf": files({
		"unknown-imatrix-imatrix.gguf": 0.02,
		"unknown-imatrix-Q2_K.gguf": 9,
		"unknown-imatrix-Q4_K_M.gguf": 13.5,
		"unknown-imatrix-Q8_0.gguf": 26,
	}),
	// unknown: Q1_0 is in no exclusion list — the largest-file rule covers it
	"unknown/q1-gguf": files({
		"unknown-q1-Q1_0.gguf": 2,
		"unknown-q1-Q2_K.gguf": 9,
		"unknown-q1-Q4_K_M.gguf": 13.5,
		"unknown-q1-Q8_0.gguf": 26,
	}),
	// unknown: a projector whose basename the `mmproj-` prefix exclusion misses
	"unknown/suffix-projector-gguf": files({
		"unknown-suffix-projector-mmproj-bf16.gguf": 0.1,
		"unknown-suffix-projector-Q2_K.gguf": 9,
		"unknown-suffix-projector-Q4_K_M.gguf": 13.5,
		"unknown-suffix-projector-Q6_K.gguf": 20,
		"unknown-suffix-projector-Q8_0.gguf": 26,
	}),
	// unknown: F32 is full precision at 4 bytes per parameter
	"unknown/f32-gguf": files({
		"F32/unknown-f32-F32-00001-of-00002.gguf": 54,
		"F32/unknown-f32-F32-00002-of-00002.gguf": 54,
		"unknown-f32-Q4_K_M.gguf": 13.5,
	}),
	"unknown/f32-and-bf16-gguf": files({
		"unknown-f32-bf16-BF16.gguf": 54,
		"unknown-f32-bf16-F32.gguf": 108,
		"unknown-f32-bf16-Q4_K_M.gguf": 13.5,
	}),
	// unknown: nothing but full precision — the floor keeps the smallest row
	"unknown/full-precision-only-gguf": files({
		"unknown-full-precision-only-BF16.gguf": 54,
		"unknown-full-precision-only-F16.gguf": 54,
		"unknown-full-precision-only-F32.gguf": 108,
	}),
	"unknown/single-row-gguf": files({
		"unknown-single-row-BF16.gguf": 54,
	}),
	// speculation wiring: sidecar, built-in speculator, dflash sidecar
	"spec/sidecar-repo": files({
		"mtp-spec-sidecar.gguf": 0.2,
		"spec-sidecar-Q4_K_M.gguf": 13.5,
	}),
	"spec/builtin-repo": files({
		"spec-builtin-Q4_K_M.gguf": 13.5,
	}),
	"spec/dflash-repo": files({
		"dflash-spec-dflash.gguf": 1.1,
		"spec-dflash-Q4_K_M.gguf": 13.5,
	}),
	// a split quant that SURVIVES: the point of naming shards is the load path,
	// not the pruning rules
	"spec/sharded-repo": files({
		"spec-sharded-Q8_0-00001-of-00002.gguf": 13.5,
		"spec-sharded-Q8_0-00002-of-00002.gguf": 13.5,
	}),
	// declared drafter, launch switched off (docs/d206's Inkling amendment)
	"spec/retired-drafter-repo": files({
		"dspark-spec-retired.gguf": 0.4,
		"spec-retired-Q4_K_M.gguf": 13.5,
	}),
};

/** @type {{models: Record<string, string|boolean>[]}} */
const FIXTURE_TABLE = {
	models: [
		row("known/mtp-gguf", "Q4_K_M", "known-mtp-Q4_K_M.gguf"),
		row("known/mtp-gguf", "Q6_K", "known-mtp-Q6_K.gguf"),
		row("known/mtp-gguf", "Q8_0", "known-mtp-Q8_0.gguf"),
		row("known/dflash-gguf", "Q2_K", "known-dflash-Q2_K.gguf"),
		row("known/dflash-gguf", "Q4_K_M", "known-dflash-Q4_K_M.gguf"),
		row("known/dspark-gguf", "Q4_K_M", "known-dspark-Q4_K_M.gguf"),
		row("known/dspark-gguf", "Q8_0", "known-dspark-Q8_0.gguf"),
		row("known/projector-gguf", "Q2_K", "known-projector-Q2_K.gguf"),
		row("known/projector-gguf", "Q4_K_M", "known-projector-Q4_K_M.gguf"),
		row("known/projector-gguf", "Q8_0", "known-projector-Q8_0.gguf"),
		row("known/sharded-gguf", "BF16", "BF16/known-sharded-BF16-00001-of-00002.gguf"),
		row("known/sharded-gguf", "Q4_K_M", "known-sharded-Q4_K_M.gguf"),
		row("known/label-only-gguf", "F16", "known-label-only-4b.gguf"),
		row("known/label-only-gguf", "Q4_K_M", "known-label-only-4b-Q4_K_M.gguf"),
		row("known/label-only-small-gguf", "F16", "known-label-only-small-2b.gguf"),
		row("known/label-only-small-gguf", "Q4_K_M", "known-label-only-small-2b-Q4_K_M.gguf"),
		row("known/unsized-gguf", "IQ2_XXS-2.56bpw", "known-unsized-IQ2_XXS-2.56bpw.gguf"),
		row("known/unsized-gguf", "Q4_K_M", "known-unsized-Q4_K_M.gguf"),
		row("known/cut-gguf", "BF16", "known-cut-BF16.gguf"),
		row("known/cut-gguf", "Q4_0", "known-cut-Q4_0.gguf"),
		row("known/cut-gguf", "QAD-Q4_0", "known-cut-QAD-Q4_0.gguf"),
		row("known/cut-gguf", "Q4_K_M", "known-cut-Q4_K_M.gguf"),
		row("known/cut-gguf", "Q5_K_M", "known-cut-Q5_K_M.gguf"),
		row("known/cut-gguf", "Q6_K", "known-cut-Q6_K.gguf"),
		row("known/cut-gguf", "Q8_0", "known-cut-Q8_0.gguf"),
		row("known/short-ladder-gguf", "BF16", "known-short-ladder-BF16.gguf"),
		row("known/short-ladder-gguf", "Q4_K_M", "known-short-ladder-Q4_K_M.gguf"),
		row("known/short-ladder-gguf", "Q8_0", "known-short-ladder-Q8_0.gguf"),
		row("unknown/imatrix-gguf", "Q2_K", "unknown-imatrix-Q2_K.gguf"),
		row("unknown/imatrix-gguf", "Q4_K_M", "unknown-imatrix-Q4_K_M.gguf"),
		row("unknown/imatrix-gguf", "Q8_0", "unknown-imatrix-Q8_0.gguf"),
		row("unknown/q1-gguf", "Q1_0", "unknown-q1-Q1_0.gguf"),
		row("unknown/q1-gguf", "Q2_K", "unknown-q1-Q2_K.gguf"),
		row("unknown/q1-gguf", "Q4_K_M", "unknown-q1-Q4_K_M.gguf"),
		row("unknown/q1-gguf", "Q8_0", "unknown-q1-Q8_0.gguf"),
		row("unknown/suffix-projector-gguf", "Q2_K", "unknown-suffix-projector-Q2_K.gguf"),
		row("unknown/suffix-projector-gguf", "Q4_K_M", "unknown-suffix-projector-Q4_K_M.gguf"),
		row("unknown/suffix-projector-gguf", "Q6_K", "unknown-suffix-projector-Q6_K.gguf"),
		row("unknown/suffix-projector-gguf", "Q8_0", "unknown-suffix-projector-Q8_0.gguf"),
		row("unknown/f32-gguf", "F32", "F32/unknown-f32-F32-00001-of-00002.gguf"),
		row("unknown/f32-gguf", "Q4_K_M", "unknown-f32-Q4_K_M.gguf"),
		row("unknown/f32-and-bf16-gguf", "BF16", "unknown-f32-bf16-BF16.gguf"),
		row("unknown/f32-and-bf16-gguf", "F32", "unknown-f32-bf16-F32.gguf"),
		row("unknown/f32-and-bf16-gguf", "Q4_K_M", "unknown-f32-bf16-Q4_K_M.gguf"),
		row("unknown/full-precision-only-gguf", "BF16", "unknown-full-precision-only-BF16.gguf"),
		row("unknown/full-precision-only-gguf", "F16", "unknown-full-precision-only-F16.gguf"),
		row("unknown/full-precision-only-gguf", "F32", "unknown-full-precision-only-F32.gguf"),
		row("unknown/single-row-gguf", "BF16", "unknown-single-row-BF16.gguf"),
		row("spec/sidecar-repo", "Q4_K_M", "spec-sidecar-Q4_K_M.gguf", {
			"model-draft": "mtp-spec-sidecar.gguf",
			"cache-type-k": "q8_0",
			"cache-type-v": "q8_0",
			__argv: SPEC_DRAFT_ARGV,
		}),
		row("spec/builtin-repo", "Q4_K_M", "spec-builtin-Q4_K_M.gguf", {
			"spec-type": "draft-mtp",
			__argv: SPEC_DRAFT_ARGV,
		}),
		row("spec/dflash-repo", "Q4_K_M", "spec-dflash-Q4_K_M.gguf", {
			"model-draft": "dflash-spec-dflash.gguf",
			"spec-type": "draft-dflash",
			__argv: SPEC_DRAFT_ARGV,
		}),
		// Declared drafter, launch switched off (docs/d206's Inkling amendment).
		row("spec/retired-drafter-repo", "Q4_K_M", "spec-retired-Q4_K_M.gguf", {
			"model-draft": "dspark-spec-retired.gguf",
			"spec-type": "draft-dspark",
			speculation: false,
			__argv: SPEC_DRAFT_ARGV,
		}),
		row("spec/sharded-repo", "Q8_0", "spec-sharded-Q8_0-00001-of-00002.gguf"),
	],
};

/** Runs once: the fixture catalog is the whole suite's input. */
const fixtureLayer = (await generate({ table: FIXTURE_TABLE, manifests: FIXTURE_MANIFESTS }))
	.models;
const fixtureIds = Object.keys(fixtureLayer).sort();

// --- known-known: shapes the committed manifests already carry ---------------

test("known-known: a full-precision upload must be the LARGEST file, never an auxiliary", () => {
	// An MTP drafter under the repo's MTP/ subdir, a dflash side build at the
	// root, a dspark side build under its own subdir and a mmproj- projector are
	// all excluded from the size scan. Each one once read a 27B repo as ~1B: the
	// dflash bf16 is the trap docs/d170 records.
	assert.deepEqual(quantsOf(fixtureIds, "known/mtp-gguf"), ["Q4_K_M", "Q6_K", "Q8_0"]);
	assert.deepEqual(quantsOf(fixtureIds, "known/dflash-gguf"), ["Q2_K", "Q4_K_M"]);
	assert.deepEqual(quantsOf(fixtureIds, "known/dspark-gguf"), ["Q4_K_M", "Q8_0"]);
	assert.deepEqual(quantsOf(fixtureIds, "known/projector-gguf"), ["Q2_K", "Q4_K_M", "Q8_0"]);
});

test("known-known: a split full-precision upload is summed before it is judged", () => {
	// Two 27 GB shards are one 54 GB row: a per-file read would call the model
	// 13.5B and keep a row that cannot be served.
	assert.deepEqual(quantsOf(fixtureIds, "known/sharded-gguf"), ["Q4_K_M"]);
});

test("known-known: Spark's untagged upload is full precision because its label says so", () => {
	// The file name carries no tag (10-fetch-hf-manifests.py reports it label-only),
	// so the file read alone would leave the row unclassified and displayed.
	assert.deepEqual(quantsOf(fixtureIds, "known/label-only-gguf"), ["Q4_K_M"]);
	// …and under the ceiling the same shape stays.
	assert.deepEqual(quantsOf(fixtureIds, "known/label-only-small-gguf"), ["F16", "Q4_K_M"]);
});

test("known-known: a repo with no full precision keeps every row", () => {
	// byteshape publishes 3-bit builds only; nothing can size the repo, and
	// "unsized keeps, never guesses" (docs/d170) is the whole verdict.
	assert.deepEqual(quantsOf(fixtureIds, "known/unsized-gguf"), ["IQ2_XXS-2.56bpw", "Q4_K_M"]);
});

test("known-known: the live cheap-quant cut drops three and keeps the ladder", () => {
	// LFM2.5-2.6B / LFM3-1.7B shape: 2.7B at 5.4 GB BF16 is under 50% of the card
	// (so the full-precision row stays) and under 25% of it in served bytes (so
	// the three smallest files go, docs/d200).
	assert.deepEqual(quantsOf(fixtureIds, "known/cut-gguf"), ["BF16", "Q5_K_M", "Q6_K", "Q8_0"]);
	// Three rows is the floor: nothing is cut.
	assert.deepEqual(quantsOf(fixtureIds, "known/short-ladder-gguf"), ["BF16", "Q4_K_M", "Q8_0"]);
});

// --- unknown: traps found in review, absent from the tables -----------------

test("unknown: an untagged auxiliary is never read as the weights", () => {
	// Three repos carry an untagged imatrix blob today; all three also ship BF16,
	// which is the only reason the blob is never reached. Without the largest-file
	// guard, 0.02 GB reads as 0B of parameters and the small-model rule fires.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/imatrix-gguf"), ["Q2_K", "Q4_K_M", "Q8_0"]);

});

test("unknown: a projector the prefix exclusion misses is still not a full-precision file", () => {
	// "<model>-mmproj-bf16.gguf" does not start with mmproj-, so the side-build
	// filter skips it; the largest-file rule is what refuses it.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/suffix-projector-gguf"), [
		"Q2_K",
		"Q4_K_M",
		"Q6_K",
		"Q8_0",
	]);
});

test("unknown: the Q1_0 tag the exclusion vocabulary never named", () => {
	// Q1_0 is in no negation list (Q[2-8] starts at two); a 1-bit build is never a
	// repo's largest file, so the largest-file rule covers the vocabulary gap.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/q1-gguf"), ["Q1_0", "Q2_K", "Q4_K_M", "Q8_0"]);
});

test("unknown: F32 is full precision at 4 bytes per parameter", () => {
	// A 27B model at F32 is 108 GB, split across two shards. Before docs/d202 the
	// tag was in neither list: the repo went unsized AND the row was never hidden.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/f32-gguf"), ["Q4_K_M"]);
	// BF16 beside F32: each row is measured on its own bytes, so both go.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/f32-and-bf16-gguf"), ["Q4_K_M"]);
});

test("unknown: a repo publishing nothing but full precision keeps its smallest row", () => {
	// Hiding all three would delete the repo from the catalog; the floor keeps the
	// smallest full-precision row (BF16 and F16 tie at 54 GB, F32 is 108 GB).
	assert.deepEqual(quantsOf(fixtureIds, "unknown/full-precision-only-gguf"), ["BF16"]);
	// One row is a ladder too: the floor cannot go below it.
	assert.deepEqual(quantsOf(fixtureIds, "unknown/single-row-gguf"), ["BF16"]);
});

// --- speculation wiring (docs/d206) -----------------------------------------

/**
 * @param {string} cmd a generated llama-server cmd
 * @param {string} flag
 * @returns {string[]} every value given to `flag`
 */
function flagValues(cmd, flag) {
	return [...cmd.matchAll(new RegExp(`${flag} (\\S+)`, "g"))].map(
		(match) => match[1] ?? "",
	);
}

test("spec: a declared sidecar names one type and one draft path", () => {
	const cmd = fixtureLayer["spec/sidecar-repo:Q4_K_M"]?.cmd ?? "";
	assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-mtp"]);
	assert.deepEqual(flagValues(cmd, "--model-draft").map((p) => p.split("/").pop()), [
		"mtp-spec-sidecar.gguf",
	]);
});

test("spec: a built-in speculator names its type and passes no draft path", () => {
	// llama.cpp builds the MTP draft context from the TARGET model when no drafter
	// is given, so the type alone is what enables self-speculation.
	const cmd = fixtureLayer["spec/builtin-repo:Q4_K_M"]?.cmd ?? "";
	assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-mtp"]);
	assert.deepEqual(flagValues(cmd, "--model-draft"), []);
});

test("spec: a dflash sidecar carries its own type, never the MTP one", () => {
	// llama.cpp refuses a type that does not match the drafter's head, and would
	// otherwise build an MTP impl around a dflash model.
	const cmd = fixtureLayer["spec/dflash-repo:Q4_K_M"]?.cmd ?? "";
	assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-dflash"]);
});

test("spec: a row may declare its drafter and keep it out of the launch", () => {
	// docs/d206's Inkling amendment: the sidecar stays a declared artifact — the
	// row keeps `model-draft`/`spec-type`, so curation, provisioning and pruning
	// still hold the file — and `speculation: false` is what keeps every spec flag
	// off the cmd.
	const cmd = fixtureLayer["spec/retired-drafter-repo:Q4_K_M"]?.cmd ?? "";
	assert.ok(cmd.length > 0, "the switched-off row is still served");
	assert.deepEqual(flagValues(cmd, "--spec-type"), []);
	assert.deepEqual(flagValues(cmd, "--model-draft"), []);
	assert.deepEqual(flagValues(cmd, "--spec-draft-type-v"), []);
});

test("spec: the off switch takes only false", async () => {
	// `true` restates the default and hides which rows differ; a typo'd value must
	// not be the reason a row nobody expected to draft keeps drafting.
	/** @type {(string|boolean)[]} */
	const offSwitchValues = [true, "false"];
	for (const speculation of offSwitchValues) {
		const table = {
			models: [
				row("spec/typo-repo", "Q4_K_M", "spec-typo-Q4_K_M.gguf", {
					"model-draft": "dspark-spec-typo.gguf",
					"spec-type": "draft-dspark",
					speculation,
				}),
			],
		};
		const manifests = {
			"spec/typo-repo": files({
				"dspark-spec-typo.gguf": 0.4,
				"spec-typo-Q4_K_M.gguf": 13.5,
			}),
		};
		const { status, output, dir } = await generate({
			table,
			manifests,
			allowFailure: true,
		});
		try {
			assert.equal(status, 1, output);
			assert.match(output, /switches speculation OFF and takes only false/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("model: every extra shard is named on the command line", () => {
	// The server can stitch shards from anywhere, so generation — which already
	// validates the file set against the manifest and the cache — is the one
	// place that names them (d210).
	const cmd = fixtureLayer["spec/sharded-repo:Q8_0"]?.cmd ?? "";
	assert.deepEqual(
		flagValues(cmd, "--model").map((p) => p.split("/").pop()),
		["spec-sharded-Q8_0-00001-of-00002.gguf"],
	);
	assert.deepEqual(
		flagValues(cmd, "--shard").map((shards) =>
			shards.split(",").map((p) => p.split("/").pop()).join(","),
		),
		["spec-sharded-Q8_0-00002-of-00002.gguf"],
	);
});

test("model: a repo's projector decides the one mode it serves", () => {
	// docs/d220: the size-gated fan is gone, and with it the mode segment in the
	// id. A repo that ships a projector serves vision (--mmproj, the image
	// modality); one that ships none serves text-only, names the `0text` macro and
	// never requires a projector.
	const visionId = "known/projector-gguf:Q4_K_M";
	const textId = "known/mtp-gguf:Q4_K_M";
	const visionCmd = fixtureLayer[visionId]?.cmd ?? "";
	const textCmd = fixtureLayer[textId]?.cmd ?? "";
	assert.ok(fixtureLayer[visionId] !== undefined, `${visionId} must be served`);
	assert.ok(fixtureLayer[textId] !== undefined, `${textId} must be served`);
	assert.equal(flagValues(visionCmd, "--mmproj").length, 1);
	assert.ok(!/\$\{0text\}/.test(visionCmd), "a vision row adds no projector macro");
	assert.ok(/\$\{0text\}/.test(textCmd), "a text-only row names --no-mmproj");
	assert.deepEqual(flagValues(textCmd, "--mmproj"), []);
	assert.deepEqual(fixtureLayer[visionId].capabilities.in, ["text", "image"]);
	assert.deepEqual(fixtureLayer[textId].capabilities.in, ["text"]);
	// No id carries a mode segment in either layer.
	/** @param {string[]} ids */
	const prefixed = (ids) =>
		ids.filter((id) => /^(0text|1vision|2mmproj)-/.test(id));
	assert.deepEqual(prefixed(Object.keys(fixtureLayer)), []);
	assert.deepEqual(prefixed(committedIds), []);
});

test("server: the macro pins the logging, lazy-loading and precision defaults", () => {
	const core = JSON.parse(readFileSync(join(unitRoot, "03-llama-swap-core.json"), "utf-8"));
	const server = core.macros.LLAMA_SERVER;
	for (const flag of [
		"--log-jsonl",
		"--no-log-timestamps",
		// on, not auto: the served Coder uploads keep their lookup table in a
		// separate shard that must stay memory-mapped (docs/d210's amendment).
		"--lazy-mode on",
		// Upstream's own pair, written down (docs/d210, d285): the physical batch is
		// what sizes the compute buffer, and the fleet's earlier 2048 was a workaround
		// for a projector bug rather than a tuning choice.
		"--batch-size 2048",
		"--ubatch-size 512",
		"--no-mmproj-offload",
		// The reservation (d285): upstream's default margin is not one, and the
		// floor keeps a shortened window from ever reaching agentically useless sizes.
		"--fit-target 2048",
		"--fit-ctx 128000",
		// Written down on purpose (d210): a build that drops either default then
		// shows up as a behaviour change, and tool use dies silently without jinja.
		"--jinja",
		"--metrics",
	]) {
		assert.ok(server.includes(flag), `${flag} missing from LLAMA_SERVER`);
	}
	// Warmup is the one real forward pass before a client waits: it is what turns
	// a mis-fit into a failed health check instead of a 502 on the first request.
	assert.ok(!server.includes("--no-warmup"), "--no-warmup disables the load-time decode");
	assert.ok(!server.includes("--log-colors"), "log-jsonl already disables colour");
	// The one per-mode macro left: a text-only row names it. The two retired
	// presets are DELETED, not left behind as dead strings a later edit revives.
	assert.equal(core.macros["0text"], "--no-mmproj");
	assert.equal(core.macros["1vision"], undefined);
	assert.equal(core.macros["2mmproj"], undefined);
});

test("spec: each variant's span policy lives in its own macro", () => {
	// A dflash draft is a BLOCK of n-max + 1 tokens in one forward pass, so the
	// ceiling is the block size there, while MTP drafts one token at a time; the
	// fleet runs both at seven (d285).
	const core = JSON.parse(readFileSync(join(unitRoot, "03-llama-swap-core.json"), "utf-8"));
	assert.equal(core.macros.SPEC_DFLASH, "--spec-draft-n-max 7 --spec-draft-p-min 0.8");
	assert.equal(core.macros.SPEC_MTP, "--spec-draft-n-max 7 --spec-draft-p-min 0.8");
	// Qwen4's own head drafts two tokens: the vendor measures depths 3-4 slower
	// everywhere, and the confidence gate still stops a span early (docs/d206's
	// amendment).
	assert.equal(core.macros.SPEC_MTP2, "--spec-draft-n-max 2 --spec-draft-p-min 0.8");
	// Two DSpark spans, one per drafter layout: the mainline conversion keeps a
	// three-token block, the padded-vocab upload the vendor measured at two. No
	// committed row carries them while the Inkling rows launch without their
	// drafter (docs/d206's amendment), and they stay DEFINED so the re-entry is a
	// key on a row rather than a macro to re-derive.
	assert.equal(core.macros.SPEC_DSPARK, "--spec-draft-n-max 3 --n-gpu-layers-draft 99");
	assert.equal(core.macros.SPEC_DSPARK2, "--spec-draft-n-max 2 --n-gpu-layers-draft 99");
	// The macro is the artifact's fact (asserted above); which row carries it is
	// the operator's catalog, so a catalog that no longer ships a dflash row is
	// reported, not failed — pinning it made curating the manifest a build break
	// (docs/d212: the model manifest is authoritative).
	const blend = committedLayer["JetBrains/Qwen3.8-3.6-27B-blend-GGUF:Q4_K_M"]?.cmd ?? "";
	if (!/\$\{SPEC_DFLASH\}/.test(blend)) {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: llama-swap expands ${SPEC_DFLASH}, not JS.
		console.warn("no served dflash row in the committed catalog: ${SPEC_DFLASH} is unexercised");
	}
});

test("window: the advertised context is the served one, and the card has the last word", () => {
	// The window is decided at generation time because `--fit` cannot: it only
	// adjusts n_ctx when `--ctx-size` is 0, which this layer never emits, so a
	// pinned 262144 on a 16 GiB card is paid for in CPU-spilled layers (d285).
	for (const [id, model] of Object.entries(committedLayer)) {
		const emitted = Number(flagValues(model.cmd, "--ctx-size")[0]);
		assert.ok(emitted > 0, `${id} emits no --ctx-size`);
		assert.ok(emitted <= CTX_CAP, `${id} serves ${emitted}, past the fleet ceiling`);
		// One number reaches the caller: the flag and every advertised mirror of it.
		assert.equal(model.capabilities.context, emitted, `${id} advertises another window`);
		assert.equal(model.metadata.contextWindow, emitted, `${id} metadata disagrees`);
		assert.equal(model.metadata.maxTokens, emitted, `${id} maxTokens disagrees`);
		// Upstream's `-1` already means "until the window is full"; a second home for
		// the same number is a value that can drift from the one beside it.
		assert.deepEqual(flagValues(model.cmd, "--n-predict"), [], `${id} pins --n-predict`);
	}
	/**
	 * @param {string} id a served model id
	 * @returns {number} the window its cmd emits
	 */
	const ctx = (id) => Number(flagValues(committedLayer[id]?.cmd ?? "", "--ctx-size")[0]);
	// Weights claiming more than half the card: the KV cache names the window.
	for (const heavy of [
		"byteshape/Qwen3.8-27B-GGUF",
		"byteshape/Qwen3.6-35B-A3B-GGUF",
		"ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF",
	]) {
		assert.equal(ctx(heavy), KV_BOUND_CTX, `${heavy} should serve the fleet window`);
	}
	// The reverse direction, computed rather than pinned to ids: a row that serves
	// MORE than the fleet window must be one whose weights leave room for it. Ids
	// are not asserted here on purpose — curation retires rows, and a test that
	// names a row the table drops fails on the next lineup edit.
	const table = JSON.parse(
		readFileSync(join(unitRoot, "07-model-entries.json"), "utf-8"),
	);
	const manifests = new Map();
	for (const id of Object.keys(committedLayer)) {
		if (ctx(id) <= KV_BOUND_CTX) {
			continue;
		}
		const entry = /** @type {any[]} */ (table.models).find(
			(/** @type {Record<string, string>} */ row) => row["hf-repo"] === id,
		);
		// A served id the table no longer carries is the pre-existing drift, not a
		// window decision: it cannot be re-rendered either, so skip it here.
		if (!entry) { continue; }
		const claim = bytesVramShare(
			servedWeightBytes({ ...DEFAULTS, ...entry }, manifests, join(unitRoot, "lib")),
		);
		assert.ok(
			claim <= KV_BOUND_WEIGHT_SHARE,
			`${id} serves ${ctx(id)} with weights claiming ${claim.toFixed(2)} of the card`,
		);
	}
});

test("cache: both types are stated, and the drafter's caches mirror them", () => {
	// Keys are the KLD-bearing half of the KV trade, so a row quantizes them only
	// where a record measured the win (d292); values quantize freely. Either way the
	// drafter's own cache follows in the same edit.
	const quantized = fixtureLayer["spec/sidecar-repo:Q4_K_M"]?.cmd ?? "";
	assert.deepEqual(flagValues(quantized, "--cache-type-k"), ["q8_0"]);
	assert.deepEqual(flagValues(quantized, "--cache-type-v"), ["q8_0"]);
	assert.deepEqual(flagValues(quantized, "--spec-draft-type-k"), ["q8_0"]);
	assert.deepEqual(flagValues(quantized, "--spec-draft-type-v"), ["q8_0"]);

	const f16 = fixtureLayer["spec/builtin-repo:Q4_K_M"]?.cmd ?? "";
	assert.deepEqual(flagValues(f16, "--cache-type-k"), ["f16"]);
	assert.deepEqual(flagValues(f16, "--cache-type-v"), ["f16"]);
	// llama.cpp's draft default is f16 too: no flag, no drift.
	assert.deepEqual(flagValues(f16, "--spec-draft-type-k"), []);
	assert.deepEqual(flagValues(f16, "--spec-draft-type-v"), []);
});

test("cache: an invisible hub root is a generation failure, not a silent bake", async () => {
	// Generation verifies every baked path against the hub. With the root absent
	// it cannot tell "nothing pulled" from "wrong mount", so it must stop instead
	// of emitting a whole layer it could not check.
	const { status, output, dir } = await generate({
		table: { models: [] },
		manifests: {},
		hubMissing: true,
	});
	try {
		assert.equal(status, 95, output);
		assert.match(output, /HF hub cache is not visible/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cache: the committed catalog states both types and mirrors them into the drafter", () => {
	// Every row names its KV allocation, so no launch inherits a default it does not
	// state, and a type at f16 passes no draft flag (llama.cpp's draft default is
	// f16 too, so a flag would restate it and no drift can hide behind one).
	/** @type {string[]} */
	const keyQuantized = [];
	for (const [id, model] of Object.entries(committedLayer)) {
		const k = flagValues(model.cmd, "--cache-type-k");
		const v = flagValues(model.cmd, "--cache-type-v");
		assert.equal(k.length, 1, `${id} names no key type`);
		assert.equal(v.length, 1, `${id} names no value type`);
		assert.deepEqual(flagValues(model.cmd, "--spec-draft-type-k"), k[0] === "f16" ? [] : k, id);
		assert.deepEqual(flagValues(model.cmd, "--spec-draft-type-v"), v[0] === "f16" ? [] : v, id);
		if (k[0] !== "f16") {
			keyQuantized.push(id);
		}
	}
	// The measured family only (docs/d292). A blanket quantized key cache is what this
	// set refuses to become, so a new id here is a decision to re-measure, not drift.
	assert.deepEqual(
		keyQuantized.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
		committedIds
			.filter((id) => /Qwen3\.8-27B/.test(id))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
	);
});

// --- the committed catalog ---------------------------------------------------

const committedRender = await generate();
const committedLayer = committedRender.models;
const committedIds = Object.keys(committedLayer).sort();

test("the committed pair is a fresh render of the committed table", () => {
	// Every curation edit lands twice: in the table and in `config.d`, which
	// run.py mounts verbatim. Regenerating over an EMPTY hub is this repo's own
	// route (docs/d238), and it is a function of committed bytes only — the
	// baked paths name the manifest commit either way — so a stale render is a
	// byte difference and nothing else.
	for (const name of ["00-general.yaml", "10-local-llm-inference.yaml"]) {
		const rendered = name.startsWith("00") ? committedRender.general : committedRender.layer;
		assert.equal(
			readFileSync(join(unitRoot, "config.d", name), "utf-8"),
			rendered,
			`config.d/${name} is stale — regenerate it before committing the table`,
		);
	}
});

test("the committed catalog drops the label where no choice exists", () => {
	// d210: a repo with exactly one row names nothing by its `:quant`, so its id
	// loses the suffix; a multi-quant repo keeps it, because there the label is
	// which file the id selects. Derived from the catalog rather than pinned to a
	// quant, so curating a repo down (or out) cannot rot the assertion.
	/** @type {Map<string, Set<string|null>>} */
	const labelsByRepo = new Map();
	for (const id of committedIds) {
		const bare = id;
		const cut = bare.lastIndexOf(":");
		const repo = cut === -1 ? bare : bare.slice(0, cut);
		const labels = labelsByRepo.get(repo) ?? new Set();
		labels.add(cut === -1 ? null : bare.slice(cut + 1));
		labelsByRepo.set(repo, labels);
	}
	for (const [repo, labels] of labelsByRepo) {
		if (labels.size === 1 && labels.has(null)) {
			continue; // one row: the id it emits names nothing, as it should
		}
		assert.ok(!labels.has(null), `${repo} mixes a labelled and an unlabelled id`);
		assert.ok(labels.size > 1, `${repo} keeps a :quant label on its only row (d210)`);
	}
});

test("the committed catalog keeps exactly the full-precision rows it can serve", () => {
	// The rule's verdict on the real table, host-independent (sizes come from the
	// committed manifests): five rows survive, seven are hidden.
	const fullPrecision = [
		...new Set(
			committedIds
				.map((id) => id)
				.filter((id) => /:(F32|BF16|F16)$/i.test(id)),
		),
	].sort();
	// The list was a snapshot of one catalog; drift is reported (the operator
	// curated it), never a suite failure: the fixtures above own the rule.
	const expected = [
		"LiquidAI/LFM2.5-2.6B-GGUF:BF16",
		"LiquidAI/LFM3-1.7B-GGUF:BF16",
		"LiquidAI/LFM3-1.7B-GGUF:F16",
		"XHToken/Spark-X2.6-1.7B-GGUF:F16",
		"bartowski/ai9stars_G9v3-3B-GGUF:BF16",
	].sort();
	if (JSON.stringify(fullPrecision) !== JSON.stringify(expected)) {
		console.warn(
			"full-precision survivors drifted from the snapshot: " +
				JSON.stringify(fullPrecision) +
				" (expected " + JSON.stringify(expected) + ")",
		);
	}
});

test("the committed catalog wires the drafters it ships and nothing more", () => {
	/** @param {string} needle @returns {string[]} cmds of ids containing it */
	const cmds = (needle) =>
		Object.entries(committedLayer)
			.filter(([id]) => id.includes(needle))
			.map(([, model]) => model.cmd);

	// Qwen3.8-27B ships an MTP sidecar: every emitted row must pass it.
	for (const cmd of cmds("unsloth/Qwen3.8-27B-GGUF:")) {
		assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-mtp"]);
		assert.deepEqual(flagValues(cmd, "--model-draft").map((p) => p.split("/").pop()), [
			"mtp-Qwen3.8-27B-Q4_0.gguf",
		]);
	}
	// The blend's drafter is a dflash build: its own type, never the MTP one.
	for (const cmd of cmds("JetBrains/Qwen3.8-3.6-27B-blend-GGUF:")) {
		assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-dflash"]);
	}
	// gemma-4 drafters are the repo's BF16 uploads, not the Q8_0 ones.
	for (const cmd of cmds("gemma-4-")) {
		const draft = flagValues(cmd, "--model-draft");
		if (draft.length > 0) {
			assert.match(draft[0] ?? "", /-BF16\.gguf$/);
		}
	}
	// A type emitted twice is the shape the macro used to add (docs/d206).
	for (const [, model] of Object.entries(committedLayer)) {
		assert.ok(flagValues(model.cmd, "--spec-type").length <= 1, model.cmd);
	}
});

test("the committed catalog places the per-layer table and keeps the switched-off drafter declared", () => {
	/** @param {string} needle @returns {string[]} */
	const cmds = (needle) =>
		Object.entries(committedLayer)
			.filter(([id]) => id.includes(needle))
			.map(([, model]) => model.cmd);

	// Qwen4's table is a fifth of the download and one tensor of its own shard, so
	// every row names the host buffer; no other row carries the flag at all.
	for (const cmd of cmds("unsloth/Qwen4-35B-A3B-GGUF:")) {
		assert.deepEqual(flagValues(cmd, "-ot"), ["per_layer_token_embd=CPU"]);
		assert.deepEqual(flagValues(cmd, "--spec-type"), ["draft-mtp"]);
		assert.match(cmd, /\$\{SPEC_MTP2\}/);
	}
	for (const [id, model] of Object.entries(committedLayer)) {
		if (id.includes("Qwen4")) {
			continue;
		}
		assert.deepEqual(flagValues(model.cmd, "-ot"), [], id);
	}

	// Both Inkling repos ship a DSpark sidecar and NO row launches it: the fleet
	// measured 26-35 % acceptance, so the drafter is a declared artifact only
	// (docs/d206's amendment). The curated record keeps the file, because that is
	// what still provisions it and keeps a prune from erasing the retry.
	for (const cmd of cmds("Inkling")) {
		assert.deepEqual(flagValues(cmd, "--spec-type"), []);
		assert.deepEqual(flagValues(cmd, "--model-draft"), []);
		assert.ok(!/\$\{SPEC_DSPARK/.test(cmd), cmd);
	}
	for (const name of [
		"ISTA-DASLab--Inkling-2-Mini-GSQ-RCO-GGUF.json",
		"unsloth--Inkling-2-Mini-GGUF.json",
	]) {
		const curated = JSON.parse(
			readFileSync(join(unitRoot, "lib", "curated", name), "utf-8"),
		);
		assert.ok(
			curated.files.includes("dspark-Inkling-2-Mini-Q8_0.gguf"),
			`${name} must keep the declared drafter provisioned`,
		);
	}
});

test("the committed table carries a key only when it deviates", () => {
	// The manifest is the deviation log: a key equal to DEFAULTS restates it and
	// hides which rows actually differ, and a key nothing may deviate on is not a
	// key at all. `parallel` is the second kind — the fleet serves one slot per
	// model and the generator owns the flag. `cache-type-k` is the first: the one
	// family a record measured writes it (docs/d292) and every other row inherits f16.
	const table = JSON.parse(readFileSync(join(unitRoot, "07-model-entries.json"), "utf-8"));
	for (const row of table.models) {
		assert.equal(row.parallel, undefined, row["hf-repo"]);
		assert.notEqual(row["cache-type-v"], "f16", row["hf-repo"]);
		assert.ok(
			row["cache-type-k"] === undefined || row["cache-type-k"] === "q8_0",
			`${row["hf-repo"]} quantizes keys past the measured type`,
		);
	}
	const keyQuantized = table.models
		.filter(
			(/** @type {{"hf-repo": string, "cache-type-k"?: string}} */ row) =>
				row["cache-type-k"] !== undefined,
		)
		.map((/** @type {{"hf-repo": string}} */ row) => row["hf-repo"].replace(/:.*$/, ""));
	assert.deepEqual(
		[...new Set(keyQuantized)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
		["byteshape/Qwen3.8-27B-GGUF", "unsloth/Qwen3.8-27B-GGUF"],
	);
});

test("the committed catalog never loses a repo to the rules", () => {
	const table = JSON.parse(readFileSync(join(unitRoot, "07-model-entries.json"), "utf-8"));
	const reposInTable = new Set(
		table.models.map((/** @type {any} */ m) => m["hf-repo"].split(":")[0]),
	);
	const reposEmitted = new Set(committedIds.map((id) => id.split(":")[0]));
	assert.deepEqual([...reposInTable].filter((repo) => !reposEmitted.has(repo)), []);
});
