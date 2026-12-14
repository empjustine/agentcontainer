/**
 * @fileoverview lib/curation.mjs — the entry rules two tools must agree on: the
 * quant-display thresholds, the projector and shard resolution, the defaults an
 * entry omits, and the context facts. 30-curate.mjs writes the provisioning plan
 * with them; 80-generate-config.mjs resolves the same files for the layer it
 * renders. One home, because the pair drifting apart is what a curated manifest
 * exists to prevent (docs/d212, d254).
 *
 * Nothing here reads the host or the Hub: the inputs are 07-model-entries.json,
 * the committed repo manifests under lib/hf-manifests/ and lib/gguf-facts.json,
 * so curation runs on a prep box with no GPU and no model cache (docs/d254).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { logInfo, logWarn } from "./log.mjs";
import {
	FULL_PRECISION_BYTES_PER_PARAM,
	FULL_PRECISION_NAME_RE,
	GGUF_SHARD_RE,
	QUANT_TOKEN_RE,
	allShards,
	fullPrecisionTag,
	mainGgufSizes,
	quantBitsPerWeight,
} from "./model-entries.mjs";

/**
 * Implicit entry defaults: keys an entry may omit because the generator owns
 * them. `ctx-size` is NOT one of them — the window comes from the model's own
 * GGUF header via lib/gguf-facts.json, capped by the fleet's window policy
 * (CTX_CAP, KV_BOUND_WEIGHT_SHARE; docs/d197, d285).
 *
 * Both cache types default to llama.cpp's f16. `cache-type-k` exists only for the
 * family whose KV cache is what fills the card (docs/d292): quantizing keys is
 * the half of the KV trade that moves KLD, so a row writes the key it measured
 * and every other row inherits f16 (docs/d206). An entry that quantizes either
 * type quantizes the drafter's cache with it.
 * @type {Record<string, number|string>}
 */
export const DEFAULTS = {
	"cache-type-k": "f16",
	"cache-type-v": "f16",
	parallel: 1,
};

/**
 * Spec type for an entry that declares a `model-draft` sidecar but no kind of
 * its own (unsloth ships MTP sidecars under the repo's MTP/ subdir). A dflash
 * or dspark sidecar must name its type in the model entry instead: llama.cpp refuses
 * a type that does not match the drafter's head, and a DSpark drafter without a
 * confidence head refuses `--spec-draft-p-min` (docs/d206).
 * --model-draft ALONE is a no-op for speculation when the target model is a
 * local path: the server only auto-infers the spec type on the --hf-repo
 * download path, so --spec-type must be emitted explicitly.
 * @type {string}
 */
export const DEFAULT_SPEC_TYPE = "draft-mtp";

/**
 * Image token budget for vision modes when an entry carries no
 * `image-min-tokens`/`image-max-tokens` pair. The pair sits in the manifest
 * only as a deviation from this value (gemma-4's 1120), so absence stays the
 * compact spelling of "the default" instead of 40 identical entries.
 * @type {number}
 */
export const IMAGE_TOKENS_DEFAULT = 1024;

/**
 * The card every size rule is measured against: the fleet's serving GPU, a
 * 16 GiB-class board (15.98 GiB measured from
 * `/sys/class/drm/card1/device/mem_info_vram_total` on tlalocayotl). A
 * constant, not a probe: `config.d` is a committed artifact, so its contents
 * must not change with the card of whichever host regenerates it (d050). A
 * different fleet card moves this number and the shares below, together.
 * @type {number}
 */
export const FLEET_VRAM_GIB = 16;

/**
 * Share of `FLEET_VRAM_GIB` a repo's weights are estimated to occupy when
 * served, i.e. what is left for the KV cache on that card.
 *
 * Total parameters (not active) times the fleet's serving bytes per parameter:
 * the Q4–Q8 ladder this manifest publishes averages ~1 GiB per billion, the round
 * number every threshold below is set on. Total, not active, on purpose — a
 * 35B-A3B still has to LOAD 35B of weights, and that is what competes with the
 * KV cache for VRAM.
 *
 * Rules quote this share rather than a parameter count so one line reads the
 * same on any card: ~4B ≈ 25%, ~8B ≈ 50%, ~12B ≈ 75% of a 16 GiB board
 * (docs/d199).
 * @param {number} paramsB total parameters, in billions
 * @returns {number} estimated share of the fleet card (1 = the whole card)
 */
export function weightsVramShare(paramsB) {
	return paramsB / FLEET_VRAM_GIB;
}

/**
 * Share of the card a GGUF of these bytes claims once loaded — the one unit
 * conversion the display rules measure a entry with, so a ceiling and the entry it
 * judges cannot disagree. Decimal GB, the unit `totalParamsB` reports, so the
 * two readings of one file agree.
 * @param {number} bytes
 * @returns {number} share of the fleet card (1 = the whole card)
 */
export function bytesVramShare(bytes) {
	return bytes / 1e9 / FLEET_VRAM_GIB;
}

/**
 * "Small model" line: weights under a quarter of the card. The cheap-quant
 * cut reads it: below the line every quant is servable, so the cheapest ones
 * are noise in a catalog this size (docs/d200).
 * @type {number}
 */
