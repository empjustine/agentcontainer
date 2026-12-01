/**
 * @fileoverview model-entries.mjs — the GGUF facts two tools must agree on:
 * shard expansion, the de-sharded main-GGUF view of a repo manifest, and the
 * full-precision tag. They live here rather than in the caller because the
 * curating generator and the manifest-authoring tool (20-propose-entries.mjs) both
 * need them, and a second copy is the drift this repo keeps paying for: the
 * retired downloader carried its own SPLIT_RE "kept in sync" by a comment.
 *
 * Nothing here reads the host or the Hub: these are pure functions over a
 * committed repo manifest (lib/hf-manifests/<org>--<repo>.json) and filenames.
 */

/**
 * Tail of one shard inside a split GGUF ("...-00001-of-00002.gguf"). Shard
 * groups are summed under the de-sharded name, so a repo's footprint per quant
 * is one number whether or not it was uploaded split.
 * @type {RegExp}
 */
export const GGUF_SHARD_RE = /-\d{5}-of-\d{5}\.gguf$/;

/**
 * Normalize a (possibly sharded) GGUF filename to its 00001 shard — llama.cpp
 * auto-loads sibling shards when pointed at the first one, and a model entry
 * must name shard 1.
 * @param {string} filename
 * @returns {string} the 00001-shard filename
 */
export function shardOne(filename) {
	const m = /-(\d{5})-of-(\d{5})\.gguf$/.exec(filename);
	if (m === null) {
		return filename;
	}
	return `${filename.slice(0, m.index)}-00001-of-${m[2]}.gguf`;
}

/**
 * Expand a sharded GGUF filename to ALL of its shards: llama-server needs the
 * complete set present, so both the curated manifest and its consumer list
 * every shard.
 * @param {string} filename
 * @returns {string[]} every shard filename
 */
export function allShards(filename) {
	const first = shardOne(filename);
	// the shard groups are all required, so a match carries them — the guard
	// below is the noUncheckedIndexedAccess narrowing of that fact.
	const m = /-(\d{5})-of-(\d{5})\.gguf$/.exec(first);
	const width = m?.[1]?.length;
	const total = m?.[2];
	if (m === null || width === undefined || total === undefined) {
		return [first];
	}
	const base = first.slice(0, first.length - m[0].length);
	return Array.from(
		{ length: Number(total) },
		(_, i) => `${base}-${String(i + 1).padStart(width, "0")}-of-${total}.gguf`,
	);
}

/**
 * Bytes per parameter of every full-precision GGUF the repos publish — the ONE
 * home of both "is this file full precision" and "how big is a parameter in
 * it". The size estimate (lib/curation.mjs's totalParamsB) and the display rule
 * read this map, because two per-tag lists drifted: F32 was in neither, so an
 * F32-only repo went unsized and an F32 entry survived the very rule that hid
 * its BF16 sibling, at twice the bytes (docs/d202).
 *
 * Order matters: "bf16" precedes "f16", since "…BF16" also ends with "f16".
 * @type {Readonly<Record<string, number>>}
 */
export const FULL_PRECISION_BYTES_PER_PARAM = { f32: 4, bf16: 2, f16: 2 };

/**
 * Anywhere-in-the-name form of the same tags, for "this file is full precision
 * spelled oddly" — the size estimate's bare-upload fallback must not read a
 * file that mentions a full-precision tag but does not end with one.
 * @type {RegExp}
 */
export const FULL_PRECISION_NAME_RE = new RegExp(
	Object.keys(FULL_PRECISION_BYTES_PER_PARAM).join("|"),
	"i",
);

/**
 * The quant token a filename ends with, at a token boundary — the shapes the
 * entries file's labels and the publishers' own names use (Q4_K_M, UD-Q2_K_XL,
 * IQ1_M, MXFP4_MOE, IQ2_S-2.56bpw). Last match wins:
 * gemma-4-31B-it-UD-Q2_K_XL.gguf must not label itself "Q2_K_XL" or "31B".
 *
 * One home, because two readers ask the same question with different ends in
 * view: 20-propose-entries.mjs takes the label to offer, this file takes the
 * bits per weight behind it.
 * @type {RegExp}
 */
export const QUANT_TOKEN_RE =
	/(?:^|[-.])((?:UD-)?(?:IQ\d[A-Z0-9_]*|Q\d[A-Z0-9_]*|TQ\d[A-Z0-9_]*|MXFP4[A-Z0-9_]*|NVFP4[A-Z0-9_]*|BF16|F16|F32|FP8)(?:-\d+(?:\.\d+)?bpw)?)\.[Gg][Gg][Uu][Ff]$/g;

