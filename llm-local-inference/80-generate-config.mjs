/**
 * @fileoverview 80-generate-config.mjs — the renderer: the llama-swap config in
 * config.d/ for LOCAL GGUF inference on THIS host. It bakes each model's
 * container-side paths and reads what 30-curate.mjs decided to serve, so a row
 * the display rules hid cannot reappear and a row provisioning never fetched
 * cannot be served (docs/d212, d254).
 *
 * WHY it is last in the chain: rendering is the only step that emits
 * host-specific paths, so it is the one that needs the endpoint (docs/d087), the
 * hub cache (docs/d207) and the GGUF facts 45-record-gguf-facts.py writes. A
 * prep box runs 10 through 50 and commits the artifacts; the serving host runs
 * this and run.py.
 *
 * Layers emitted (docs/d232's merge rules):
 *   00-general.yaml              always, from 03-llama-swap-core.json
 *   10-local-llm-inference.yaml  only when this host is an inference endpoint
 *                                (container backend AND inference devices AND
 *                                the RAM floor, docs/d087). The probe is a PORT:
 *                                main(deps) takes it, so a caller supplies an
 *                                endpoint instead of an ambient variable that
 *                                re-gates a production run (docs/d060).
 * There is no in-container resolver: paths are baked HERE (docs/d029 option B)
 * and emitted as plain args. A cache miss warns and still bakes against the
 * curated manifest's commit, surfacing as llama-server's 127 at swap time
 * (docs/d197); provisioning owns the download, never the launch.
 *
 * The layer's gate is not overridable: a host that cannot serve has no use for
 * a layer it cannot run, and an override would make the generator and build.mjs
 * disagree about the same host (docs/d087).
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { writeArtifact } from "./lib/artifact.mjs";
import {
	CTX_CAP,
	CTX_FALLBACK,
	DEFAULTS,
	DEFAULT_SPEC_TYPE,
	IMAGE_TOKENS_DEFAULT,
	KV_BOUND_CTX,
	KV_BOUND_WEIGHT_SHARE,
	bytesVramShare,
	entryShards,
	factsCtxNative,
	indexImageTokens,
	repoManifest,
	resolveEntryFiles,
	servedWeightBytes,
} from "./lib/curation.mjs";
import { exitCodeOf, failure } from "./lib/failure.mjs";
import {
	INFERENCE_MIN_RAM_GIB,
	detectGpuDevices,
	hasPodman,
	totalMemGiB,
} from "./lib/host-capabilities.mjs";
/** @typedef {import("./lib/curation.mjs").ManifestCache} ManifestCache */

import { logError, logInfo, logWarn, setLogTool } from "./lib/log.mjs";
import { shardOne } from "./lib/model-entries.mjs";
import { reasoningFacts } from "./lib/reasoning.mjs";

/**
 * The inference-endpoint probes the local layer is gated on (docs/d087), as a
 * PORT: the host answers them here, and a caller that is not the host — a test,
 * a prep box pre-rendering for another machine — supplies its own answers. That
 * is why this is a parameter and not an environment variable: a variable
 * re-gates a production run from outside, a parameter cannot (docs/d060).
 * @typedef {object} EndpointProbe
 * @property {() => boolean} hasPodman the container backend the image needs
 * @property {() => string[]} gpuDevices the dedicated inference devices
 * @property {() => number} totalMemGiB host RAM, the weights-plus-KV floor
 */

/**
 * @typedef {object} Deps
 * @property {EndpointProbe} endpoint what this run asks about its host
 * @property {string} hubCacheDir the host's HF hub cache, where the curated
 *   manifests' paths are resolved
 */

/** The port's production side: THIS host, through lib/host-capabilities.mjs. */
const THIS_HOST = {
	hasPodman,
	gpuDevices: detectGpuDevices,
	totalMemGiB,
};

/**
 * What a bare run reads for itself. The hub cache is HOST STATE, not a run
 * input (docs/d060): HF_HUB_CACHE, else XDG's cache dir — the same resolution
 * the download steps use.
 * @returns {Deps}
 */
function hostDeps() {
	return {
		endpoint: THIS_HOST,
		hubCacheDir:
			process.env.HF_HUB_CACHE ??
			join(
				process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
				"huggingface",
				"hub",
			),
	};
}
/**
 * Read the hand-maintained llama-swap core config (scalars, macros,
 * ctxWindows, apiKeys) that 00-general.yaml is built from.
 * @param {string} scriptDir this generator's own folder
 * @returns {Record<string, unknown>}
 */