export const SMALL_MODEL_VRAM_SHARE = 0.25;

/**
 * Projector quant preference, best first. BF16 is the fleet ceiling for a
 * projector: the file is tiny, so the F16 half-precision buy is a lossy
 * trade for nothing (docs/d197). F16 stays a valid explicit override; the
 * rest are last resorts for repos that publish nothing better.
 * @type {readonly string[]}
 */
export const MMPROJ_QUANT_PRIORITY = ["bf16", "f16", "f32", "q8_0"];

/**
 * @param {string} path a manifest file path
 * @returns {number} index into MMPROJ_QUANT_PRIORITY, or the list length
 */
export function mmprojRank(path) {
	const quant = /mmproj-(.+)\.gguf$/i.exec(path)?.[1]?.toLowerCase() ?? "";
	const rank = MMPROJ_QUANT_PRIORITY.indexOf(quant);
	return rank === -1 ? MMPROJ_QUANT_PRIORITY.length : rank;
}

/**
 * The projector a repo should serve, straight from its committed manifest.
 * This is the ONE home of vision capability: a per-entry `mmproj` key drifted
 * (2 of gemma-4-12b's 21 entries carried it) because the capability is a repo
 * fact, not a quant fact (docs/d197).
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @returns {string|null} manifest path of the best projector, or null
 */
export function repoMmproj(manifests, libDir, repo) {
	const candidates = repoManifest(manifests, libDir, repo)
		.files.map((f) => f.path)
		.filter((path) => /(^|\/)mmproj-.*\.gguf$/i.test(path));
	if (candidates.length === 0) {
		return null;
	}
	candidates.sort((a, b) => mmprojRank(a) - mmprojRank(b) || a.localeCompare(b));
	return candidates[0] ?? null;
}

/**
 * Index the image-token budget declared anywhere in this repo, so an entry
 * that gains vision by the projector fill inherits its family's budget
 * (gemma-4: 1120) instead of silently dropping to the generic default.
 * Returns the index; it is state of the RUN, created and passed by main.
 * @param {Record<string, any>[]} entries the RAW models array (the record of
 * every quant, so pruning cannot empty a repo of its declared pair)
 * @returns {Map<string, {min: number, max: number}>} repo -> budget
 */
export function indexImageTokens(entries) {
	/** @type {Map<string, {min: number, max: number}>} */
	const imageTokens = new Map();
	for (const entry of entries) {
		const repo = entry["hf-repo"].split(":")[0];
		const min = entry["image-min-tokens"];
		const max = entry["image-max-tokens"];
		if (typeof min !== "number" || typeof max !== "number") {
			continue;
		}
		const seen = imageTokens.get(repo);
		if (seen && (seen.min !== min || seen.max !== max)) {
			logWarn("repo declares two image-token budgets — keeping the first", {
				repo,
				kept: seen,
				ignored: { min, max },
			});
			continue;
		}
		imageTokens.set(repo, { min, max });
	}
	return imageTokens;
}

/**
 * Precision order for a repo's published lookup table, the same chain
 * MMPROJ_QUANT_PRIORITY encodes for projectors: the table is read one row per
 * token either way, so the fleet takes the highest precision it can mmap
 * (docs/d276) and a tag the list does not name sorts last.
 */
export const TABLE_QUANT_PRIORITY = ["bf16", "f16", "f32", "q8_0"];

/**
 * A lookup table published as its own file: `<model>-Engram-<TAG>.gguf`
 * (the DeepSeek Coder's shard 6) or `ngram/<model>-ngram-<TAG>.gguf` (the
 * Qwen4 GSQ-RCO uploads). The TAG is what TABLE_QUANT_PRIORITY ranks.
 */
const TABLE_RE = /(?:engram|n-?gram)[-_](.+)\.gguf$/i;

/**
 * The quant tag of a published lookup table, lowercase, or `""` when the path
 * is not one.
 * @param {string} path repo-relative file path
 * @returns {string} e.g. `bf16` for `ngram/Qwen4-ngram-BF16.gguf`
 */
function publishedTableTag(path) {
	return ((path.split("/").pop() ?? "").match(TABLE_RE)?.[1] ?? "").toLowerCase();
}

/**
 * Lower ranks are served first. A tag the priority list does not name sorts
 * after every named one and is still served when it is the only table.
 * @param {string} tag a `publishedTableTag` result
 * @returns {number} rank
 */
function tableRank(tag) {
	const named = TABLE_QUANT_PRIORITY.indexOf(tag);
	return named === -1 ? TABLE_QUANT_PRIORITY.length : named;
}

/**
 * The shard paths an entry actually serves. Some upstreams upload the final
 * shard under another name (the DeepSeek Coder's Engram table is shard 6, the
 * Qwen4 GSQ-RCO cards' n-gram table is shard 2 of every quant); the committed
 * manifest is still the authority, so ONE missing trailing shard falls back to
 * that repo's lookup table — highest precision first, because an upload may
 * publish the table in more than one build and only one can be the shard. The
 * emitted --shard is already a comma list of these paths (docs/d210), so no
 * per-entry alias encoding or cache symlink is involved (docs/d197).
 * @param {Record<string, any>} m one manifest entry (with DEFAULTS applied)
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @returns {string[]} repo-relative shard paths in serving order
 */
