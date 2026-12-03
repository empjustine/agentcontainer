/**
 * @fileoverview generate-pi-coding-agent.mjs — THE unified pi coding-agent
 * generator: the single entry point that produces every pi artifact — the
 * layered `model-*.json` overlays, the merged `models.json`, and the
 * operator's default-model overlay.
 *
 * Merged by target harness (docs/d037 chose a narrow merge; this is the broad
 * merge by coding agent that supersedes it). The four former stage generators
 * are no longer separate processes; their bodies live here in order:
 *
 *   1. `generateLocalLlamaSwap`  → `model-010-local-default.json`
 *      (ADDS the `llama-swap` provider for local GGUF; pi has no built-in one)
 *   2. `generateOverrideLayers`  → `model-012-cloud-pi-native.json`
 *      (override-only: EVERY pi-native provider emitted at its canonical
 *      fact-table upstream URL (docs/d070) — the probe only picks the
 *      lineup source, live listing vs models.dev ∪ catwalk ids, docs/d063 —
 *      with docs/d064's tiering deciding whether a row is probed at all)
 *   3. `mergeModels`             → `models.json` (lexical layer order, deep
 *      merge)
 *   4. `generateDefaultModel`    → `default-model.json` (the operator's
 *      hardcoded pair — an OPERATOR DECISION, not a probed fact; docs/d036)
 *
 * THE LAYERED CAKE (the merge contract — this header is its single home; the
 * former merge-models-json.mjs header moved here): every `model-*.json` is a
 * `models.json`-shaped layer (`{ "providers": { "<id>": {...} } }`, or `{}`
 * for a no-op), and `mergeModels` reads every `model-*.json` in the run's
 * layer dir in **lexical filename order** — the zero-padded lexorank (`010`,
 * `012`) makes filename sort equal merge order. The files
 * below are this run's intermediate, not the unit's committed content
 * (docs/d282) — the names stay because they are the merge order:
 *
 * ```text
 * model-010-local-default.json
 *   + model-012-cloud-pi-native.json
 *   + model-020-reverse-proxy-default.json   (future / drop-in)
 *   → models.json
 * ```
 *
 * Merge semantics: `providers` merge per provider id; within a provider,
 * objects (e.g. `compat`) recursively merge while scalars and arrays (e.g.
 * `baseUrl`, `models`) are REPLACED by the later layer. So a later layer
 * overrides a scalar and adds/replaces models without the earlier layer
 * knowing about it. A deployment picks its layers simply by placing the files
 * it wants next to this script — the collector reads whatever is present at
 * runtime.
 *
 * Failure domains (docs/d063): `runStage` still catches a thrown LOCAL or
 * default-model stage and the remaining stages run — but the CLOUD stage is
 * fatal by design: an omitted cloud provider would fall back to pi's
 * built-in DIRECT routing, so a failed cloud stage fails the generator and
 * `generate.mjs` treats a non-zero exit as fatal. Generation needs no
 * reverse-proxy base (docs/d108): probes address canonical upstreams, and a
 * probe that cannot answer only degrades that row's lineup to the
 * catalog/facts cache.
 *
 * `generate.mjs` (the folder driver) refreshes the models.dev catalog, then
 * runs this generator once — followed by the separate opencode generator —
 * in place, from this directory (docs/d072 retired the d023 scratch staging
 * that used to copy these sources elsewhere). The per-stage docs these
 * bodies were folded from are `docs/d024`, `docs/d033`, `docs/d037`,
 * `docs/d057`.
 *
 * Usage: node generate-pi-coding-agent.mjs [models.json] [default-model.json]
 *   models.json defaults to $PI_MODELS_JSON else ./models.json.
 *   default-model.json defaults to $PI_DEFAULT_MODEL_JSON else
 *   ./default-model.json.
 *   Settings source for the default pair: $PI_SETTINGS else ./settings.json.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	fetchCatwalkFacts,
	getCatwalkModels,
} from "./catalog-facts.mjs";
import {
	catalogModelLive,
	cloudProvidersPath,
	modalitiesEligible,
	piModel,
	providerEntry,
	providerReroute,
	scriptDir,
} from "./gen-lib.mjs";
import { writeArtifact, writeJsonArtifact } from "./lib/artifact.mjs";
import {
	PI_NATIVE_CLOUD_IDS,
	providerBaseUrl,
	providerFacts,
	readCloudProviders,
} from "./lib/cloud-providers.mjs";
import { exitCodeOf, failure } from "./lib/failure.mjs";
import { logError, logInfo, logWarn, setLogTool } from "./lib/log.mjs";
import {
	bearerHeaders,
	probeCandidates,
	probeEndpoint,
} from "./route-probe.mjs";

/**
 * The models.dev catalog this run fetched, or null when it is absent (the
 * manual-run case). Parsed once by main and passed to the stages that read it.
 * @typedef {Record<string, { models?: Record<string, ModelsDevModel> }>|null} CatalogDoc
 */