function loadCore(scriptDir) {
	return JSON.parse(
		readFileSync(join(scriptDir, "03-llama-swap-core.json"), "utf-8"),
	);
}

/**
 * Write an object as pretty JSON into config.d/ (the YAML loader accepts JSON
 * content, and JSON-in-.yaml matches the repo's existing config style). Write
 * contract: lib/artifact.mjs (atomic tmp+rename, replace by default).
 * @param {string} configDir the config.d directory to write into
 * @param {string} name layer filename (e.g. "10-local-llm-inference.yaml")
 * @param {unknown} obj config object to serialize
 * @returns {void}
 */
function writeConfigD(configDir, name, obj) {
	mkdirSync(configDir, { recursive: true });
	const path = writeArtifact(
		join(configDir, name),
		`${JSON.stringify(obj, null, 2)}\n`,
	);
	logInfo("wrote config.d layer", { path });
}

// --- 00-general.yaml (folded generate-general.yaml.mjs) --------------------
/**
 * Per d018's layer-merge rules this layer is the ONLY home of scalars /
 * macros / ctxWindows / apiKeys; the model layer must not redefine any.
 * @returns {void}
 */
/**
 * @param {string} scriptDir
 * @param {string} configDir
 */
function generateGeneral(scriptDir, configDir) {
	const core = loadCore(scriptDir);
	// The models map belongs to the local-inference layer below.
	delete core.models;
	writeConfigD(configDir, "00-general.yaml", core);
}

// --- 10-local-llm-inference.yaml (folded generate-local-llm-models.yaml.mjs)
// The local llama.cpp GGUF `models` map. Built from
// 07-model-entries.json (the model manifest, d025/d113/d254);
// no network access. The `cmd` strings reference macros defined in
// 00-general.yaml (${LLAMA_SERVER}, ${qwen36}, …) which llama-swap resolves
// after merging config.d/.

// llama-swap macro text, kept verbatim so the JS generator never tries to
// interpolate it as a JS variable.  llama-swap expands ${LLAMA_SERVER} (and the
// ${qwen36} family) itself before launching the model.
// biome-ignore lint/suspicious/noTemplateCurlyInString: llama-swap expands ${LLAMA_SERVER} (and the ${qwen36} family) itself before launching; must stay verbatim text.
const LLAMA_SERVER_MACRO = "${LLAMA_SERVER}";

/**
 * The ONE home of the container-side hub path (docs/d029 F4): run.sh binds the
 * host HF cache here, and the baked cmd paths are written against it. Changing
 * this constant means changing run.sh's bind in the same edit.
 * @type {string}
 */
const HUB_GUEST = "/home/ubuntu/.cache/huggingface/hub";

/**
 * The hub root must be VISIBLE. Generation verifies every baked path against
 * this directory, so an invisible root disables that verification for the whole
 * catalog at once — indistinguishable from a host that has pulled nothing, which
 * is why it would bake every path unverified and exit 0. A root that EXISTS but
 * lacks one repo stays the warn-and-bake rule (docs/d197); a root that is
 * absent, not a directory, or unreadable is a host/configuration failure and
 * generation stops with exit 95 (docs/d207).
 * @param {string} hubHost the host HF hub cache root
 * @returns {void}
 */
function requireVisibleHub(hubHost) {
	let reason = null;
	try {
		if (statSync(hubHost).isDirectory()) {
			// proves the mount is readable, not merely present
			readdirSync(hubHost);
		} else {
			reason = "not a directory";
		}
	} catch (err) {
		reason = /** @type {NodeJS.ErrnoException} */ (err).code ?? String(err);
	}
	if (reason === null) {
		return;
	}
	throw failure(
		"the HF hub cache is not visible — every baked path would be unverified (point HF_HUB_CACHE at the mount, or provision it with ./40-provision-models.py)",
		95,
		{ hub: hubHost, reason },
	);
}