export function entryShards(m, manifests, libDir) {
	const repo = m["hf-repo"].split(":")[0];
	const shipped = repoManifest(manifests, libDir, repo).files.map((f) => f.path);
	const declared = allShards(m.model);
	if (declared.length < 2) {
		return declared;
	}
	const present = new Set(shipped);
	const missing = declared.filter((f) => !present.has(f));
	if (missing.length === 0) {
		return declared;
	}
	const last = declared.at(-1);
	if (missing.length !== 1 || missing[0] !== last || last === undefined) {
		throw new Error(
			`model ${m["hf-repo"]} is missing shards ${missing.join()} from its committed hf-manifest — the lookup-table fallback replaces one trailing shard only`,
		);
	}
	const tables = shipped
		.filter((path) => publishedTableTag(path) !== "")
		.sort(
			(a, b) =>
				tableRank(publishedTableTag(a)) - tableRank(publishedTableTag(b)) ||
				a.localeCompare(b),
		);
	const table = tables.at(0);
	if (table === undefined) {
		throw new Error(
			`model ${m["hf-repo"]} needs an Engram or n-gram GGUF in its hf-manifest to replace missing shard ${last}`,
		);
	}
	return [...declared.slice(0, -1), table];
}

/**
 * Validate an entry against its committed manifest, then fill what the
 * manifest proves. A declared file the manifest does not carry is a HARD
 * ERROR — except for one trailing shard that entryShards resolves from the
 * repo's published lookup table: the manifest is committed truth, so any other
 * miss is a typo or a stale entry, never a host state (docs/d197).
 * @param {Record<string, any>} m one manifest entry (with DEFAULTS applied)
 * @param {ManifestCache} manifests
 *   the run's manifest cache (main owns it)
 * @param {string} libDir this folder's own lib/
 * @param {Map<string, {min: number, max: number}>} imageTokens repo -> budget
 * @returns {void} mutates m: resolves `mmproj`, fills the image-token pair
 */
export function resolveEntryFiles(m, manifests, libDir, imageTokens) {
	const repo = m["hf-repo"].split(":")[0];
	const shipped = new Set(
		repoManifest(manifests, libDir, repo).files.map((f) => f.path),
	);
	const declared = entryShards(m, manifests, libDir);
	const expected = allShards(m.model);
	if (declared.at(-1) !== expected.at(-1)) {
		logWarn("missing trailing shard replaced by the repo's lookup table", {
			repo,
			missing: expected.at(-1),
			table: declared.at(-1),
		});
	}
	if (m.mmproj) {
		declared.push(m.mmproj);
	}
	if (m["model-draft"]) {
		declared.push(m["model-draft"]);
	}
	for (const file of declared) {
		if (!shipped.has(file)) {
			throw new Error(
				`model ${m["hf-repo"]} declares ${file}, which its committed hf-manifest does not carry (re-run 10-fetch-hf-manifests.py, then fix the model entry)`,
			);
		}
	}

	const preferred = repoMmproj(manifests, libDir, repo);
	if (m.mmproj && preferred !== null && m.mmproj !== preferred) {
		logWarn("projector is not this repo's BF16 pick — valid override, kept", {
			repo,
			declared: m.mmproj,
			preferred,
		});
	}
	const projector = m.mmproj ?? preferred;
	if (projector) {
		m.mmproj = projector;
		const tokens = imageTokens.get(repo);
		m["image-min-tokens"] ??= tokens?.min ?? IMAGE_TOKENS_DEFAULT;
		m["image-max-tokens"] ??= tokens?.max ?? IMAGE_TOKENS_DEFAULT;
	} else {
		delete m.mmproj;
	}
}

/**
 * Generate the 10-local-llm-inference layer.
 * Capability-gated by the CALLER (container backend + GPU devices; see the
 * orchestration block in 80-generate-config.mjs), which takes that answer as its
 * `deps.endpoint` port; this layer builder never re-checks viability itself.
 * @returns {void}
 */

// --- quant-display pruning ---------------------------------------------------

/**
 * The tag a model entry serves, read from the file it points at and, failing
 * that, from the entry's `:quant` label. The label is not a second derivation of
 * the same fact: some repos upload full precision untagged (Spark's
 * `Spark-X2.6-4B.gguf`, which 10-fetch-hf-manifests.py reports as label-only), and
 * the label is the only place that survives. Reading the file first keeps the
 * label from overriding a name that disagrees (docs/d202).
 * @param {Record<string, any>} e one model entry
 * @returns {string|null}
 */
export function entryFullPrecisionTag(e) {
	const label = e["hf-repo"].split(":")[1];
	return fullPrecisionTag(e.model) ?? (label ? fullPrecisionTag(label) : null);
}

/**
 * FULL-PRECISION entries (BF16, F16, F32) are hidden where the entry itself would
 * claim more than half the card: half the VRAM on weights alone leaves no room
 * for the KV cache the same model needs, so the variant can only ever bloat the
 * config. Measured on the entry's OWN bytes, never on a 2-byte-per-parameter
 * estimate — an F32 is twice that size — and never to the point of deleting a
 * repo that publishes nothing else: that repo keeps its smallest such entry.
 * Below the line a full-precision variant is genuinely useful and stays.
 * @type {number}
 */