/**
 * One provider row as this run sees it: the three facts every emission stage
 * needs about ONE provider — its spec (what to emit), its fact-table row (the
 * canonical upstream and key env) and the key resolved from the environment.
 * They travel together because each stage emits one provider, and three
 * parallel arguments would let a call site drift onto another row.
 * @typedef {object} ProviderRow
 * @property {CloudProviderSpec} [spec] the emission spec; absent for the local
 *   farm row, which has one shape
 * @property {import("./lib/cloud-providers.mjs").CloudProviderFacts} facts
 * @property {string|undefined} apiKey the key resolved from facts.apiKeyEnv
 * @property {string} baseUrl the upstream this run uses: the fact-table
 *   canonical URL, or the `<KEY>_BASE_URL` override when the environment names
 *   one. The derivation is lib/cloud-providers.mjs's providerBaseUrl
 */
/**
 * Per-provider scoping of the override's model list, applied to BOTH sources
 * (the live listing and catalog fallback). These are the slices this fleet
 * can actually use — the llama-swap era encoded them on the SERVING side
 * (gen-lib's `filter`); with routing per provider the client scopes its own
 * override (docs/d033).
 *
 *   - openrouter: the ":free" slice (the scope the local gateway always served).
 *   - mistral: chat-capable only — the catalog/listing also carries
 *     mistral-embed (embeddings) and voxtral-*-tts (speech).
 *   - google: a MODALITY allowlist, not a name denylist — pi drives text
 *     chat (its own input schema is text+image, docs/d115), so a model
 *     stays iff it takes text in and produces text out. That one rule drops
 *     the image-output generators (out [text,image]), tts/live/lyria
 *     (out [text,audio]), veo/omni (out [video]) and the live-translate
 *     (in [audio]) — categories a name regex could only approximate, which
 *     is why the pre-catalogOnly filter leaked ids d033 claimed to drop.
 *     Two records still need a name check: models.dev labels the embedding
 *     endpoints out ["text"] (they are not chat), so `/embedding/` is
 *     refused before the modality test. No record (live-listing path —
 *     unreachable for a catalogOnly row) falls back to the old regex.
 * docs/d049: the modality gate itself moved to gen-lib
 * (`modalitiesEligible`, the one capability declaration) and runs FIRST at
 * every record-backed call site — what stays in this table are the
 * documented name exceptions and the access scopes. google keeps its full
 * predicate (same rule as the gate) so it stays correct even when called
 * without the gate composition.
 * @type {Record<string, ((id: string, record?: ModelsDevModel) => boolean)|undefined>}
 */
const MODEL_SCOPES = {
	// Access scope, not a modality rule (d049: price/access stays orthogonal
	// and runs after the gate) — the slice the local gateway always served.
	openrouter: (id) => id.endsWith(":free"),
	// Documented name exception (d049): models.dev lies about embedding
	// endpoints' output like google's — `/embed/` papers over it; `/tts/` is
	// kept as part of the reviewed exception set (redundant with the gate,
	// which refuses voxtral's [text,audio] output too).
	mistral: (id) => !/embed|tts/i.test(id),
	google: (id, record) => {
		// Documented name exception (d049): the gate trusts models.dev's
		// `output:["text"]` label on embedding endpoints — this id check is
		// what drops them.
		if (/embedding/i.test(id)) {
			return false;
		}
		const input = record?.modalities?.input;
		const output = record?.modalities?.output;
		if (!input || input.length === 0 || !output || output.length === 0) {
			return (
				id.startsWith('gemini-') && !/(-image|-tts|-live|-computer-use)/i.test(id)
			);
		}
		return (
			input.includes("text") && output.length === 1 && output[0] === "text"
		);
	},
};

/**
 * Provider spec rows: ONE emission unit each, and every one of them an
 * override (docs/d037). The table is deliberate and short. A provider that
 * reads its own live listing ships an extension that reads it
 * (pi-cline-pass-provider, pi-hyper-provider, pi-verboo-provider,
 * pi-synthetic-provider, pi-inferx-provider), so what remains here is exactly
 * what pi itself cannot deliver: its own native providers, whose layer is a
 * reroute with a lineup (docs/d280, d281).
 * @typedef {object} CloudProviderSpec
 * @property {string} id models.dev provider key AND pi provider id
 * @property {string} envKey the provider's own key variable — read only for
 *   the probes
 * @property {((id: string, record?: ModelsDevModel) => boolean)|undefined} [filter]
 *   model-id scoping (gen-lib's `filter`); the models.dev record is passed
 *   through when the source has one (name-only checks ignore it)
 *   (override-only — see MODEL_SCOPES below)
 * @property {boolean} [mixedSurface] one base URL serving several api
 *   dialects, describable only by the provider's own live listing: without
 *   one the row publishes NO models and pi's built-in records stand
 *   (docs/d048)
 * @property {boolean} [catalogOnly] the provider serves no model listing the
 *   probe could ever authenticate (google: /v1beta/models demands its own
 *   api-key parameter, not the bearer the probe sends, so every probe is a
 *   permanent 403) — no probes at all, the models.dev slice is the sole
 *   lineup source, and the catwalk union is skipped (override-only; docs/d033)
 */