/**
 * The bits per weight every quant tag's files actually came out at, with the
 * spread the fleet's own repos showed for it — `tag: [bits, spread]`.
 *
 * Measured, not copied from llama.cpp: each value is the median of
 * `file bytes ÷ full-precision bytes × 16` over every repo here that publishes
 * both a quant and a full-precision build of the same model, and the spread is
 * that sample's (max/min − 1). It is a committed table rather than a runtime
 * derivation, because the estimate must read the same on a prep box with half
 * the manifests and the derivation is a doc'd procedure (docs/d276).
 *
 * WHY the spread is part of the value: `Q8_0` lands within 2% across 25 repos,
 * so it is nearly a measurement, while `UD-Q2_K_XL` spans 2.68 … 4.13 bpw (54%)
 * because a dynamic recipe is re-tuned per model — a witness worth a fraction of
 * the vote, not a wrong one. A tag the table does not know contributes nothing.
 * @type {Readonly<Record<string, readonly [number, number]>>}
 */
export const QUANT_BITS_PER_WEIGHT = {
	Q1_0: [1.32, 0],
	IQ1_S: [1.78, 0],
	IQ1_M: [1.95, 0],
	IQ2_XXS: [2.24, 0],
	IQ2_XS: [2.46, 0],
	IQ2_S: [2.51, 0],
	IQ2_M: [2.86, 0.2],
	IQ3_XXS: [3.49, 0.11],
	IQ3_XS: [3.82, 0.02],
	IQ3_S: [3.56, 0],
	IQ3_M: [3.98, 0],
	IQ4_XS: [4.44, 0.2],
	IQ4_NL: [4.67, 0.16],
	Q2_K: [3.03, 0.14],
	Q2_K_L: [3.07, 0.36],
	Q3_K_S: [3.67, 0.22],
	Q3_K_M: [3.9, 0.14],
	Q3_K_L: [4.39, 0.11],
	Q3_K_XL: [5.02, 0.2],
	Q4_0: [4.7, 0.16],
	Q4_1: [5.13, 0.09],
	Q4_K_S: [4.71, 0.15],
	Q4_K_M: [4.96, 0.12],
	Q4_K_L: [5.62, 0.09],
	Q4_K_XL: [5.41, 0],
	Q5_0: [5.55, 0],
	Q5_K_S: [5.62, 0.04],
	Q5_K_M: [5.74, 0.04],
	Q5_K_L: [6.29, 0.06],
	Q6_K: [6.59, 0.18],
	Q6_K_L: [7.16, 0.02],
	Q6_K_XL: [7.37, 0],
	Q8_0: [8.51, 0.02],
	Q8_K_XL: [11.33, 0],
	MXFP4_MOE: [4.89, 0.16],
	NVFP4: [5.91, 0],
	"UD-IQ1_S": [2.3, 0.66],
	"UD-IQ1_M": [2.43, 0.57],
	"UD-IQ2_S": [2.47, 0],
	"UD-IQ2_XS": [3.31, 0.54],
	"UD-IQ2_XXS": [2.54, 0.49],
	"UD-IQ2_M": [2.83, 0.57],
	"UD-IQ3_XXS": [3.2, 0.36],
	"UD-IQ3_S": [3.37, 0.14],
	"UD-IQ3_M": [4.05, 0],
	"UD-IQ4_XS": [4.09, 0.1],
	"UD-IQ4_NL": [4.12, 0.08],
	"UD-IQ4_NL_XL": [4.5, 0],
	"UD-Q2_0": [3.19, 0],
	"UD-Q2_K_XL": [3.15, 0.54],
	"UD-Q3_K_S": [3.54, 0],
	"UD-Q3_K_M": [3.73, 0.1],
	"UD-Q3_K_XL": [4.01, 0.38],
	"UD-Q4_K_S": [4.73, 0.16],
	"UD-Q4_K_M": [5.04, 0.11],
	"UD-Q4_K_XL": [5.05, 0.2],
	"UD-Q5_K_S": [5.67, 0.09],
	"UD-Q5_K_M": [6.01, 0.22],
	"UD-Q5_K_L": [5.68, 0],
	"UD-Q5_K_XL": [6.03, 0.31],
	"UD-Q6_K": [6.69, 0.14],
	"UD-Q6_K_L": [7.08, 0],
	"UD-Q6_K_M": [6.76, 0],
	"UD-Q6_K_XL": [7.31, 0.16],
	"UD-Q8_K_L": [8.21, 0],
	"UD-Q8_K_XL": [9.16, 0.21],
	"UD-TQ1_0": [2.22, 0],
};

/**
 * The quant tag a name ends with and the bits per weight behind it.
 *
 * A bpw the FILE spells (`byteshape` publishes `…-IQ4_XS-4.14bpw.gguf`) wins
 * over the table: it is that repo's own measurement, and one tag can carry two
 * different rates there (IQ4_XS appears at 4.14 and 5.64 bpw in a single repo),
 * which no table can know.
 * @param {string} name GGUF path, basename, or a model entry's `:quant` label
 * @returns {{tag: string, bpw: number, spread: number, spelled: boolean}|null}
 *   null for a full-precision or untagged file, and for a tag the table does not
 *   know — an unknown rate is no witness, never a guessed one
 */