export const FULL_PRECISION_MAX_VRAM_SHARE = 0.5;

/**
 * The low-quant rule's two numbers. A small model (SMALL_MODEL_VRAM_SHARE) has
 * every quant servable, so its cheapest entries are noise in a catalog this size:
 * cut at most CHEAP_QUANT_DROP_MAX of them, and never below
 * CHEAP_QUANT_KEEP_MIN entries — a repo with few quants must keep a servable
 * ladder, so the floor counts entries, not dropped quants (docs/d200 made this
 * gentler than d170's four/two).
 * @type {number}
 */
export const CHEAP_QUANT_DROP_MAX = 3;

/**
 * @type {number}
 */
export const CHEAP_QUANT_KEEP_MIN = 3;

/**
 * Fleet context ceiling. A row serves the window its own GGUF header states up
 * to this line, unless its weights are too large to hold that window (see
 * KV_BOUND_WEIGHT_SHARE).
 *
 * The ceiling is enforced at generation time because `--fit` cannot do it: that
 * flag adjusts `n_ctx` only when the user left `--ctx-size` at 0, and this
 * generator always emits a number (d285). A pinned window is therefore never
 * reconciled at launch — a host too small for it spills layers to the CPU, or
 * fails the fit, which llama.cpp reports as a WARNING and then loads anyway.
 * @type {number}
 */
export const CTX_CAP = 262_144;

/**
 * Share of `FLEET_VRAM_GIB` a row's served weights may claim and still serve the
 * window its header states. Past this line the card is the constraint, not the
 * header: the KV cache is what fills it (the `Qwen3.8-27B` rows pay 34 KiB per
 * token at the served quantized caches, 8.6 GiB at 262144 — 49 KiB and 12 GiB
 * with `f16` keys, docs/d292), and nothing in the launch halves the window.
 * @type {number}
 */
export const KV_BOUND_WEIGHT_SHARE = 0.5;

/**
 * The window a row serves once its weights cross KV_BOUND_WEIGHT_SHARE — the
 * fleet's practical serving window. 128000 is LFM2.5-8B-A1B's stated limit and
 * sits just under the 131072 of the other common 128K-class windows
 * (LFM2.5-24B-A2B, gemma-4-E4B); it doubles the KV cache the earlier 65536
 * budgeted, so a host that cannot hold it pays in CPU-spilled layers.
 * @type {number}
 */
export const KV_BOUND_CTX = 128_000;

/**
 * Context used only when neither the entry pins one nor lib/gguf-facts.json
 * knows the model — a freshly added entry, before `gguf_context_length.py
 * records them. Conservative on purpose: an unknown window must not claim a
 * bigger one than the fleet default has always served.
 * @type {number}
 */
export const CTX_FALLBACK = 65_536;

/**
 * GGUF header truth for the files these entries serve, keyed by repo — a repo
 * whose served files disagree drops to a per-file map (`files`). Written by
 * `40-provision-models.py` from the GGUFs it provisioned, pruned
 * to configured files, normalized (sorted, integers, no timestamp) so a refresh
 * re-writes the same bytes. A hand value here would be a second home for a
 * header fact, which is how "marketing" 256K claims leaked into the manifest
 * (docs/d197).
 * @type {Record<string, Fact|{files: Record<string, Fact>}>}
 * @typedef {{arch?: string, "ctx-native"?: number, params?: number}} Fact
 */
/**
 * lib/gguf-facts.json — the header facts read once from the provisioned bytes.
 * One loader, because two tools read it in the same run: 30-curate.mjs's display
 * rules and 20-propose-entries.mjs's offer (docs/d197). `params` is the measured
 * parameter count, summed over a split model's shards (docs/d276).
 * @param {string} libDir this folder's own lib/
 * @returns {Record<string, Fact|{files: Record<string, Fact>}>}
 */
export function loadGgufFacts(libDir) {
	return JSON.parse(readFileSync(join(libDir, "gguf-facts.json"), "utf-8"));
}
/**
 * @param {Record<string, Fact|{files: Record<string, Fact>}>} ggufFacts the
 *   committed GGUF header facts (read by main)
 * @param {Record<string, any>} m one manifest entry (with DEFAULTS applied)
 * @returns {number|null} this entry's file's header `context_length`, or null
 * when the facts file has nothing for it
 */
export function factsCtxNative(ggufFacts, m) {
	const fact = ggufFacts[m["hf-repo"].split(":")[0]];
	const perFile = /** @type {any} */ (fact)?.files?.[m.model] ?? fact;
	return typeof perFile?.["ctx-native"] === "number" ? perFile["ctx-native"] : null;
}

/**
 * The committed hf-manifest for one repo — the ONE loader for every fact
 * generation takes from it: which files the repo ships (entry validation and
 * the projector choice), the total parameter count (d170's rule) and the
 * resolved commit (the bake fallback when the host cache lacks the entry).
 * Throws when the manifest is absent: a repo with no manifest is a model entry
 * whose files nothing can vouch for. The cache is the RUN's (main creates it),
 * so a second run never answers from a previous one.
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @returns {Manifest}
 */