/**
 * Resolve one manifest entry to ONE HF snapshot dir and bake the final
 * container-side paths. Candidate snapshots: the refs/main revision first —
 * the revision 40-provision-models.py pins, so a healthy cache always resolves
 * there — then every snapshot dir (sorted), mirroring the glob order the
 * retired launch-gguf.sh used. The chosen snapshot must carry ALL required
 * files (every model shard, plus the projector/drafter when declared) so
 * --model/--mmproj/--model-draft stay backed by the exact same commit.
 *
 * No candidate qualifies ⇒ WARN and bake against the best revision a committed
 * source names (refs/main, else the manifest's resolved commit): a host that
 * has not pulled yet must still generate a complete config, and a wrong path
 * is llama-server's documented 127 at swap time, not a generation failure
 * (docs/d197 — the hard-fail blocked first-run and cache-less hosts for a
 * condition 40-provision-models.py owns).
 * @param {string} hubHost the host HF hub cache root
 * @param {Record<string, any>} m one manifest entry (with DEFAULTS applied)
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @returns {{ modelPath: string, shardPaths: string[], mmprojPath: string|null, draftPath: string|null }}
 *   container-side paths for the emitted cmd (mmproj/draft null when the entry
 *   omits them, shardPaths empty for a single-file model)
 */
function bakeSnapshotPaths(hubHost, m, manifests, libDir) {
	const repo = m["hf-repo"].split(":")[0]; // drop :revision; the GGUF filename already pins the quant
	const repoDir = `models--${repo.split("/").join("--")}`;
	const snapshotsDir = join(hubHost, repoDir, "snapshots");

	const candidates = [];
	// Both candidates lists come from a scan of the cache, and their absence is
	// an ordinary answer (the fallback below bakes the manifest commit): the
	// scan's own ENOENT says so, one syscall later than a probe would and
	// without a window in between (docs/d228).
	try {
		const sha = readFileSync(join(hubHost, repoDir, "refs", "main"), "utf-8").trim();
		if (sha) {
			candidates.push(sha);
		}
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
			throw error;
		}
	}
	try {
		candidates.push(...readdirSync(snapshotsDir).sort());
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
			throw error;
		}
	}

	const required = entryShards(m, manifests, libDir);
	if (m.mmproj) {
		required.push(m.mmproj);
	}
	if (m["model-draft"]) {
		required.push(m["model-draft"]);
	}

	for (const sha of candidates) {
		const snapshot = join(snapshotsDir, sha);
		const missing = required.filter(
			(f) => !existsSync(join(snapshot, f)), // follows the blob symlinks
		);
		if (missing.length > 0) {
			continue;
		}

		return guestPaths(sha);
	}

	const sha = candidates[0] ?? repoManifest(manifests, libDir, repo).commit;
	if (sha === null) {
		throw new Error(
			`no cached snapshot and no committed manifest commit to bake ${m["hf-repo"]} against`,
		);
	}
	logWarn(
		"no cached HF snapshot carries this entry — run ./40-provision-models.py; baking unverified paths",
		{ repo, sha, snapshotsChecked: candidates.length, required },
	);
	return guestPaths(sha);

	/**
   * The guest-side paths of ONE snapshot — the shape both the resolved and the
   * unverified branch emit, so a fix to one cannot miss the other.
   * @param {string} sha
   * @returns {{ modelPath: string, shardPaths: string[], mmprojPath: string|null, draftPath: string|null }}
   */
	function guestPaths(sha) {
		const snapGuest = `${HUB_GUEST}/${repoDir}/snapshots/${sha}`;
		return {
			modelPath: `${snapGuest}/${shardOne(m.model)}`,
			// Every extra shard is named explicitly (docs/d210): the server can
			// stitch shards that live anywhere, and relying on the sibling-name
			// convention turns a mis-named upload into a load failure instead of
			// a generation check.
			shardPaths: entryShards(m, manifests, libDir)
				.slice(1)
				.map((shard) => `${snapGuest}/${shard}`),
			mmprojPath: m.mmproj ? `${snapGuest}/${m.mmproj}` : null,
			draftPath: m["model-draft"] ? `${snapGuest}/${m["model-draft"]}` : null,
		};
	}
}

/**
 * repo -> curated record: the provisioning plan 30-curate.mjs wrote. Its `files`
 * are the pivot — a rendered path must be one of them, so the layer can never
 * point at a file no download fetched (docs/d212).
 * @param {string} curatedDir lib/curated/
 * @returns {Map<string, {repo: string, entries: string[], files: string[]}>}
 */
