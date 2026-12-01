/**
 * @fileoverview params-estimate.test.mjs — pins the parameter count's evidence
 * ladder (docs/d274): a MEASURED header count first, else the repo's own quant
 * ladder weighted by how well each rate was measured, with the full-precision
 * reading and the Hub's parse as one witness each, and the outliers named
 * instead of averaged in.
 *
 * WHY these cases: each one is a shape the committed tables carry. `byteshape`
 * ships quants only and spells its own bpw; the DeepSeek Coder's Hub block is
 * the Engram table (the wrong quantity, and the one case where the Hub is not
 * merely noisy); Spark's Q4_K_M is 1.7× the size its name implies; a UD ladder
 * re-tunes its mix per model, so its witnesses disagree by more than any
 * tolerance while all of them are honest.
 *
 * Run: ../node-run.sh --test tests/*.test.mjs   (this folder)
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const unitRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const G = 1e9;

const { quantBitsPerWeight } = await import("../lib/model-entries.mjs");
const { repoParamsEstimate } = await import("../lib/curation.mjs");

/**
 * A repo's committed manifest files, `path -> GB`.
 * @param {Record<string, number>} spec
 * @returns {{path: string, size: number}[]}
 */
const files = (spec) =>
	Object.entries(spec).map(([path, gb]) => ({ path, size: Math.round(gb * G) }));

/**
 * One repo's manifest on disk, because that is how the rules read it.
 * @param {{files: {path: string, size: number}[], gguf?: Record<string, unknown>}} manifest
 * @returns {{manifests: Map<string, any>, libDir: string, repo: string, cleanup: () => void}}
 */
function repoManifest(manifest) {
	const libDir = mkdtempSync(join(tmpdir(), "params-estimate-"));
	mkdirSync(join(libDir, "hf-manifests"));
	const repo = "acme/model-GGUF";
	writeFileSync(
		join(libDir, "hf-manifests", "acme--model-GGUF.json"),
		JSON.stringify({ repo, commit: "deadbeef", ...manifest }),
	);
	return {
		manifests: new Map(),
		libDir,
		repo,
		cleanup: () => rmSync(libDir, { recursive: true, force: true }),
	};
}

// --- the bits per weight behind a name --------------------------------------

test("a bpw the file spells wins over the table", () => {
	// One tag can carry two rates in one repo (byteshape publishes IQ4_XS at 4.14
	// and at 5.64 bpw), so the name is that file's own measurement.
	assert.deepEqual(quantBitsPerWeight("Devstral-IQ4_XS-4.14bpw.gguf"), {
		tag: "IQ4_XS",
		bpw: 4.14,
		spread: 0,
		spelled: true,
	});
});

test("a tabulated rate carries the spread it was measured with", () => {
	// Q8_0 lands within 2% across 25 repos; a dynamic UD recipe spans half its own
	// value. The estimate weighs them differently — neither is a guess.
	const tight = quantBitsPerWeight("model-Q8_0.gguf");
	const loose = quantBitsPerWeight("model-UD-Q2_K_XL.gguf");
	assert.equal(tight?.bpw, 8.51);
	assert.equal(tight?.spread, 0.02);
	assert.equal(loose?.bpw, 3.15);
	assert.equal(loose?.spread, 0.54);
});

test("the last quant token wins, and a name with none has no rate", () => {
	// gemma-4-31B-it-UD-Q2_K_XL must not read as "Q2_K_XL" or "31B".
	assert.equal(quantBitsPerWeight("gemma-4-31B-it-UD-Q2_K_XL.gguf")?.tag, "UD-Q2_K_XL");
	assert.equal(quantBitsPerWeight("model-BF16.gguf"), null, "full precision is the other table");
	assert.equal(quantBitsPerWeight("Spark-X2.6-1.7B.gguf"), null, "untagged: no rate");
	assert.equal(quantBitsPerWeight("model-IQ9_XXS.gguf"), null, "a tag no sample measured");
	assert.equal(
		quantBitsPerWeight("model-Q4_K_M-00002-of-00003.gguf")?.tag,
		"Q4_K_M",
		"a shard suffix is not part of the tag",
	);
});

// --- the ladder -------------------------------------------------------------

test("a repo that ships quants only is sized from its own ladder", () => {
	// The shape 21 of the 50 listed repos have: no full-precision file at all, so
	// the old rule returned null and both display rules skipped the repo.
	const fixture = repoManifest({
		files: files({
			"m-IQ2_XXS-2.56bpw.gguf": 8.74,
			"m-Q4_K_M.gguf": 16.93,
			"m-Q8_0.gguf": 29.1,
		}),
	});
	try {
		const estimate = repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {});
		assert.equal(estimate.source, "ladder");
		assert.ok(estimate.paramsB !== null);
		assert.ok(
			Math.abs((estimate.paramsB ?? 0) - 27.3) < 0.3,
			`expected ~27.3B, got ${estimate.paramsB}`,
		);
		assert.deepEqual(estimate.excluded, []);
	} finally {
		fixture.cleanup();
	}
});