export function repoManifest(manifests, libDir, repo) {
	const cached = manifests.get(repo);
	if (cached) {
		return cached;
	}
	const manifestPath = join(libDir, "hf-manifests", `${repo.replace("/", "--")}.json`);
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
		/** @type {Manifest} */
		const manifest = {
			commit: typeof parsed.commit === "string" ? parsed.commit : null,
			files: parsed.files,
		};
		// The Hub's parse travels with the files it describes: it is one input to
		// the parameter count, and a manifest republished without it must not keep
		// answering from the previous one (docs/d276).
		if (parsed.gguf !== undefined) {
			manifest.gguf = parsed.gguf;
		}
		manifests.set(repo, manifest);
		return manifest;
	} catch (err) {
		throw new Error(
			"generation needs the committed hf-manifest for " + repo +
				" (" + manifestPath + "): " + /** @type {Error} */ (err).message,
		);
	}
}

/**
 * Bytes one row's served weights claim on the card — the same shard sums the
 * quant-display rules measure a repo with, resolved for THIS entry's file (a
 * repo's posteriors are not what competes with the KV cache). Sidecars are
 * excluded by `mainGgufSizes`, so a projector or drafter is not counted twice.
 * @param {Record<string, any>} m one entry (with DEFAULTS applied)
 * @param {ManifestCache} manifests the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @returns {number} bytes
 */
export function servedWeightBytes(m, manifests, libDir) {
	const sizes = repoGgufSizes(
		manifests,
		libDir,
		m["hf-repo"].split(":")[0],
	);
	let bytes = 0;
	for (const file of entryShards(m, manifests, libDir)) {
		bytes += sizes.get(file.replace(GGUF_SHARD_RE, ".gguf")) ?? 0;
	}
	return bytes;
}

/**
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @returns {Map<string, number>} de-sharded main GGUF path -> bytes
 */
export function repoGgufSizes(manifests, libDir, repo) {
	return mainGgufSizes(repoManifest(manifests, libDir, repo).files);
}

/**
 * One repo's committed manifest (lib/hf-manifests/<org>--<repo>.json) — the ONE
 * shape every consumer of a manifest reads. `gguf` is the Hub's own parse of one
 * file in the repo, recorded by 10-fetch-hf-manifests.py: `total` is that file's
 * exact parameter count, `totalFileSize` names WHICH file it came from, and the
 * pair is only usable when the size lands on a weights group (docs/d276).
 * @typedef {{commit: string|null, files: Array<{path: string, size: number}>, gguf?: {total?: number, totalFileSize?: number, architecture?: string}}} Manifest
 */

/**
 * @typedef {Map<string, Manifest>} ManifestCache
 */

/**
 * A repo's parameter count with the evidence behind it, so a reader can tell a
 * measurement from an estimate without opening a manifest (docs/d276).
 * @typedef {{paramsB: number|null, source: "measured"|"ladder"|"mixed"|null, spread: number|null, excluded: string[]}} ParamsEstimate
 */

/**
 * How far a witness may sit from the pooled answer, beyond its OWN measured
 * noise, before it is an outlier. 20% is the widest agreement the fleet's own
 * ladders show where the recipes are standard (docs/d276). A witness is
 * therefore gated at `PARAMS_OUTLIER_TOLERANCE + its own spread`: a `UD-*` rate
 * that moves 54% across repos is not an outlier for being 40% off, and a `Q8_0`
 * that moves 2% is.
 * @type {number}
 */
export const PARAMS_OUTLIER_TOLERANCE = 0.2;

/**
 * One file's, or the Hub's, reading of the parameter count, with the two numbers
 * that decide its vote: `weight` (how much it counts) and `noise` (how far off it
 * is expected to be, which widens its outlier gate).
 * @typedef {{label: string, paramsB: number, weight: number, noise: number}} Witness
 */

/**
 * @param {number} spread a tag's measured cross-repo spread
 * @returns {number} the vote a tabulated bpw casts: a tag whose files land within
 *   2% of each other is nearly a measurement (0.83), one that varies by half its
 *   own value is a weak witness (0.17)
 */
function tabulatedWeight(spread) {
	return 1 / (1 + 10 * spread);
}

/**
 * Every quant's own estimate of the parameter count: `bytes × 8 ÷ bpw`.
 * @param {Map<string, number>} sizes from mainGgufSizes
 * @returns {Witness[]}
 */
function quantWitnesses(sizes) {
	/** @type {Witness[]} */
	const witnesses = [];
	for (const [key, bytes] of sizes) {
		const rate = quantBitsPerWeight(key);
		if (rate === null) {
			continue;
		}
		witnesses.push({
			label: key,
			paramsB: (bytes * 8) / rate.bpw / 1e9,
			// A spelled bpw is that repo's own measurement of this file.
			weight: rate.spelled ? 1 : tabulatedWeight(rate.spread),
			noise: rate.spread,
		});
	}
	return witnesses;
}

