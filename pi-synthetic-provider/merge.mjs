/**
 * @fileoverview merge.mjs — the ONE place a listing row becomes a model record.
 * The extension is the only consumer: `refreshModels` imports this file and maps
 * the result through `toExtensionModel`, so the shape a user sees is exactly the
 * shape this file builds.
 *
 * One shape in, one shape out. `shapeListing` turns the provider's raw rows into
 * `MergedModel`s (pi's modality gate, the thinking level map, the cost rule,
 * the alias display name), and the projection renders that one record on pi-ai's
 * registration schema. Nothing here reads a second catalog: the fold-in of the
 * vendored models.dev/catwalk sources was deleted because it changed no value
 * they did not already have (docs/d096).
 *
 * The projection adds exactly two things the record may omit, both because pi's
 * registration schema requires them, and both are commented where they happen:
 *   - `cost`, mandatory there, since pi dereferences it on every scored turn;
 *   - `thinkingLevelMap`, whose absence makes pi fabricate levels.
 */

/** @typedef {import("./sources.mjs").ListingRow} ListingRow */
/**
 * pi's registration surface, and the CHAT arm of its model union — the arm this
 * folder always emits (no `type` field; pi normalizes that to "chat"). The
 * host's own types, pinned by the folder's devDependency (docs/d107), so a
 * schema field pi changes becomes a tsc finding here.
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 * @typedef {Extract<ProviderModelConfig, {reasoning: boolean}>} ProviderChatModelConfig
 */

/**
 * The per-million price block, declared here rather than reached for across
 * the unit boundary: a copy unit carries the types it uses (docs/d113).
 * @typedef {object} Cost
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} cacheWrite
 */
/** @typedef {Record<string, string|null>} ThinkingLevelMap */

/**
 * One model, shaped but still schema-agnostic: everything downstream is a
 * projection of this.
 * @typedef {object} MergedModel
 * @property {string} id
 * @property {string} name display name; for an alias row it carries the target
 * @property {("text"|"image")[]} input already pi-shaped (trimmed to what pi
 *   drives)
 * @property {string[]|undefined} output the raw published set — kept for
 *   eligibility only, never rendered
 * @property {string} [pointsAt] the model id this row ALIASES (the provider's
 *   category tiers), present only when the row names one — the disambiguation
 *   the display name renders
 * @property {number|undefined} contextWindow
 * @property {number|undefined} maxTokens
 * @property {boolean} reasoning
 * @property {string[]|undefined} efforts published reasoning efforts
 * @property {ThinkingLevelMap|null} thinkingLevelMap pi's per-level wire values,
 *   derived ONLY from the published effort enum: a level the provider does not
 *   list is null (pi hides it, docs/d033), and the whole map is null when no
 *   enum was published — nothing is rendered rather than a wire value invented
 * @property {Cost|undefined} cost a complete four-field block, or undefined
 *   when the listing published no usable prices (docs/d057)
 */

/** The one input modality every drivable model must accept (docs/d049). */
const PI_DRIVABLE_CORE = /** @type {const} */ ("text");

/**
 * pi's driving-capability declaration, copied from the repo's shared projection
 * (coding-agent/gen-lib.mjs PI_MODALITY_CAPABILITY, docs/d049 — copied rather
 * than imported, for the standalone rule): input is trimmed to the modalities
 * pi originates, output must be consumable, and a record without the drivable
 * core cannot be driven at all.
 * @type {Readonly<{input: readonly ("text"|"image")[], output: readonly string[]}>}
 */
const PI_MODALITY_CAPABILITY = Object.freeze({
	input: Object.freeze(/** @type {const} */ ([PI_DRIVABLE_CORE, "image"])),
	output: Object.freeze(["text"]),
});

/**
 * pi's thinking levels, with the wire values the provider's own effort enum
 * uses. The provider spells "none" where pi spells "off"; the rest map by
 * identity.
 * @type {readonly string[]}
 */