function readCurated(curatedDir) {
	const out = new Map();
	for (const name of readdirSync(curatedDir)) {
		if (!name.endsWith(".json")) {
			continue;
		}
		const rec = JSON.parse(readFileSync(join(curatedDir, name), "utf-8"));
		out.set(rec.repo, rec);
	}
	return out;
}

/**
 * The repo-relative files one entry needs PROVISIONED — the same derivation
 * 30-curate.mjs writes into the curated record, read here for the
 * served-versus-provisioned equality check. A drafter the row declares but does
 * not launch (`speculation: false`, docs/d206) belongs to the set: it stays a
 * declared artifact of the model, so a retry needs no download.
 * @param {Record<string, any>} m one entry (with DEFAULTS applied and its
 *   projector resolved by resolveEntryFiles)
 * @param {ManifestCache} manifests
 *   the run's manifest cache
 * @param {string} libDir this folder's own lib/
 * @returns {string[]}
 */
function resolvedFiles(m, manifests, libDir) {
	const files = entryShards(m, manifests, libDir);
	if (m.mmproj) {
		files.push(m.mmproj);
	}
	if (m["model-draft"]) {
		files.push(m["model-draft"]);
	}
	return files;
}

/**
 * Generate the 10-local-llm-inference layer over what curation kept.
 *
 * The row set comes from lib/curated/, never from 07-model-entries.json directly:
 * a row the display rules hid must not reappear here, and a row whose files
 * provisioning never fetched must not be served (docs/d212, d254). Capability-
 * gated by main; this function never re-checks viability.
 * @param {string} scriptDir this renderer's own folder
 * @param {string} hubHost the host HF hub cache root
 * @param {Parameters<typeof factsCtxNative>[0]} ggufFacts the committed GGUF header facts
 * @param {ManifestCache} manifests
 *   the run's manifest cache (created by main, shared across this run)
 * @returns {void}
 */