/**
 * The full-precision reading, kept as a witness rather than the answer.
 *
 * The rule every branch reads: a repo's full-precision upload is its LARGEST
 * main GGUF. 2 bytes per parameter is the lightest full precision there is, so a
 * smaller file is a quant, a side build, or an auxiliary — and the three
 * readings that need no name at all (totals, not guesses):
 *  - a `dflash`/`dspark`/MTP side build carries a full-precision tag but is
 *    never the biggest file, which is the guard the name filters cannot be;
 *  - an untagged auxiliary (a projector named "<model>-mmproj-bf16.gguf",
 *    which the `mmproj-` prefix exclusion misses) is never read as weights —
 *    one sized a 27B repo as 0B and cut its ladder (docs/d202). The named
 *    sidecars (`imatrix`, the n-gram/Engram table) never reach this loop at
 *    all: mainGgufSizes drops them, so their size cannot even be a candidate
 *    for "largest" (docs/d238);
 *  - the negated quant vocabulary below cannot be complete (it never named
 *    Q1_0), and it does not have to be: a 1-bit build is never the biggest
 *    file in its repo.
 * @param {Map<string, number>} sizes from mainGgufSizes
 * @returns {Witness|null}
 */
function fullPrecisionWitness(sizes) {
	const largest = Math.max(0, ...sizes.values());
	for (const [key, bytes] of sizes) {
		if (bytes !== largest) {
			continue;
		}
		const tag = fullPrecisionTag(key);
		const bytesPerParam =
			tag === null ? undefined : FULL_PRECISION_BYTES_PER_PARAM[tag];
		if (bytesPerParam !== undefined) {
			return { label: key, paramsB: bytes / bytesPerParam / 1e9, weight: 1, noise: 0 };
		}
		// A bare F16 build with no quant tag in the name (Spark's root upload,
		// reported label-only by 10-fetch-hf-manifests.py): without it a repo whose
		// weights carry no tag at all could not be seen. This is a NAME-LESS reading,
		// so it votes last and its gate is the widest (Spark's 3.42 GB upload is not
		// 2-byte weights: it reads 1.71 B where the tensor table says 1.976 B).
		const name = key.split("/").pop() ?? "";
		const base = name.replace(/\.gguf$/i, "");
		if (FULL_PRECISION_NAME_RE.test(base)) { continue; }
		if (/[.-](UD-|IQ[1-4]_|Q[2-8]_|TQ[1-2]_|NVFP4|MXFP4|FP8)/i.test(base)) { continue; }
		// A name that carries a QUANT token is a quant, whatever the negated list
		// above missed (Q1_0, IQ9_XXS): only a name with no token at all is the bare
		// upload this fallback exists for.
		if ([...name.matchAll(QUANT_TOKEN_RE)].length > 0) { continue; }
		return { label: key, paramsB: bytes / 2 / 1e9, weight: 0.15, noise: 0.2 };
	}
	return null;
}

/**
 * The Hub's own tensor count — ONE witness, never the authority (docs/d276).
 *
 * It is exact when `totalFileSize` resolves to a weights group. It is the wrong
 * quantity entirely when it resolves to a sidecar: ISTA-DASLab's Coder publish
 * their Engram table as shard 6, so the Hub parsed 110.6 GB holding 196.6 B
 * parameters of lookup table, not the 551.9 B transformer. The Hub, like a repo
 * owner, can pick the wrong GGUF — hence the size match, and hence one vote.
 * @param {Manifest["gguf"]} gguf the manifest's recorded Hub block
 * @param {Map<string, number>} sizes from mainGgufSizes
 * @returns {Witness|null}
 */
function hubWitness(gguf, sizes) {
	const total = gguf?.total;
	const fileSize = gguf?.totalFileSize;
	if (typeof total !== "number" || typeof fileSize !== "number") {
		return null;
	}
	if (![...sizes.values()].some((bytes) => bytes === fileSize)) {
		return null;
	}
	return { label: "hub.gguf.total", paramsB: total / 1e9, weight: 0.6, noise: 0.05 };
}

/**
 * The plain median, not a weighted one: a UD ladder re-tunes its mix per model,
 * and weighting the centre would let one confident rate outvote the repository
 * it belongs to. The weights decide how much a survivor contributes to the
 * answer, never where the gate is drawn.
 * @param {Witness[]} witnesses
 * @returns {number}
 */
function medianOf(witnesses) {
	const sorted = witnesses.map((w) => w.paramsB).sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
		: (sorted[middle] ?? 0);
}

/**
 * @param {Witness[]} witnesses
 * @returns {number} the count the surviving votes average to, weighted
 */
function weightedMean(witnesses) {
	const weight = witnesses.reduce((sum, w) => sum + w.weight, 0);
	const total = witnesses.reduce((sum, w) => sum + w.paramsB * w.weight, 0);
	return weight === 0 ? 0 : total / weight;
}

/**
 * @param {{paramsB: number}[]} witnesses
 * @param {number} around the count to measure the spread against
 * @returns {number|null} the widest relative deviation, or null with no witness
 */
function spreadAround(witnesses, around) {	if (witnesses.length === 0) {
		return null;
	}
	return Math.max(...witnesses.map((w) => Math.abs(w.paramsB / around - 1)));
}