export function quantBitsPerWeight(name) {
	// The shard tail is stripped first: both a manifest key and an entry name reach
	// here, and "…-Q4_K_M-00002-of-00003.gguf" still carries the tag Q4_K_M.
	const base = (name.split("/").pop() ?? name).replace(GGUF_SHARD_RE, ".gguf");
	/** @type {RegExpExecArray|null} */
	let last = null;
	for (const m of base.matchAll(QUANT_TOKEN_RE)) {
		last = m;
	}
	const label = last?.[1];
	if (label === undefined) {
		return null;
	}
	const spelled = /-(\d+(?:\.\d+)?)bpw$/i.exec(label)?.[1];
	const tag = label.replace(/-\d+(?:\.\d+)?bpw$/i, "");
	if (spelled !== undefined) {
		return { tag, bpw: Number(spelled), spread: 0, spelled: true };
	}
	const measured = QUANT_BITS_PER_WEIGHT[tag];
	if (measured === undefined) {
		return null;
	}
	return { tag, bpw: measured[0], spread: measured[1], spelled: false };
}

/**
 * @param {string} name a GGUF path or basename, with or without the extension,
 *   sharded or whole, or a model entry's bare ":quant" label
 * @returns {string|null} the full-precision tag the name ENDS with (a key of
 *   FULL_PRECISION_BYTES_PER_PARAM), or null for a quant or an untagged file
 */
export function fullPrecisionTag(name) {
	// shards are stripped first: a model entry and the repo manifest both name the
	// 00001 shard, so "...-BF16-00001-of-00002.gguf" must still read as BF16
	const base = (name.split("/").pop() ?? "")
		.replace(GGUF_SHARD_RE, "")
		.replace(/\.gguf$/i, "")
		.toLowerCase();
	for (const tag of Object.keys(FULL_PRECISION_BYTES_PER_PARAM)) {
		if (base.endsWith(tag)) {
			return tag;
		}
	}
	return null;
}

/**
 * The repo manifest's main GGUFs, shard groups summed under the de-sharded
 * name. Drafter and side-build files carry sizes unrelated to the weights (a
 * dflash bf16 once read a 27B blend as 1.9B), so they are excluded by the same
 * prefix rule llama.cpp uses to tell them apart from weights.
 * @param {Array<{path: string, size: number}>} files repo manifest files
 * @returns {Map<string, number>} de-sharded main GGUF path -> bytes
 */
export function mainGgufSizes(files) {
	/** @type {Map<string, number>} */
	const sizes = new Map();
	for (const f of files) {
		if (!f.path.endsWith(".gguf")) { continue; }
		if (isSidecarFile(f.path)) { continue; }
		const key = f.path.replace(GGUF_SHARD_RE, ".gguf");
		sizes.set(key, (sizes.get(key) ?? 0) + f.size);
	}
	return sizes;
}

/**
 * A file a repo ships BESIDE its weights: never one of the quantization choices
 * the catalog names, so it must not be counted as a main GGUF either.
 *
 * Two families, because their names are built differently:
 *
 *   - PREFIXED sidecars — the projector (`mmproj-`), the MTP drafter and the
 *     partial dflash/dspark artifacts, plus `imatrix`: the prefix rule is the
 *     one llama.cpp itself applies to tell a sidecar from weights.
 *   - WORD sidecars — the quant-recipe matrix and the n-gram/Engram lookup
 *     table, which sit mid-name and carry a quant tag they never select. The
 *     DeepSeek Coder uploads are the case that made this explicit: their Engram
 *     table is shard 6 of the release, published as
 *     `DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf`, so a name-only reader reports
 *     `IQ4_NL` as an alternative quant of a repo whose only quant is `IQ2_XXS`
 *     — which then keeps a `:quant` label d210 says it must not have
 *     (docs/d238).
 *
 * The same vocabulary lives in `_hf_cache.py`'s `is_model_file` (the python
 * scanners) and `10-fetch-hf-manifests.py`'s `SIDECAR_RE` (tag resolution);
 * three homes because three languages, and each carries this reason.
 * @param {string} path repo-relative file path
 * @returns {boolean}
 */
function isSidecarFile(path) {
	if (/(^|\/)(mmproj|mtp|dflash|dspark)-/iu.test(path)) {
		return true;
	}
	const base = path.split("/").pop() ?? "";
	return /(?:^|[^a-z0-9])(?:imatrix|engram|ngram|n-gram)(?:[^a-z0-9]|$)/iu.test(
		base,
	);
}