function generateLocalInference(scriptDir, hubHost, ggufFacts, manifests) {
	const libDir = join(scriptDir, "lib");
	const configDir = join(scriptDir, "config.d");
	const curatedDir = join(libDir, "curated");
	// The model manifest is the numbered surface 07 (docs/d254); lib/curated/ is
	// what curation decided to serve, so the two are read together: the curated
	// records are the row set (docs/d212). Before anything is baked, the hub must
	// be visible — an invisible root would turn every path check off at once
	// (docs/d207).
	requireVisibleHub(hubHost);
	const modelData = /** @type {{models: any[]}} */ (
		JSON.parse(readFileSync(join(scriptDir, "07-model-entries.json"), "utf-8"))
	);
	const imageTokens = indexImageTokens(modelData.models);
	const curated = readCurated(curatedDir);
	const rowsByLabel = new Map(modelData.models.map((row) => [row["hf-repo"], row]));
	const servedLabels = new Set();
	for (const rec of curated.values()) {
		for (const label of rec.entries) {
			servedLabels.add(label);
		}
	}
	for (const label of servedLabels) {
		if (!rowsByLabel.has(label)) {
			throw new Error(
				`lib/curated/ names ${label}, which 07-model-entries.json does not carry — re-run 30-curate.mjs`,
			);
		}
	}
	const entries = modelData.models.filter((row) => servedLabels.has(row["hf-repo"]));

	/** @type {Record<string, unknown>} */
	const models = {};
	for (const raw of entries) {
		const m = { ...DEFAULTS, ...raw };
		resolveEntryFiles(m, manifests, libDir, imageTokens);
		// The window is the GGUF header's `context_length`, capped by the fleet
		// ceiling; an entry may pin a LOWER value but never a higher one, because
		// the header is hardware truth and a pinned value above it is a claim the
		// model cannot serve (docs/d197). Absent facts means the model is newer
		// than the artifact: serve the conservative default and say so.
		//
		// The ceiling is decided HERE because the launch cannot decide it: `--fit`
		// only adjusts `n_ctx` when `--ctx-size` is 0, which this layer never emits,
		// so a window the card cannot hold is paid for in CPU-spilled layers (d285).
		// A row whose weights already claim half the card is the case that matters —
		// its KV cache, not its header, names the window.
		const native = factsCtxNative(ggufFacts, m);
		let ctxSize = m["ctx-size"] ?? native ?? CTX_FALLBACK;
		if (
			bytesVramShare(servedWeightBytes(m, manifests, libDir)) >
			KV_BOUND_WEIGHT_SHARE
		) {
			ctxSize = Math.min(ctxSize, KV_BOUND_CTX);
		}
		if (native === null) {
			logWarn("no GGUF facts for this entry — serving the fallback context (run ./40-provision-models.py)", {
				repo: m["hf-repo"],
				model: m.model,
				ctxSize,
			});
		} else if (ctxSize > native) {
			logWarn("pinned ctx-size exceeds the header's context_length — clamping to the header", {
				repo: m["hf-repo"],
				pinned: m["ctx-size"],
				native,
			});
			ctxSize = native;
		}
		ctxSize = Math.min(ctxSize, CTX_CAP);
		/**
		 * One snapshot resolution per ENTRY:
		 * refs/main carries the model, its every shard, and the mmproj/drafter
		 * at the same commit, else the bake warns and names what provisioning owes.
		 */
		const baked = bakeSnapshotPaths(hubHost, m, manifests, libDir);
		const repo = m["hf-repo"].split(":")[0];
		const shipped = new Set(curated.get(repo)?.files ?? []);
		for (const file of resolvedFiles(m, manifests, libDir)) {
			if (!shipped.has(file)) {
				throw new Error(
					`the row ${m["hf-repo"]} resolves ${file}, which its curated manifest does not carry — re-run 30-curate.mjs`,
				);
			}
		}
		// ONE mode per entry (docs/d220): a repo either ships a projector or it does
		// not, so vision is a fact of the manifest rather than a size-gated choice,
		// and the id carries no mode segment for a caller to pick between.
		const vision = baked.mmprojPath !== null;
		const modalities = vision ? ["text", "image"] : ["text"];
		/**
		 * The family macro reference (${qwen38} etc.) and any literal extra flags
		 * live in __argv verbatim; llama-swap expands ${...} at load. Empty __argv
		 * expands to nothing; shlex collapses the gap. The expanded
		 * ${LLAMA_SERVER} must be the FIRST cmd token: shlex argv[0] is the
		 * server binary llama-swap resolves on PATH and execs directly.
		 * @type {string}
		 */
		let cmd = LLAMA_SERVER_MACRO;
		// A text-only row names the one per-mode macro left (--no-mmproj): the
		// projector must not be required, and --no-mmproj-offload is LLAMA_SERVER's
		// now, so a vision row adds no macro at all.
		if (!vision) {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: llama-swap expands ${0text}, not JS.
			cmd += " ${0text}";
		}
		if (vision) {
			cmd += ` --image-min-tokens ${m["image-min-tokens"] ?? IMAGE_TOKENS_DEFAULT} --image-max-tokens ${m["image-max-tokens"] ?? IMAGE_TOKENS_DEFAULT}`;
		}
		if (m.__argv) {
			cmd += ` ${m.__argv}`;
		}
		// A tensor the repo publishes in its own shard and that must not land on the
		// card (Qwen4's per-layer token table is a fifth of the download) names its
		// buffer here. The value is llama.cpp's own pattern=buffer spelling, so the
		// entry stays the only place the placement is decided and a row without the
		// key keeps the server's default.
		if (m["override-tensor"]) {
			if (!String(m["override-tensor"]).includes("=")) {
				throw new Error(
					`model ${m["hf-repo"]} needs override-tensor as <pattern>=<buffer>, got ${JSON.stringify(m["override-tensor"])}`,
				);
			}
			cmd += ` -ot ${m["override-tensor"]}`;
		}
		// Both cache types are stated on every row, in llama.cpp's own K-then-V order,
		// so the served layer says what it allocates instead of inheriting a default.
		// Keys stay f16 unless a record measured the row (docs/d292): the key cache is
		// the KLD-bearing half of the trade (docs/d206).
		cmd += ` --cache-type-k ${m["cache-type-k"]}`;
		cmd += ` --cache-type-v ${m["cache-type-v"]}`;
		cmd += ` --ctx-size ${ctxSize}`;
		// The spec type is a per-ENTRY fact (docs/d206): a sidecar names its own
		// kind (`draft-mtp` for the MTP sidecars, `draft-dflash` for a dflash
		// one), and a model whose speculator is built into the weights carries
		// the type with no sidecar at all — llama.cpp then drafts against a
		// second context of the TARGET model. Emitted explicitly either way:
		// auto-inference only happened on the retired --hf-repo path.
		// Speculation can be switched OFF per row while its drafter stays a declared
		// artifact of the model (docs/d206's Inkling amendment). The key is the off
		// switch only: a truthy value restates the default, and a typo ("false") must
		// not be the reason a row nobody expected to draft keeps drafting.
		if (m.speculation !== undefined && m.speculation !== false) {
			throw new Error(
				`model ${m["hf-repo"]} carries speculation: ${JSON.stringify(m.speculation)} — the key switches speculation OFF and takes only false`,
			);
		}
		// A row with `speculation: false` keeps `model-draft`/`spec-type` as the
		// artifact declaration, so the drafter is still provisioned, cached and
		// unprunable, and a launch naming it would spend its pass, its VRAM and its
		// draft KV on a block the target rejects most of.
		const launchesSpeculation = m.speculation !== false;
		const speculates = launchesSpeculation && (baked.draftPath !== null || m["spec-type"]);
		if (speculates) {
			cmd += ` --spec-type ${m["spec-type"] || DEFAULT_SPEC_TYPE}`;
			// The drafter's caches follow the entry's types (docs/d206): one entry
			// decides both contexts, and a type left at f16 needs no flag because
			// llama.cpp's draft default is f16 too. Self-speculation gets this as
			// well — the draft context exists either way.
			if (m["cache-type-k"] !== "f16") {
				cmd += ` --spec-draft-type-k ${m["cache-type-k"]}`;
			}
			if (m["cache-type-v"] !== "f16") {
				cmd += ` --spec-draft-type-v ${m["cache-type-v"]}`;
			}
		}
		if (![1, 2].includes(m.parallel)) {
			throw new Error(
				`model ${m["hf-repo"]} needs --parallel 1 or --parallel 2, got ${JSON.stringify(m.parallel)}`,
			);
		}
		cmd += ` --parallel ${m.parallel}`;
		// Baked snapshot paths last (the order the retired launch-gguf.sh
		// appended them in). A text-only row never passes --mmproj: the projector
		// must not be required for a mode that has none.
		cmd += ` --model ${baked.modelPath}`;
		if (baked.shardPaths.length > 0) {
			cmd += ` --shard ${baked.shardPaths.join(",")}`;
		}
		if (vision) {
			cmd += ` --mmproj ${baked.mmprojPath}`;
		}
		if (baked.draftPath && launchesSpeculation) {
			cmd += ` --model-draft ${baked.draftPath}`;
		}

		// The id IS the manifest key (docs/d220): the mode segment left with the fan,
		// and d210 drops the quant label where a repo serves one row, so a caller's
		// id names the repo:quant its cache directory does.
		const id = m["hf-repo"];
		if (models[id]) {
			// A duplicate id is two entries claiming one serving slot: emitting
			// one and dropping the other silently removes a model from the
			// catalog, and the generated layer would no longer be a function of
			// the model manifest (d050). Stop and make the operator choose.
			throw new Error(
				`duplicate derived model id "${id}" — two entries serve the same repo:quant; fix 07-model-entries.json`,
			);
		}
		// capabilities.context enriches llama-swap's served metadata with the
		// context window; the "metadata" key (exact name required by llama-swap)
		// mirrors a pi-coding-agent models.json provider.models[] entry
		// (reasoning / input / contextWindow / maxTokens, plus the reasoning
		// control's wire shape where a family template reads one).
		//
		// NO cost key, and that absence is deliberate: this farm bills nothing
		// per token, and a placeholder block is what once invalidated the whole
		// installed models.json (pi's schema requires all four price fields the
		// moment the key appears — docs/d057, coding-agent/tests/pi-cost.test.mjs).
		// A consumer therefore fills zeros on its side; do not reintroduce one
		// here to "complete" the metadata mirror.
		// The reasoning control is the family template's, so it is stated here
		// once and travels with the model: llama-swap republishes this block
		// verbatim, and both consumers (coding-agent's piModel, the tlalocayotl
		// extension) copy it rather than re-deriving a ladder from the model id
		// (lib/reasoning.mjs).
		const reasoning = reasoningFacts(id);
		models[id] = {
			cmd,
			capabilities: { in: modalities, out: ["text"], context: ctxSize },
			metadata: {
				id,
				reasoning: reasoning.reasoning,
				input: modalities,
				contextWindow: ctxSize,
				maxTokens: ctxSize,
				// Presence, not truthiness: an empty block says "published, no
				// format", which is how a consumer knows not to add one.
				...(reasoning.compat === undefined
					? {}
					: { compat: reasoning.compat }),
				...(reasoning.thinkingLevelMap
					? { thinkingLevelMap: reasoning.thinkingLevelMap }
					: {}),
			},
		};
	}

	writeConfigD(configDir, "10-local-llm-inference.yaml", { models });
	logInfo("local-inference layer written", {
		dir: configDir,
		models: Object.keys(models).length,
	});
}