const PI_THINKING_LEVELS = Object.freeze([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/** @type {Readonly<Record<string,string>>} */
const EFFORT_TO_PI = Object.freeze({
	none: "off",
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
});

/**
 * The display name a user sees in /model.
 *
 * The provider's category tiers (`syn:large:text` and friends) have ids that
 * never move while the model behind them rotates, so the display name is the
 * only place a user can learn what they are about to talk to. The id stays
 * literal (it is what gets sent) and the target is appended in parentheses —
 * derived from the row, never hand-written, so it cannot go stale.
 * @param {string} id
 * @param {string|undefined} published the row's own display name, if any
 * @param {string|undefined} pointsAt the model this row serves, if it is an alias
 * @returns {string}
 */
function displayNameFor(id, published, pointsAt) {
	const base = published ?? id;
	return pointsAt ? `${base} (${pointsAt})` : base;
}

/**
 * The provider's published effort enum -> pi's thinking levels.
 *
 * Returns null when the row publishes NO enum: that is not "no reasoning", it
 * is "the source did not say", and the caller renders nothing rather than
 * inventing a wire value the API never advertised (docs/d057's rule for prices,
 * applied to efforts).
 * @param {string[]|undefined} efforts
 * @returns {ThinkingLevelMap|null}
 */
export function thinkingLevelMapFor(efforts) {
	if (!efforts || efforts.length === 0) {
		return null;
	}
	/** @type {ThinkingLevelMap} */
	const map = {};
	for (const level of PI_THINKING_LEVELS) {
		const effort = Object.keys(EFFORT_TO_PI).find(
			(e) => EFFORT_TO_PI[e] === level,
		);
		map[level] = effort && efforts.includes(effort) ? effort : null;
	}
	// An enum whose values all miss pi's vocabulary must not become an all-null
	// map: getSupportedThinkingLevels reads that as "a reasoning model that
	// supports no level", every request clamps to "off", and the model silently
	// never thinks. models.dev publishes "default" and "auto", which map to
	// nothing here, so the shape is reachable — returning null keeps "the source
	// said nothing usable" together with "the source said nothing", which the
	// callers already handle (docs/d057's rule for prices, applied to efforts).
	if (!Object.values(map).some((effort) => effort !== null)) {
		return null;
	}
	return map;
}

/**
 * pi's "complete or absent" price rule (docs/d057) for the MANIFEST path: the
 * block is optional, but the moment it appears pi requires all four fields, so
 * a partial block is omitted rather than completed with zeros.
 *
 * The extension path does NOT use this — a registered model's `cost` is
 * mandatory and pi dereferences it on every scored turn, so
 * `toExtensionModel` below fills a zero block. That divergence is real and
 * deliberate; see the comment there.
 * @param {{input?: number|undefined, output?: number|undefined, cacheRead?: number|undefined, cacheWrite?: number|undefined}|undefined} cost
 * @returns {Cost|undefined}
 */
export function piCost(cost) {
	if (!cost) {
		return;
	}
	const { input, output, cacheRead, cacheWrite } = cost;
	if (
		input === undefined ||
		output === undefined ||
		cacheRead === undefined ||
		cacheWrite === undefined
	) {
		return;
	}
	const price = { input, output, cacheRead, cacheWrite };
	return Object.values(price).some((value) => value !== 0) ? price : undefined;
}

/**
 * Whether the row's published modalities fit what pi drives (docs/d049): judge
 * only the dimensions the row actually carries — a missing dimension is
 * unjudgeable and passes, so id-only rows are never dropped for lack of
 * metadata.
 * @param {{input?: string[]|undefined, output?: string[]|undefined}} modalities
 * @returns {boolean}
 */
export function laysWithinPiModalities(modalities) {
	const input = modalities?.input;
	const output = modalities?.output;
	if (
		input &&
		input.length > 0 &&
		!input.includes(PI_DRIVABLE_CORE)
	) {
		return false;
	}
	if (
		output &&
		output.length > 0 &&
		!output.every((o) => PI_MODALITY_CAPABILITY.output.includes(o))
	) {
		return false;
	}
	return true;
}

/**
 * Intersect published input with what pi drives, in capability order, falling
 * back to the drivable core for rows with no modality metadata.
 * @param {string[]|undefined} input
 * @returns {("text"|"image")[]}
 */
function toInput(input) {
	const kept = PI_MODALITY_CAPABILITY.input.filter((m) => input?.includes(m));
	return kept.length > 0 ? [...kept] : [PI_DRIVABLE_CORE];
}

/* ------------------------------- shaping ---------------------------------- */

/** A string array from an unknown value, or undefined. */
function strings(/** @type {unknown} */ value) {
	return Array.isArray(value) && value.every((v) => typeof v === "string")
		? /** @type {string[]} */ (value)
		: undefined;
}

/**
 * A finite number, or undefined. The listing mixes JSON numbers with
 * dollar-prefixed strings ("$0.0000006"), so the `$` is stripped before
 * parsing — otherwise every string-priced model silently reports no price.
 */
function num(/** @type {unknown} */ value) {
	const raw =
		typeof value === "string" ? value.trim().replace(/^\$/, "") : value;
	if (raw === "" || raw === undefined || raw === null) {
		return;
	}
	const n = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

/** A per-million-token price: the wire spells dollars-per-token. */
function perMillion(/** @type {unknown} */ value) {
	const n = num(value);
	return n === undefined ? undefined : Number((n * 1_000_000).toFixed(9));
}

/**
 * The `hf:`-prefixed id the row actually serves, when that differs from the
 * row's own id (the alias case).
 *
 * Read from `hugging_face_id`, which names a MODEL. The sibling `alias_of`
 * field is a display STRING ("DeepSeek V4.1 Flash 10/17") and is deliberately
 * unread: it cannot name a catalog row, so it cannot be a target.
 * @param {ListingRow} row
 * @returns {string|undefined}
 */
function aliasTarget(row) {
	const serves =
		typeof row.hugging_face_id === "string" ? row.hugging_face_id : "";
	if (!serves) {
		return;
	}
	const prefixed = `hf:${serves}`;
	return prefixed === row.id ? undefined : prefixed;
}

/**
 * The listing's effort enum, flattened and lowercased. `undefined` (not `[]`)
 * when the row publishes none, so the caller can tell "no enum" from "an empty
 * enum".
 * @param {ListingRow} row
 * @returns {string[]|undefined}
 */
function effortsOf(row) {
	const efforts = strings(row.reasoning_parameters?.efforts);
	if (!efforts || efforts.length === 0) {
		return;
	}
	return efforts.map((e) => e.toLowerCase());
}

/**
 * A family whose vendor documents that thinking "can only be enabled": Z.ai
 * states it for GLM-5.3, GLM-5.3-Flash and GLM-5.4, while the mirrored catalog
 * still lists a disabling value (`none`) for them. Offering the level sends a
 * request the vendor says cannot be honoured — a strict server 400s and a
 * permissive one reasons anyway, so the selector would lie either way
 * (docs/d280). Only `off` is dropped, and the match is on the model's own name
 * so a gateway's vendor prefix does not matter.
 */
const THINKING_CANNOT_BE_DISABLED = /^glm-5\.[34]/;

/**
 * The published effort map with the vendor's own limits applied: the vendor
 * filter runs AFTER the enum mapping, because the enum states what the catalog
 * carries and the vendor states what it will honour.
 * @param {string} id
 * @param {string[]|undefined} efforts
 * @returns {ThinkingLevelMap|null}
 */
function publishedEffortMap(id, efforts) {
	const map = thinkingLevelMapFor(efforts);
	if (!map) {
		return null;
	}
	const name = id.slice(id.lastIndexOf("/") + 1);
	if (!THINKING_CANNOT_BE_DISABLED.test(name)) {
		return map;
	}
	// Dropping `off` must not leave a map with no rung: pi reads an all-null map
	// as "reasoning model, zero levels" and clamps every request to `off`, so the
	// model silently never thinks. A family whose only published value was the
	// disabling one keeps NO map here rather than an invented rung — this folder
	// has no ladder fallback, and "no source" is the state the callers already
	// render (docs/d280).
	const withoutOff = { ...map, off: null };
	return Object.values(withoutOff).some((effort) => effort !== null)
		? withoutOff
		: null;
}

/**
 * Shape one listing row. Returns the model record, or undefined when the row
 * cannot be driven by pi at all (the modality gate) or carries no id.
 * @param {ListingRow} row
 * @returns {MergedModel|undefined}
 */
export function shapeRow(row) {
	if (typeof row?.id !== "string" || row.id.length === 0) {
		return;
	}
	const input = strings(row.input_modalities);
	const output = strings(row.output_modalities);
	// Gate BEFORE projecting: trimming first would turn an audio-only input into
	// the text fallback and admit a model pi cannot drive.
	if (!laysWithinPiModalities({ input, output })) {
		return;
	}
	const pricing = row.pricing ?? {};
	const target = aliasTarget(row);
	const efforts = effortsOf(row);
	const thinkingLevelMap = publishedEffortMap(row.id, efforts);
	// An enum we cannot map is a control we cannot honour, and the capability goes
	// with it: keeping `reasoning: true` over a null map leaves pi's fabricated
	// ladder in the selector, and the first level a session defaults to would be
	// one this row never named. Refusing costs a true capability claim; assuming
	// one costs a request the vendor did not document (docs/d280). A row that
	// publishes NO enum keeps its capability — silence is not an error, and no
	// effort member rides without a map.
	const unmappable = (efforts?.length ?? 0) > 0 && thinkingLevelMap === null;
	return {
		id: row.id,
		...(target ? { pointsAt: target } : {}),
		name: displayNameFor(
			row.id,
			typeof row.display_name === "string" ? row.display_name : undefined,
			target,
		),
		input: toInput(input),
		output,
		contextWindow: num(row.context_length),
		maxTokens: num(row.max_output_length),
		reasoning:
			!unmappable &&
			((strings(row.supported_features)?.includes("reasoning") ?? false) ||
				Boolean(efforts?.some((effort) => effort !== "none"))),
		efforts,
		thinkingLevelMap,
		cost: piCost({
			input: perMillion(pricing.prompt),
			output: perMillion(pricing.completion),
			cacheRead: perMillion(pricing.input_cache_reads),
			cacheWrite: perMillion(pricing.input_cache_writes),
		}),
	};
}

/**
 * Shape a whole listing into the model list, sorted by id (the canonical order
 * a rerun must reproduce, docs/d050).
 * @param {readonly ListingRow[]} rows
 * @returns {MergedModel[]}
 */
export function shapeListing(rows) {
	/** @type {MergedModel[]} */
	const models = [];
	for (const row of rows) {
		const model = shapeRow(row);
		if (model) {
			models.push(model);
		}
	}
	return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/* ------------------------------ projections -------------------------------- */

/**
 * The extension's model entry: pi's `ProviderChatModelConfig` surface, verified
 * against `@earendil-works/pi-coding-agent@1.4.0`.
 *
 * Two fields are added here, both for reasons the registration schema
 * declarations and pi-ai's runtime spell out:
 *
 *   - `cost` is MANDATORY on a registered model and `calculateCost()`
 *     dereferences `model.cost.tiers` on every scored turn, so an omitted block
 *     throws instead of streaming. Zeros are the correct fill: pi already
 *     assumes a zero price for an absent block — which is why the record keeps
 *     it optional and this projection is where the zeros appear.
 *   - `thinkingLevelMap` is carried, not optional polish:
 *     `getSupportedThinkingLevels()` fabricates `off`…`high` when no map is
 *     present, which would advertise an `off` the provider never published AND
 *     hide `max`/`xhigh` that it does.
 *
 * No folder-specific field rides along: pi's schema is strict and a vendor
 * field here would be a gamble. A tier row's target rides its own display name
 * (`displayNameFor`), never a side table.
 * @param {MergedModel} model
 * @returns {ProviderChatModelConfig}
 */
export function toExtensionModel(model) {
	/** @type {ProviderChatModelConfig} */
	const entry = {
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow ?? 128_000,
		maxTokens: model.maxTokens ?? 16_384,
		reasoning: model.reasoning,
		input: model.input,
		cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// The flag follows the MAP, never the raw enum: pi sends the requested
		// level verbatim when no map exists, so an enum whose values all miss pi's
		// vocabulary would put a literal the provider never published on the wire
		// (docs/d280's rule, the same one pi-neuralwatt-provider applies).
		compat: {
			supportsReasoningEffort: model.thinkingLevelMap !== null,
		},
	};
	if (model.reasoning && model.thinkingLevelMap) {
		entry.thinkingLevelMap = model.thinkingLevelMap;
	}
	return entry;
}