/**
 * A repo's parameter count, from the best evidence it leaves behind (docs/d276).
 *
 * Three sources, ranked: the count MEASURED from a provisioned GGUF header
 * (lib/gguf_header.py sums a split model's shard shapes — exact, and about the
 * bytes that serve); else the weighted pool of per-file estimates, the
 * full-precision reading and the Hub's count among them, with the outliers named
 * rather than averaged in; else nothing, and the repo stays unsized (docs/d170).
 *
 * WHY a pool and not one file: a repo's full-precision upload exists in 29 of the
 * 50 listed repos, so the old single-file rule could not size the 21 releases
 * that ship quants only — where a ladder of quants is the whole evidence there
 * is. And WHY not simply the biggest quant: a UD recipe re-tunes its mix per
 * model, so one quant's rate is a witness, not a measurement (docs/d276).
 * @param {ManifestCache} manifests the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @param {string} repo "org/repo"
 * @param {Record<string, any>} facts lib/gguf-facts.json
 * @returns {ParamsEstimate}
 */
export function repoParamsEstimate(manifests, libDir, repo, facts) {
	const manifest = repoManifest(manifests, libDir, repo);
	const sizes = mainGgufSizes(manifest.files);
	const witnesses = [
		...quantWitnesses(sizes),
		fullPrecisionWitness(sizes),
		hubWitness(manifest.gguf, sizes),
	].filter((witness) => witness !== null);
	const measured = factsParams(facts, repo);
	if (measured !== null) {
		// Exact, so it needs no pool: the witnesses only say whether the served bytes
		// still look like the model the count was read from.
		return {
			paramsB: measured,
			source: "measured",
			spread: spreadAround(witnesses, measured),
			excluded: [],
		};
	}
	if (witnesses.length === 0) {
		return { paramsB: null, source: null, spread: null, excluded: [] };
	}
	const pooled = medianOf(witnesses);
	// The gate is per-witness: its own measured noise widens it, so a UD rate that
	// moves 54% across repos is not an outlier for being 40% off, while a Q8_0 that
	// moves 2% is.
	const survivors = witnesses.filter(
		(witness) =>
			Math.abs(witness.paramsB / pooled - 1) <=
			PARAMS_OUTLIER_TOLERANCE + witness.noise,
	);
	const survivorsKeepHub = survivors.some((w) => w.label.startsWith("hub."));
	const survivorsKeepQuant = survivors.some((w) => !w.label.startsWith("hub."));
	const paramsB = weightedMean(survivors);
	return {
		paramsB,
		source: survivorsKeepHub && survivorsKeepQuant ? "mixed" : "ladder",
		spread: spreadAround(survivors, paramsB),
		excluded: witnesses
			.filter((witness) => !survivors.includes(witness))
			.map((witness) => witness.label),
	};
}

/**
 * The parameter count measured from the served files' headers, or null when the
 * facts file has none for this repo. A repo whose served files disagree drops to
 * a per-file map, and the count is the same for every quant — so the first entry
 * that carries one answers for the repo (docs/d197, d276).
 * @param {Record<string, any>} ggufFacts lib/gguf-facts.json
 * @param {string} repo "org/repo"
 * @returns {number|null}
 */
export function factsParams(ggufFacts, repo) {
	const fact = ggufFacts[repo];
	const candidates = [fact, ...Object.values(fact?.files ?? {})];
	for (const candidate of candidates) {
		if (typeof candidate?.params === "number" && candidate.params > 0) {
			return candidate.params / 1e9;
		}
	}
	return null;
}

/**
 * The two quant-display rules, both stated as a share of the fleet card rather
 * than a parameter count, so one line reads the same on any card (docs/d199):
 *  - a full-precision ROW (BF16, F16, F32) whose own file claims more than
 *    FULL_PRECISION_MAX_VRAM_SHARE is hidden — but never the last entry a repo
 *    publishes, which keeps its smallest such entry (docs/d202);
 *  - a repo whose served weights claim less than SMALL_MODEL_VRAM_SHARE drops
 *    up to CHEAP_QUANT_DROP_MAX of its cheapest quants, but always keeps
 *    CHEAP_QUANT_KEEP_MIN entries, so a short quant list can never empty out.
 *
 * The size estimate is TOTAL parameters (not active): that is how many bytes a
 * full-precision copy has to hold somewhere. For a MoE it overstates the VRAM
 * penalty — a 35B-A3B streams from RAM with a 3B active slice, so it serves
 * fine on a card the estimate calls full — which is why the second rule keeps a
 * ladder rather than demanding every entry fit (docs/d202). A repo nothing can
 * size keeps every entry it publishes: unsized keeps, never guesses (docs/d170).
 * Where the count comes from — a measured header, the weighted ladder of the
 * repo's own quants, the Hub's parse — is `repoParamsEstimate`'s business, and
 * each decision's log line carries which (docs/d276).
 * Each decision is logged at INFO, not WARN: a healthy run makes a dozen of them,
 * and a warning band that is never empty is not a signal — the operator filters
 * `severityNumber >= 13` to find the states that need them (docs/d208).
 * @param {Record<string, any>[]} entries the flat models array (its objects are
 *   the model entries; nothing in this file is a tabular structure)
 * @param {{manifests: ManifestCache, libDir: string, facts: Record<string, any>}} context
 *   the run's inputs: the manifest cache, this folder's lib/, and the measured
 *   header facts (lib/gguf-facts.json), which outrank every estimate (docs/d276)
 * @param {{quiet?: boolean}} [options] quiet silences the INFO band for
 *   simulated candidates, whose decisions are not this run's decisions
 * @returns {Record<string, any>[]} entries to generate, same order
 */