test("the Hub's count is one witness, and a sidecar parse is not one at all", () => {
	// ISTA-DASLab publish the Engram table as shard 6, and the Hub parsed IT: the
	// size match is what refuses a number about a lookup table (196.6 B) being
	// read as the model.
	const weights = repoManifest({
		files: files({ "m-IQ2_XXS.gguf": 12, "m-Q4_K_M.gguf": 16.93 }),
		gguf: { total: 27.3 * G, totalFileSize: 16.93 * G },
	});
	const sidecar = repoManifest({
		files: files({ "m-IQ2_XXS.gguf": 12, "m-Engram-IQ4_NL.gguf": 110 }),
		gguf: { total: 196.6 * G, totalFileSize: 110 * G },
	});
	try {
		const onWeights = repoParamsEstimate(weights.manifests, weights.libDir, weights.repo, {});
		assert.equal(onWeights.source, "mixed", "the ladder plus the Hub's own parse");
		const onSidecar = repoParamsEstimate(sidecar.manifests, sidecar.libDir, sidecar.repo, {});
		assert.equal(onSidecar.source, "ladder", "a sidecar parse casts no vote");
		assert.deepEqual(onSidecar.excluded, []);
	} finally {
		weights.cleanup();
		sidecar.cleanup();
	}
});

test("an outlier is excluded by name, never averaged in", () => {
	// Spark's Q4_K_M file is 1.7× the size its rate implies — a file that is not
	// what its name says. The rest of the ladder plus the Hub agree, so the file
	// is reported and dropped.
	const fixture = repoManifest({
		files: files({ "m-Q4_K_M.gguf": 3.4, "m-Q8_0.gguf": 1.82, "m-Q6_K.gguf": 1.4 }),
		gguf: { total: 1.976 * G, totalFileSize: 1.82 * G },
	});
	try {
		const estimate = repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {});
		assert.deepEqual(estimate.excluded, ["m-Q4_K_M.gguf"]);
		assert.ok(
			Math.abs((estimate.paramsB ?? 0) - 1.8) < 0.2,
			`expected ~1.8B, got ${estimate.paramsB}`,
		);
	} finally {
		fixture.cleanup();
	}
});

test("a ladder that cannot agree is reported with its band, not fixed", () => {
	// unsloth/DeepSeek-V4.1's real ladder: a UD recipe re-tunes its mix per model
	// AND every quant's shard group carries the release's n-gram table, so a
	// name-based rate is structurally low here. The count still comes out — with
	// the band that says how much to trust it, and the one file whose rate is
	// nowhere near the rest named (docs/d274).
	const fixture = repoManifest({
		files: files({
			"m-UD-IQ1_M.gguf": 250.4,
			"m-UD-IQ1_S.gguf": 233,
			"m-UD-IQ2_XXS.gguf": 300.5,
			"m-UD-IQ3_S.gguf": 423.6,
			"m-UD-IQ3_XXS.gguf": 394.7,
			"m-UD-Q2_K_XL.gguf": 334.8,
			"m-UD-Q3_K_XL.gguf": 485.1,
			"m-UD-Q4_K_XL.gguf": 500.7,
			"m-UD-Q8_K_XL.gguf": 508.4,
		}),
		gguf: { total: 748.5 * G, totalFileSize: 250.4 * G },
	});
	try {
		const estimate = repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {});
		assert.ok(estimate.paramsB !== null, "an honest band is still an answer");
		assert.ok(
			Math.abs((estimate.paramsB ?? 0) / 748.5 - 1) < 0.25,
			`expected within 25% of 748.5B, got ${estimate.paramsB}`,
		);
		assert.ok((estimate.spread ?? 0) > 0.1, `expected a wide band, got ${estimate.spread}`);
		assert.deepEqual(estimate.excluded, ["m-UD-Q8_K_XL.gguf"]);
	} finally {
		fixture.cleanup();
	}
});

// --- the measurement --------------------------------------------------------

test("a measured count wins outright, and still reports the disagreement", () => {
	// The header sum is exact, so it is the answer; a witness that disagrees is a
	// file or a rate that drifted, which is what the spread records.
	const fixture = repoManifest({
		files: files({ "m-Q4_K_M.gguf": 6, "m-Q8_0.gguf": 5.4 }),
		gguf: { total: 10 * G, totalFileSize: 5.4 * G },
	});
	try {
		const estimate = repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {
			"acme/model-GGUF": { arch: "llama", "ctx-native": 8192, params: 12.1 * G },
		});
		assert.equal(estimate.source, "measured");
		assert.equal(estimate.paramsB, 12.1);
		assert.ok((estimate.spread ?? 0) > 0, "the witnesses sit off the measured count");
	} finally {
		fixture.cleanup();
	}
});

test("a per-file facts map still answers for the repo", () => {
	// A repo whose served files disagree drops to a per-file map; the count is the
	// same for every quant, so the first entry carrying one answers.
	const fixture = repoManifest({ files: files({ "m-Q4_K_M.gguf": 6 }) });
	try {
		const estimate = repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {
			"acme/model-GGUF": { files: { "m-Q4_K_M.gguf": { arch: "llama", params: 7.5 * G } } },
		});
		assert.equal(estimate.paramsB, 7.5);
		assert.equal(estimate.source, "measured");
	} finally {
		fixture.cleanup();
	}
});

test("nothing to size on stays unsized", () => {
	// A repo whose only rate is a tag no sample measured, with no Hub datum: the
	// answer is "unknown", which keeps every row (docs/d170) rather than guessing.
	const fixture = repoManifest({ files: files({ "m-IQ9_XXS.gguf": 9 }) });
	try {
		assert.deepEqual(repoParamsEstimate(fixture.manifests, fixture.libDir, fixture.repo, {}), {
			paramsB: null,
			source: null,
			spread: null,
			excluded: [],
		});
	} finally {
		fixture.cleanup();
	}
});