/**
 * The opencode-go provider id — simultaneously the pi provider key and the
 * models.dev key (its api.json slice is keyed bare, unlike cline-pass's
 * prefixed keys).
 */
const OPENCODE_GO_ID = "opencode-go";

/**
 * The pi-native rows behind ONE base URL that serves a MIXED api surface —
 * zen (opencode) and Go share the machinery. Their provider-level dialect
 * cannot route the lineup, and the catalog carries no dialect at all (its
 * per-model `provider.npm` cannot split the two openai shapes), so only a
 * live listing describes them: without one, publishing id-only records would
 * replace pi's described built-ins with stubs and route every model through
 * the wrong shape. The row keeps the reroute and publishes no models
 * (docs/d048).
 * @type {ReadonlySet<string>}
 */
const MIXED_SURFACE_IDS = new Set(["opencode", OPENCODE_GO_ID]);

/**
 * The rows of a GFM table under one `## ` heading, as trimmed cells without
 * the outer pipes. Scoping to the heading is what makes a table readable at
 * all: every document these readers touch carries further tables whose
 * columns mean something else, and the `| --- |` separator row is left to the
 * caller that knows which cell identifies a data row.
 * @param {string} mdx
 * @param {string} heading section heading without the `## `, e.g. "Endpoints"
 * @returns {string[][]|null} null when the section is absent
 */
function tableRows(mdx, heading) {
	const section = mdx
		.split(new RegExp(`^## ${heading}\\s*$`, "m"))[1]
		?.split(/^## /m)[0];
	if (!section) {
		return null;
	}
	return section
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("|"))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
}

/**
 * Parse the `## Endpoints` GFM table from opencode's published go.mdx into
 * bare model ids. Scoped to that section because the other tables (usage
 * limits, privacy) carry display names only; cell layout is
 * | Model | Model ID | Endpoint | AI SDK Package | and only the id column
 * matters — the endpoint column is a restatement of the route each LIVE
 * listing entry already declares per model (docs/d048). Returns null when
 * the section is absent, which is not an error: the table is a reference,
 * never a lineup source.
 * @param {string} mdx
 * @returns {Set<string>|null}
 */