/**
 * THE entry point: takes this host's answers, resolves every path and fact
 * source ONCE, and hands them to the layer generators. Nothing above this
 * function runs at import, so a caller can drive it with an injected endpoint
 * (see Deps) instead of this process's own.
 * @param {Deps} [deps] the host answers; the hostDeps() default when nobody
 *   supplies them
 * @returns {void}
 */
export function main(deps = hostDeps()) {
	setLogTool("llm-local-inference/generate-config");

	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const libDir = join(scriptDir, "lib");
	const configDir = join(scriptDir, "config.d");
	const hubHost = deps.hubCacheDir;
	const ggufFacts = JSON.parse(
		readFileSync(join(libDir, "gguf-facts.json"), "utf-8"),
	);
	/** @type {ManifestCache} */
	const manifests = new Map();

	// 1. general layer: always.
	generateGeneral(scriptDir, configDir);

	// 2. local-inference layer: capability-gated on being an INFERENCE ENDPOINT
	// (docs/d087): the container backend (the unified-vulkan image runs llama.cpp
	// against the GPU), at least one dedicated inference device, AND the RAM
	// floor — weights plus KV cache do not fit on a low-RAM host no matter what
	// accelerators it has. There is no override: the gate IS the endpoint
	// definition, and a generator that rendered anyway would provision GGUFs
	// this host cannot run (the reason build.mjs refuses the pull too).
	// The probes arrive through deps.endpoint, whose production side is
	// lib/host-capabilities.mjs — the SAME definitions build.mjs gates its
	// llama-swap pull on (the device probes port workload-runtime.sh's
	// detect_workload_tool/detect_gpu_devs), so this layer's viability and the
	// builder's target set cannot drift apart.
	const { endpoint } = deps;
	const podman = endpoint.hasPodman();
	const gpuDevices = endpoint.gpuDevices();
	const hostRamGiB = endpoint.totalMemGiB();
	const inferenceViable =
		podman &&
		gpuDevices.length > 0 &&
		hostRamGiB >= INFERENCE_MIN_RAM_GIB;

	if (inferenceViable) {
		generateLocalInference(scriptDir, hubHost, ggufFacts, manifests);
		// Stale resolver copies from pre-d029 generate.sh versions.
		rmSync(join(configDir, "launch-gguf.sh"), { force: true });
		logInfo("local-inference layer generated", {
			podman,
			gpuDevices: gpuDevices.length,
			ramGiB: hostRamGiB,
		});
	} else {
		rmSync(join(configDir, "10-local-llm-inference.yaml"), { force: true });
		rmSync(join(configDir, "10-local-llm-inference.paths"), { force: true });
		rmSync(join(configDir, "launch-gguf.sh"), { force: true });
		throw failure(
			"host is not an inference endpoint (no podman, no inference devices, or RAM below the floor) — the layer is host-gated (docs/d087)",
			94,
			{
				podman,
				gpuDevices: gpuDevices.length,
				ramGiB: hostRamGiB,
				minRamGiB: INFERENCE_MIN_RAM_GIB,
			},
		);
	}

	// --- verify + report -------------------------------------------------------
	logInfo("config.d ready", {
		dir: configDir,
		layers: readdirSync(configDir).filter((f) => {
			const st = statSync(join(configDir, f));
			return st.isFile();
		}),
	});
}

if (import.meta.main) {
	try {
		// d215: no accepted arguments. Ignoring argv would run the full effect
		// anyway: a stray --help once provisioned the whole catalog. The check
		// lives HERE, not in main(): an importer that drives an injected endpoint
		// has an argv of its own and takes no arguments from it.
		if (process.argv.length > 2) {
			throw failure("usage: 80-generate-config.mjs   # takes no arguments", 64);
		}
		main();
	} catch (error) {
		// One handler (docs/d225 R3): log once, set the status, return.
		const exitCode = exitCodeOf(error);
		if (exitCode === undefined) {
			logError("local-inference generation failed", {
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