export function pruneQuantDisplay(entries, context, options = {}) {
	const { manifests, libDir, facts } = context;
	// Candidates are simulated entries, not this run's catalog: their decisions are
	// not decisions, so the caller silences the INFO band (docs/d208).
	const note = options.quiet ? () => undefined : logInfo;
	/** @type {Map<string, Record<string, any>[]>} */
	const byRepo = new Map();
	for (const e of entries) {
		const repo = e["hf-repo"].split(":")[0];
		if (!byRepo.has(repo)) { byRepo.set(repo, []); }
		byRepo.get(repo)?.push(e);
	}
	const keep = new Set(entries);
	for (const [repo, group] of byRepo) {
		const sizes = repoGgufSizes(manifests, libDir, repo);
		/** @type {(e: Record<string, any>) => number|undefined} */
		const entryBytes = (e) => sizes.get(e.model.replace(GGUF_SHARD_RE, ".gguf"));

		// Row-level, from the entry's OWN file: the tag set (f32/bf16/f16) and the
		// bytes/parameter of each live in FULL_PRECISION_BYTES_PER_PARAM, so an
		// F32 entry is judged at 4 bytes per parameter instead of passing as a
		// 2-byte copy — or surviving as an unknown tag. A entry the manifest cannot
		// size is kept: dropping it would be a guess.
		const tooBig = group.filter((e) => {
			const bytes = entryBytes(e);
			return (
				entryFullPrecisionTag(e) !== null &&
				bytes !== undefined &&
				bytesVramShare(bytes) > FULL_PRECISION_MAX_VRAM_SHARE
			);
		});
		// A repo that publishes NOTHING but full precision keeps its smallest
		// such entry: hiding all of them would delete the repo from the catalog
		// outright, and the floor is "one servable choice", the same floor
		// CHEAP_QUANT_KEEP_MIN states for the other rule.
		const hide =
			tooBig.length === group.length
				? [...tooBig]
						.sort(
							(a, b) =>
								(entryBytes(a) ?? Number.POSITIVE_INFINITY) -
								(entryBytes(b) ?? Number.POSITIVE_INFINITY),
						)
						.slice(1)
				: tooBig;
		if (hide.length !== tooBig.length) {
			note(
				"quant-display: repo publishes nothing but full precision — keeping its smallest entry",
				{ repo, kept: group.find((e) => !hide.includes(e))?.["hf-repo"] },
			);
		}
		for (const e of hide) {
			const bytes = entryBytes(e) ?? 0;
			keep.delete(e);
			note("quant-display: full-precision variant hidden (large model)", {
				repo,
				quant: e["hf-repo"].split(":")[1],
				sizeGB: Math.round(bytes / 1e8) / 10,
				cardShare: Math.round(bytesVramShare(bytes) * 100) / 100,
			});
		}

		const estimate = repoParamsEstimate(manifests, libDir, repo, facts);
		if (estimate.paramsB === null) {
			note("cheap-quant pruning skipped — no measurement and no quant rate for this repo", {
				repo,
			});
			continue;
		}
		const paramsB = estimate.paramsB;
		const roundB = Math.round(paramsB * 10) / 10;
		if (weightsVramShare(paramsB) < SMALL_MODEL_VRAM_SHARE) {
			const bySize = group
				.map((e) => ({ e, size: entryBytes(e) }))
				.sort((a, b) => (a.size ?? Number.POSITIVE_INFINITY) - (b.size ?? Number.POSITIVE_INFINITY));
			const dropCount = Math.min(
				CHEAP_QUANT_DROP_MAX,
				Math.max(0, bySize.length - CHEAP_QUANT_KEEP_MIN),
			);
			for (const { e } of bySize.slice(0, dropCount)) {
				keep.delete(e);
				note("quant-display: cheap quant dropped (small model)", {
					repo,
					quant: e["hf-repo"].split(":")[1],
					paramsB: roundB,
					paramsSource: estimate.source,
					paramsSpread: estimate.spread === null ? null : Math.round(estimate.spread * 100) / 100,
				});
			}
		}
	}
	return entries.filter((e) => keep.has(e));
}


// --- curation: the listing + repo manifests -> curated manifests (docs/d212) --
//
// The chain: 05-repos.json (which repos this unit keeps) -> the repo
// manifests it names -> the model manifest's entries -> these curated files.
// A curated file is ONE repo's provisioning input: the entry labels it serves
// and every file they need, resolved from the committed repo manifest.
// 40-provision-models.py reads these and nothing else, and config.d is rendered
// from the same in-memory set in the same run, so the two cannot disagree.
//
// WHY files and not a shared library: the provisioner is Python
// (huggingface_hub is the vetted client) and this generator is JS, so the
// interface is committed data — never a mode flag on either tool, and never a
// shared schema: both sides read the same committed files.