function parseDocsModelIds(mdx) {
	const rows = tableRows(mdx, "Endpoints");
	if (!rows) {
		return null;
	}
	/** @type {Set<string>} */
	const ids = new Set();
	for (const cells of rows) {
		const id = cells[1]?.replace(/`/g, "");
		// The GFM separator row (`| --- | --- | ...`) sits in the same table
		// and its second cell is a dash run; the header cell is the label.
		if (id && id !== "Model ID" && !/^-+$/.test(id)) {
			ids.add(id);
		}
	}
	return ids;
}

/**
 * Read one file out of a bare git-farm mirror, trying the mirror locations in
 * order: the explicit env override, the host machine's
 * `~/Downloads/references/github.com/<org>/<repo>.git` farm layout, then the
 * flat `~/<org>/<repo>.git` mirror. Each candidate gets the same bounded 15s
 * `git show`; the first readable mirror wins. A missing mirror is the normal
 * container case, so candidates are tried silently and only a TOTAL failure
 * warns (once, with every candidate listed).
 * @param {string|undefined} envMirror explicit mirror override (CLINE_MIRROR,
 *   OPENCODE_MIRROR, ...) — tried first, but a broken override still falls
 *   through to the farm defaults rather than failing the read
 * @param {string} orgRepo "<org>/<repo>" both farm layouts key on
 * @param {string|string[]} refPath the in-repo path handed to `git show
 *   HEAD:` — an array is an ordered candidate list for a document that
 *   moved: the first path the mirror still carries wins, and an upstream
 *   move costs the file's content, never the read (docs/d048)
 * @param {string} warnContext log label on total failure
 * @returns {string|null}
 */
function readMirrorFile(envMirror, orgRepo, refPath, warnContext) {
	const refPaths = typeof refPath === "string" ? [refPath] : refPath;
	const candidates = [
		...(envMirror ? [envMirror] : []),
		join(homedir(), "Downloads", "references", "github.com", `${orgRepo}.git`),
		join(homedir(), `${orgRepo}.git`),
	];
	let lastError;
	for (const mirror of candidates) {
		for (const path of refPaths) {
			try {
				return execFileSync("git", ["-C", mirror, "show", `HEAD:${path}`], {
					encoding: "utf-8",
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 15_000,
				});
			} catch (err) {
				lastError = err;
			}
		}
	}
	logWarn(`${warnContext} — no mirror location readable`, {
		candidates,
		refPaths,
		error: lastError,
	});
	return null;
}

/**
 * Read opencode's published go.mdx. OPENCODE_GO_MDX points at a plain file;
 * otherwise the mirror lookup (readMirrorFile) tries the in-repo paths in
 * order — the docs moved from the package tree to the site tree, and the
 * candidate list makes a further move a degrade to "no reference" rather
 * than a silent loss (docs/d048). A missing mirror is the normal container
 * case and warns once.
 * @param {Record<string, string|undefined>} env the run's environment
 * @returns {string|null}
 */
function readOpencodeGoDocs(env) {
	const explicit = env.OPENCODE_GO_MDX;
	if (explicit) {
		try {
			return readFileSync(explicit, "utf-8");
		} catch (err) {
			logWarn("opencode-go docs file unreadable", {
				path: explicit,
				error: err,
			});
			return null;
		}
	}
	return readMirrorFile(
		env.OPENCODE_MIRROR,
		"anomalyco/opencode",
		[
			"services/site/src/docs/content/console/go.mdx",
			"packages/web/src/content/docs/go.mdx",
		],
		"opencode-go docs mirror unreadable — no docs/listing cross-check",
	);
}

/**
 * The published endpoint ids, or null when no docs source answered — the
 * cross-check then simply does not run (one read per run: the caller does not
 * call this twice).
 * @param {Record<string, string|undefined>} env the run's environment
 * @returns {Set<string>|null}
 */
function docsModelIds(env) {
	const docs = readOpencodeGoDocs(env);
	return docs ? parseDocsModelIds(docs) : null;
}

/**
 * Compare opencode-go's emitted lineup with the published table and log both
 * directions (docs/d048). The table is a REFERENCE, not a lineup: the live
 * listing decides which ids exist (a key that cannot call a model does not
 * see it, and that absence is the provider's answer, not a gap to patch),
 * so a docs-only id is reported and never added. The reverse direction —
 * a live model the table does not list — is the drift that matters for
 * documentation, and it is reported the same way.
 * @param {import("./gen-lib.mjs").PiModel[]} models
 * @param {Set<string>|null} docsIds the published endpoint ids, or null when
 *   no docs source answered
 * @returns {void}
 */
function reportOpencodeGoDocsDrift(models, docsIds) {
	if (!docsIds) {
		return;
	}
	const emitted = new Set(models.map((m) => m.id));
	const docsOnly = [...docsIds].filter((id) => !emitted.has(id));
	const liveOnly = [...emitted].filter((id) => !docsIds.has(id));
	if (docsOnly.length === 0 && liveOnly.length === 0) {
		logInfo("opencode-go docs and live listing agree", {
			models: emitted.size,
		});
		return;
	}
	logWarn(
		"opencode-go docs and live listing disagree — the listing stands (docs/d048)",
		{ docs: docsIds.size, live: emitted.size, docsOnly, liveOnly },
	);
}
/**
 * One row's effective upstream, with a malformed override surfaced as THIS
 * generator's failure: lib/cloud-providers.mjs throws a plain Error (it knows
 * no exit codes), and a typo must stop generation with a line, not a stack
 * (docs/d225).
 * @param {import("./lib/cloud-providers.mjs").CloudProviderFacts} facts
 * @param {Record<string, string|undefined>} env
 * @returns {string}
 */
function rowBaseUrl(facts, env) {
	try {
		return providerBaseUrl(facts, env);
	} catch (error) {
		throw failure(`${/** @type {Error} */ (error).message}`, 1, {
			provider: facts.id,
		});
	}
}

/**
 * The run's provider spec table: what to emit per row and how to gate it. A
 * function of the fact table and the environment, called by main — it is DATA
 * about the run, not module state.
 * @param {Readonly<Record<string, import("./lib/cloud-providers.mjs").CloudProviderFacts>>} cloudProviders
 * @returns {CloudProviderSpec[]}
 */
function providerSpecs(cloudProviders) {
	// The pi-native set, one row each (the fact table owns the base URL).
	return PI_NATIVE_CLOUD_IDS.map(
		(id) =>
			/** @type {CloudProviderSpec} */ ({
				id,
				envKey: providerFacts(cloudProviders, id).apiKeyEnv,
				filter: MODEL_SCOPES[id],
				// A mixed surface is only describable by its own listing (d048).
				...(MIXED_SURFACE_IDS.has(id) ? { mixedSurface: true } : {}),
				// google publishes no models endpoint the probe can authenticate
				// (its /v1beta/models reads an api-key param, not a bearer) — the
				// models.dev google slice is the lineup source, probes are wasted
				// 8s and a misleading "auth" verdict (docs/d033).
				...(id === "google" ? { catalogOnly: true } : {}),
			}),
	);
}

/**
 * A models.dev model record, as far as this generator reads it: the override
 * path ids the slice and reads the lifecycle stage and the modalities, nothing
 * more. models.dev publishes a much larger record (prices, limits, reasoning
 * options, a per-model api dialect); every reader of those left with the full
 * rows, so they are not described here (docs/d028/d033).
 * @typedef {object} ModelsDevModel
 * @property {string} id
 * @property {string} [status] the catalog lifecycle stage (catalogModelLive reads it)
 * @property {{ input?: string[]|undefined, output?: string[]|undefined }} [modalities]
 */

/**
 * The override's models for one row, from the route's live listing.
 * Returns null when the listing yields nothing usable (the caller falls back
 * to the catalog).
 * @param {import("./route-probe.mjs").RawModelEntry[]} entries
 * @param {CloudProviderSpec} spec
 * @returns {import("./gen-lib.mjs").PiModel[]|null}
 */
function listingModels(entries, spec) {
	const filter = spec.filter;
	const models = entries
		.filter(
			(e) =>
				// d049: judge the typed surface when the listing carries one —
				// llama-swap and openrouter type `architecture`, a first-party
				// gateway types `modalities` (an untyped dimension passes).
				modalitiesEligible({
					input: e.architecture?.input_modalities ?? e.modalities?.input,
					output: e.modalities?.output,
				}) &&
				(filter?.(e.id) ?? true),
		)
		.map(piModel);
	return models.length > 0 ? models : null;
}

/**
 * The minimal override for a pi-native row: a provider at the CANONICAL
 * fact-table upstream URL (docs/d070 §1 — the route substitution happens at
 * install) plus the models.dev ∪ catwalk id list as minimal records. pi's
 * merge semantics keep
 * it safe: a matching id replaces the built-in record, a new id is added,
 * and the rest of the built-in lineup survives. When no lineup resolves the
 * provider is STILL emitted with `models: []`: omitting the provider would
 * hand routing to pi's built-in DIRECT definition (d063 §3) — a loud empty
 * lineup beats a silent direct URL.
 * @param {ProviderRow} row the provider this stage emits
 * @param {CatalogDoc} catalog the run's parsed models.dev catalog
 * @param {import("./catalog-facts.mjs").CatwalkProvider[]|null} catwalk the
 *   run's fetched catwalk listing
 * @returns {import("./gen-lib.mjs").PiProvider} the entry to publish
 */
function emitMinimalCatalogOverride(row, catalog, catwalk) {
	// These stages only run for a cloud row: the local row carries no spec.
	const spec = /** @type {CloudProviderSpec} */ (row.spec);
	if (spec.mixedSurface) {
		// The catalog carries no per-model dialect, so id-only records would
		// replace pi's described built-ins with stubs and misroute each model.
		logInfo("mixed surface, no listing — reroute only, pi's records stand", {
			provider: spec.id,
		});
		return providerReroute(row.baseUrl);
	}
	const filter = spec.filter;
	const modelsDevModels = catalog?.[spec.id]?.models ?? {};
	const ids = new Set(
		Object.keys(modelsDevModels).filter(
			(mid) =>
				// A retired catalog entry first (docs/d048): publishing it offers
				// a model the provider stopped serving.
				catalogModelLive(modelsDevModels[mid]) &&
				// then the d049 gate, then the exception/access checks.
				modalitiesEligible(modelsDevModels[mid]?.modalities) &&
				(filter?.(mid, modelsDevModels[mid]) ?? true),
		),
	);
	// The catwalk union is skipped for catalogOnly rows: their lineup
	// contract is the models.dev slice alone (google, docs/d033) — catwalk's
	// gemini view is a rendering of the same upstream, not an independent
	// source to union in.
	if (!spec.catalogOnly) {
		for (const m of getCatwalkModels(catwalk, spec.id) ?? []) {
			if (filter?.(m.id) ?? true) {
				ids.add(m.id);
			}
		}
	}
	if (ids.size === 0) {
		logWarn(
			"no model list available — canonical reroute with an empty lineup",
			{
				provider: spec.id,
			},
		);
	}
	const models = [...ids].map((mid) => piModel({ id: mid }));
	logInfo("minimal catalog override — canonical base, ids merged", {
		provider: spec.id,
		models: ids.size,
	});
	return providerReroute(row.baseUrl, models);
}

/**
 * Probe one row's canonical upstream with its own bearer. The base URL comes
 * from the fact table rather than the spec, so the URL a probe checks and the
 * URL the layer emits cannot diverge (docs/d070, d108).
 * @param {ProviderRow} row the provider to probe
 * @param {boolean} tlsDisabled the runtime TLS state, from main
 */
async function probeRow(row, tlsDisabled) {
	return await probeEndpoint(
		row.baseUrl,
		bearerHeaders(row.apiKey?.trim()),
		tlsDisabled,
	);
}

/**
 * Run the override-only cascade for one pi-native row and record its entry
 * in `providers`: ALWAYS at the canonical fact-table upstream URL (docs/d070
 * — the route substitution is generate.mjs's install-time job). The probe
 * only picks the lineup source (live listing → catalog); superficial
 * rows (docs/d064) skip it entirely and take the catalog directly.
 * @param {ProviderRow} row the provider this stage emits
 * @param {boolean} tlsDisabled the runtime TLS state, from main
 * @param {CatalogDoc} catalog the run's parsed models.dev catalog
 * @param {import("./catalog-facts.mjs").CatwalkProvider[]|null} catwalk the
 *   run's fetched catwalk listing
 * @returns {Promise<import("./gen-lib.mjs").PiProvider>} the entry to publish
 */
async function emitOverrideOnly(row, tlsDisabled, catalog, catwalk) {
	// These stages only run for a cloud row: the local row carries no spec.
	const spec = /** @type {CloudProviderSpec} */ (row.spec);
	// catalogOnly rows never probe (docs/d033): the endpoint cannot
	// authenticate the probe's bearer, so no probe outcome means anything —
	// "credential-gated" would be a misleading verdict for an endpoint that
	// would 403 even with the key in hand. The models.dev slice IS the
	// lineup source. Superficial rows (docs/d064) are not smoke-tested, so
	// their probe would be a promise nothing maintains — same shortcut.
	if (spec.catalogOnly || row.facts.support === "superficial") {
		logInfo(
			spec.catalogOnly
				? "catalog-only provider — models.dev slice is the lineup source"
				: "superficial provider — not route-probed (docs/d064), catalog lineup",
			{ provider: spec.id },
		);
		return emitMinimalCatalogOverride(row, catalog, catwalk);
	}

	const route = await probeRow(row, tlsDisabled);
	// The probe only selects the LINEUP source — the emitted URL is canonical
	// either way (docs/d108).
	if (!route.usable) {
		logWarn(
			"no usable endpoint — lineup degrades to the catalog (docs/d108)",
			{ provider: spec.id },
		);
		return emitMinimalCatalogOverride(row, catalog, catwalk);
	}
	const models = listingModels(route.entries, spec);
	if (models) {
		logInfo("override models from the live listing", {
			provider: spec.id,
			models: models.length,
		});
		return providerReroute(row.baseUrl, models);
	}
	// Route proved but not listable (401/403 without a key, or an unexpected
	// answer — reachable ≠ authenticated): the catalog mirrors the provider's
	// own ids, and the canonical base stands either way.
	return emitMinimalCatalogOverride(row, catalog, catwalk);
}

/**
 * Run the override-only rows and return their provider entries. Catwalk is
 * fetched ONCE here, in memory, for the rows that union its view in
 * (docs/d048); it is not a cache a later run reads (docs/d191). The caller
 * publishes the result and runs the opencode-go docs cross-check.
 * @param {ProviderRow[]} rows the run's override-only rows
 * @param {CatalogDoc} catalog the run's parsed models.dev catalog
 * @param {boolean} tlsDisabled the runtime TLS state, from main
 * @returns {Promise<Record<string, import("./gen-lib.mjs").PiProvider>>}
 */
async function generateOverrideLayers(rows, catalog, tlsDisabled) {
	// No reverse-proxy base is required any more (docs/d108): probes address
	// each provider's canonical upstream and reach the edge through the
	// environment proxy. A probe that cannot answer only narrows the lineup to
	// the catalog — the emitted URL is canonical either way.
	const catwalk = await fetchCatwalkFacts(undefined, tlsDisabled);
	const results = await Promise.allSettled(
		rows.map((row) => emitOverrideOnly(row, tlsDisabled, catalog, catwalk)),
	);

	/** @type {Record<string, import("./gen-lib.mjs").PiProvider>} */
	const providers = {};
	let failed = 0;
	for (const [i, res] of results.entries()) {
		const row = rows[i];
		// results is rows.map()'s settle — the index always names a row; the
		// guard is the type gate's form, not a reachable state.
		if (row === undefined) {
			continue;
		}
		const spec = /** @type {CloudProviderSpec} */ (row.spec);
		if (res.status === "rejected") {
			failed++;
			logError("provider spec failed — no layer written", {
				provider: spec.id,
				error: res.reason,
			});
			continue;
		}
		providers[spec.id] = res.value;
	}
	// d063 §4: a rejected row means an omitted provider — and omission is how
	// a direct URL gets back in (pi's built-in). One bad row fails the whole
	// cloud stage, and generate.mjs treats this generator's exit as fatal.
	if (failed) {
		throw new Error(
			`${failed} provider spec(s) failed — refusing to merge a partial cloud layer (docs/d063)`,
		);
	}
	return providers;
}

/**
 * Write the override-only layer from the entries the stage returned.
 * @param {string} layerDir where the `model-*.json` layers live this run
 * @param {Record<string, import("./gen-lib.mjs").PiProvider>} providers
 * @returns {void}
 */
function writeOverrideLayer(layerDir, providers) {
	const written = writeJsonArtifact(
		join(layerDir, "model-012-cloud-pi-native.json"),
		{ providers },
	);
	logInfo("pi-native override layer written", { path: written });
}

/**
 * @param {ProviderRow} row the local farm (`llama-swap`) with its key and the
 *   effective upstream this run uses
 * @param {boolean} tlsDisabled the runtime TLS state, from main
 * @param {string} out the layer file to write
 * @returns {Promise<void>}
 */
async function generateLocalLlamaSwap(row, tlsDisabled, out) {
	// The farm's tsnet serve hostname is both the probe candidate and the
	// emitted base. The LAN port is not routable from outside the serving host
	// (docs/d022).
	const local = await probeCandidates(
		[row.baseUrl],
		(ids) => ids.some((id) => id.includes("-GGUF")),
		bearerHeaders(row.apiKey?.trim()),
		tlsDisabled,
	);
	if (!local) {
		// The farm answers for itself or not at all (docs/d190): d064's
		// stale-preserve is retired. An empty block, not an unwritten file —
		// leaving the file alone would let the merge republish the old lineup
		// from the previous layer.
		logWarn(
			"no local GGUF source reachable — the llama-swap lineup is empty (docs/d190)",
		);
	}
	const gguf = local?.entries.filter((e) => e.id.includes("-GGUF")) ?? [];
	// Canonical emission (docs/d070): providerEntry appends /v1 to the fact
	// table's upstream, and no install step rewrites it (docs/d108).
	/** @type {Record<string, import("./gen-lib.mjs").PiProvider>} */
	const providers = {
		"llama-swap": providerEntry(
			row.baseUrl,
			gguf.map(piModel),
			Boolean(row.apiKey?.trim()),
		),
	};

	const written = writeJsonArtifact(out, { providers });
	const summary = Object.entries(providers)
		.map(([id, p]) => `${id}=${p.baseUrl}(${(p.models ?? []).length})`)
		.join(", ");
	logInfo("wrote models layer", { path: written, providers: summary });
}

/**
 * A JSON object node; arrays and scalars are merge leaves (see header).
 * @typedef {Record<string, unknown>} JsonObject
 */

/**
 * @param {unknown} value
 * @returns {value is JsonObject} true for plain objects — arrays and null are
 *   leaves, not merge targets
 */
function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deep-merge layers left to right: objects recurse, everything else is
 * replaced by the later layer.
 * @param {...unknown} layers
 * @returns {JsonObject}
 */
function deepMerge(...layers) {
	/** @type {JsonObject} */
	const out = {};
	for (const layer of layers) {
		if (!isPlainObject(layer)) {
			continue;
		}
		for (const [key, value] of Object.entries(layer)) {
			if (isPlainObject(value) && isPlainObject(out[key])) {
				out[key] = deepMerge(out[key], value);
			} else {
				out[key] = value;
			}
		}
	}
	return out;
}

/**
 * @param {string} path
 * @returns {unknown} the parsed document (any shape — layers are validated by
 *   the merge, not here)
 * @throws {Error} when the file is missing or not valid JSON
 */
function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		throw Object.assign(new Error("layer file is missing or not valid JSON"), {
			path,
			cause: error,
		});
	}
}

/**
 * Deep-merge every `model-*.json` layer in `layerDir`, lexical filename
 * order, into the merged artifact.
 * @param {string} layerDir the dir holding this run's layers
 * @param {string} out the merged file to write
 * @returns {void}
 */
function mergeModels(layerDir, out) {
	const overlayNames = readdirSync(layerDir)
		.filter((name) => /^model-.*\.json$/.test(name))
		.sort();
	const layers = overlayNames.map((name) => readJson(join(layerDir, name)));
	const written = writeJsonArtifact(out, deepMerge(...layers));
	logInfo("merged layers", { overlays: overlayNames.length, path: written });
}

/**
 * @typedef {object} SettingsSource
 * @property {string} [defaultProvider]
 * @property {string} [defaultModel]
 */

/**
 * Return the operator's hardcoded defaultProvider/defaultModel from
 * `settingsPath` as its own overlay file (docs/d036 — an OPERATOR DECISION,
 * not a probed fact). The caller resolves `settingsPath`: the driver points it
 * at the agent dir's settings.json after the settings-install stage, a manual
 * run reads the repo's committed copy.
 * @param {string} settingsPath the settings source
 * @param {string} outPath the overlay file to write
 * @returns {void}
 */
function generateDefaultModel(settingsPath, outPath) {
	let settings = /** @type {SettingsSource} */ ({});
	try {
		settings = /** @type {SettingsSource} */ (
			JSON.parse(readFileSync(settingsPath, "utf-8"))
		);
	} catch (err) {
		logWarn("settings source unreadable — no default model configuration", {
			path: settingsPath,
			error: err,
		});
	}

	const overlay = {};
	if (settings.defaultProvider) {
		overlay.defaultProvider = settings.defaultProvider;
	}
	if (settings.defaultModel) {
		overlay.defaultModel = settings.defaultModel;
	}

	if (overlay.defaultProvider && overlay.defaultModel) {
		logInfo("default model: operator-hardcoded pair returned as is", {
			provider: overlay.defaultProvider,
			model: overlay.defaultModel,
			from: settingsPath,
		});
	} else {
		logWarn(
			"settings source carries no defaultProvider/defaultModel — empty overlay written (pi's own default will apply)",
			{ path: settingsPath },
		);
	}
	const written = writeArtifact(
		outPath,
		`${JSON.stringify(overlay, null, 2)}\n`,
	);
	logInfo("default model configuration written", { path: written });
}

/**
 * Run one stage; a thrown stage is logged and the ones after it still run
 * (pre-merge behaviour: generate.mjs spawned each stage as a child and warned
 * on non-zero exit). Keeping that isolation in one process is what makes the
 * broad merge safe.
 * @param {string} name
 * @param {() => void|Promise<void>} run
 * @returns {Promise<void>}
 */
async function runStage(name, run) {
	try {
		await run();
	} catch (err) {
		logWarn("pi stage failed — continuing", {
			stage: name,
			error: err,
		});
	}
}

/**
 * THE entry point. Every side effect of this generator happens below this
 * line: the env, the argv, the fact table and the catalog are read here, and
 * each stage receives the values it consumes (plus the network, which the
 * probe helpers own).
 * @returns {Promise<void>}
 */
async function main() {
	setLogTool("coding-agent/generate-pi-coding-agent");
	const env = process.env;
	/**
	 * Where the `model-*.json` layers are written — and, in `mergeModels`,
	 * where they are read from — for THIS run. generate.mjs points
	 * $PI_LAYER_DIR at its per-run output dir; a manual run lands in the
	 * module's own dir.
	 *
	 * WHY the override exists (docs/d072): the retired d023 scratch staging
	 * gave every run a private layer dir that was committed back only after a
	 * fully successful generation — that is the property this preserves, and
	 * with the committed layers gone (docs/d282) it is also what keeps one run's
	 * leftovers from merging into the next: the dir is fresh, so the layers it
	 * merges are exactly the ones this run wrote.
	 */
	const layerDir = env.PI_LAYER_DIR ?? scriptDir;
	mkdirSync(layerDir, { recursive: true });

	// The catalog THIS RUN fetched, sitting in the run's layer dir beside the
	// `model-*` layers because that dir IS the run (docs/d191). Absent ⇒ a row
	// still has catwalk and the live listing; only the catalog-backed fallback
	// is lost, exactly as before.
	const apiJson = join(layerDir, "models.dev.api.json");
	/** @type {CatalogDoc} */
	let catalog = null;
	try {
		catalog = /** @type {CatalogDoc} */ (
			JSON.parse(readFileSync(apiJson, "utf-8"))
		);
	} catch (err) {
		logWarn(
			"models.dev catalog unreadable — every row's lineup degrades to catwalk",
			{ path: apiJson, error: err },
		);
	}

	const tlsDisabled = env.NODE_TLS_REJECT_UNAUTHORIZED === "0";
	if (tlsDisabled) {
		logWarn(
			"TLS verification disabled (NODE_TLS_REJECT_UNAUTHORIZED=0) — https endpoints fail closed; only plain-http emergency bases are used",
		);
	}

	// One row per provider: its spec, its fact-table row and the key this run
	// holds for it. The stages take rows, so a given emission cannot read
	// another provider's facts.
	const cloudProviders = readCloudProviders(cloudProvidersPath);
	/** @type {ProviderRow[]} */
	const rows = providerSpecs(cloudProviders).map((spec) => {
		const facts = providerFacts(cloudProviders, spec.id);
		return {
			spec,
			facts,
			apiKey: env[facts.apiKeyEnv],
			baseUrl: rowBaseUrl(facts, env),
		};
	});

	const modelsOut =
		process.argv[2] ?? env.PI_MODELS_JSON ?? join(scriptDir, "models.json");
	const defaultOut =
		process.argv[3] ??
		env.PI_DEFAULT_MODEL_JSON ??
		join(scriptDir, "default-model.json");
	const settingsPath = env.PI_SETTINGS ?? join(scriptDir, "settings.json");

	const farm = providerFacts(cloudProviders, "llama-swap");
	const farmRow = {
		facts: farm,
		apiKey: env[farm.apiKeyEnv],
		baseUrl: rowBaseUrl(farm, env),
	};
	await runStage("local-llama-swap", () =>
		generateLocalLlamaSwap(
			farmRow,
			tlsDisabled,
			join(layerDir, "model-010-local-default.json"),
		),
	);
	// NOT via runStage: a failed cloud stage must fail the generator — the
	// merge after it would otherwise install the committed artifact, and an
	// omitted provider is exactly the direct-routing fallback d063 forbids.
	const overrides = await generateOverrideLayers(rows, catalog, tlsDisabled);
	writeOverrideLayer(layerDir, overrides);
	// The opencode-go docs table is a REFERENCE the listing is compared
	// against (docs/d048); one read per run, and only when the row published.
	const opencodeGo = overrides[OPENCODE_GO_ID];
	if (opencodeGo) {
		reportOpencodeGoDocsDrift(opencodeGo.models ?? [], docsModelIds(env));
	}
	await runStage("merge-models", () => mergeModels(layerDir, modelsOut));
	await runStage("default-model", () =>
		generateDefaultModel(settingsPath, defaultOut),
	);
}

if (import.meta.main) {
	main().catch((error) => {
		// One handler (docs/d225 R3): log once, set the status, return.
		const exitCode = exitCodeOf(error);
		if (exitCode === undefined) {
			logError("pi generator failed — nothing merged", {
				error: String(error?.stack ?? error),
			});
			process.exitCode = 1;
		} else {
			logError(error.message, error.fields ?? {});
			process.exitCode = exitCode;
		}
	});
}
