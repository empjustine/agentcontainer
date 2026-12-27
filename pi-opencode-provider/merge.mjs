/**
 * @fileoverview merge.mjs — the ONE place a listing row becomes a model record.
 *
 * The listing is richer than any other source this tree reads: it states the
 * price, the limits, the modalities, the effort ladder AND the surface each
 * model is served on (`api.<surface>.base_url`, `sdk.aisdk`,
 * `recommended_api`). That last one is why a row carries its own `api` and
 * `baseUrl`: this provider spans four wire protocols with four base URLs, so a
 * provider-level pair is a default, never the answer.
 *
 * Two rule sets govern what is NOT copied:
 *   - **docs/d280** — a thinking level reaches `thinkingLevelMap` only from the
 *     row's own effort enum, spelled the way the vendor spells it (`none` is
 *     pi's `off`); a reasoning row with no mappable enum keeps its capability
 *     with `supportsReasoningEffort: false` beside it, so pi never sends a
 *     level string the vendor did not publish.
 *   - **the family's no-invented-fact rule (docs/d057)** — a member the row
 *     omits is left out, never guessed from a model id.
 *
 * Prices: `cost` is MANDATORY on a registered model and `calculateCost()`
 * dereferences it on every scored turn. The base rate is what `/model` shows
 * and what pi accounts, so the row's base price is copied and its
 * context-triggered `overrides[]` become pi's own `cost.tiers`. A
 * retention-keyed cache write takes the cheapest retention (one rate in pi).
 * `cost.multipliers` — the time-of-day and service-tier factors a few rows
 * carry — has no pi field at all; see the folder README.
 */

import { onOrigin } from "./sources.mjs";

/** @typedef {import("./sources.mjs").Row} Row */
/** @typedef {import("./sources.mjs").ResolvedSurface} ResolvedSurface */
/**
 * pi's registration surface, and the CHAT arm of its model union — the arm this
 * folder emits (no `type` field; pi normalizes that to "chat").
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 * @typedef {Extract<ProviderModelConfig, {reasoning: boolean}>} ProviderChatModelConfig
 */

/** @typedef {Record<string, string|null>} ThinkingLevelMap */
/** @typedef {{input: number, output: number, cacheRead: number, cacheWrite: number}} Rates */
/** @typedef {Rates & {inputTokensAbove: number}} CostTier */
/** @typedef {Rates & {tiers?: CostTier[]}} PiCost */

/**
 * The surface each listing key maps to, in pi's own vocabulary. A key missing
 * here is a surface pi cannot drive, and the row is dropped rather than
 * rerouted: sending an Embeddings or System One request to the OpenAI surface
 * would be a request the vendor never offered.
 * @type {ReadonlyMap<string, string>}
 */
const SURFACE_TO_PI_API = new Map([
	["chat-completions", "openai-completions"],
	["messages", "anthropic-messages"],
	["responses", "openai-responses"],
	["generate-content", "google-generative-ai"],
]);

/**
 * The one SDK-specific exception: a chat-completions row served by Mistral's
 * own dialect. pi has a dedicated adapter for it, and the row says so.
 * @type {ReadonlyMap<string, string>}
 */
const SDK_TO_PI_API = new Map([
	["@ai-sdk/mistral", "mistral-conversations"],
]);

/**
 * pi's thinking levels, in order.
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

/**
 * The vendor's spelling of a level pi spells differently. The map stores the
 * VENDOR's value, because pi sends `map[level] ?? level` verbatim.
 * @type {Readonly<Record<string,string>>}
 */
const PI_LEVEL_TO_MATCH = Object.freeze({ off: "none" });

/**
 * The row's declared effort enum, lowercased, or `undefined` when it declares
 * none — the caller must be able to tell "no enum" from "an empty enum".
 * @param {Row} row
 * @returns {string[]|undefined}
 */
export function effortValues(row) {
	const levels = row.capabilities?.reasoning?.effort;
	if (!Array.isArray(levels) || levels.length === 0) {
		return;
	}
	return levels.map((v) => String(v).toLowerCase());
}

/**
 * The declared effort enum → pi's levels, carrying the vendor's own spelling.
 * A level the enum does not name is `null` (pi hides it); a map whose every
 * level is null is NO map, because pi reads an all-null map as "a reasoning
 * model that supports no level" and clamps every request to `off` (docs/d280).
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
		const wire = efforts.find(
			(effort) => effort === level || effort === PI_LEVEL_TO_MATCH[level],
		);
		map[level] = wire ?? null;
	}
	if (!Object.values(map).some((wire) => wire !== null)) {
		return null;
	}
	return map;
}

/** A finite number, or undefined. */
function num(/** @type {unknown} */ value) {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A finite number, or 0 — for the mandatory cost members. */
function price(/** @type {unknown} */ value) {
	return num(value) ?? 0;
}

/**
 * The cache-write rate, from either spelling the listing uses: a plain number,
 * or an object keyed by retention (`{"5m": 1.875, "1h": 3}`). The cheapest
 * retention is the one a default request pays, and pi's `cacheWrite` is a
 * single rate.
 * @param {unknown} write
 * @returns {number}
 */
function cacheWriteRate(write) {
	if (typeof write === "number") {
		return price(write);
	}
	if (write && typeof write === "object") {
		const rates = Object.values(write).filter(
			(v) => typeof v === "number" && Number.isFinite(v),
		);
		return rates.length > 0 ? price(Math.min(...rates)) : 0;
	}
	return 0;
}

/**
 * @typedef {object} PriceOverride
 * @property {{context?: {gt?: number}}} [when]
 * @property {number} [price]
 * @property {{read?: number, write?: unknown}} [cache]
 */

/**
 * The base rate plus pi's tiers, from the row's `cost.text`.
 *
 * The listing states a context-threshold rate on the input side and again on
 * the output side; pi's tier carries all four rates together, so one threshold
 * becomes one tier, and a rate one side omits falls back to the base rate. The
 * keyed lists this folder reads carry no override at all — this path exists
 * because the same shapes appear in the full catalog and the folder must not
 * quietly price a tier row at its base rate.
 * @param {Row} row
 * @returns {PiCost}
 */
export function costFor(row) {
	const text = row.cost?.text;
	const input = text?.input;
	const output = text?.output;
	/** @type {Rates} */
	const base = {
		input: price(input?.price),
		output: price(output?.price),
		cacheRead: price(input?.cache?.read),
		cacheWrite: cacheWriteRate(input?.cache?.write),
	};
	/** @type {Map<number, CostTier>} */
	const tiers = new Map();
	/** @param {number} above */
	const tierAt = (above) => {
		let entry = tiers.get(above);
		if (!entry) {
			entry = { inputTokensAbove: above, ...base };
			tiers.set(above, entry);
		}
		return entry;
	};
	for (const override of /** @type {PriceOverride[]} */ (
		Array.isArray(input?.overrides) ? input.overrides : []
	)) {
		const above = num(override.when?.context?.gt);
		if (above === undefined) {
			continue;
		}
		const entry = tierAt(above);
		if (override.price !== undefined) {
			entry.input = price(override.price);
		}
		if (override.cache?.read !== undefined) {
			entry.cacheRead = price(override.cache.read);
		}
		if (override.cache?.write !== undefined) {
			entry.cacheWrite = cacheWriteRate(override.cache.write);
		}
	}
	for (const override of /** @type {PriceOverride[]} */ (
		Array.isArray(output?.overrides) ? output.overrides : []
	)) {
		const above = num(override.when?.context?.gt);
		if (above !== undefined && override.price !== undefined) {
			tierAt(above).output = price(override.price);
		}
	}
	const sorted = [...tiers.values()].sort(
		(a, b) => a.inputTokensAbove - b.inputTokensAbove,
	);
	return sorted.length > 0 ? { ...base, tiers: sorted } : base;
}

/**
 * What pi drives, from the row's MIME-level modality list: `text` is the
 * always-present core, and any `image/*` entry means an image part is
 * accepted. Audio, video and PDF have no pi model member — they are simply not
 * claimed.
 * @param {Row} row
 * @returns {("text"|"image")[]}
 */
export function inputFor(row) {
	const inputs = row.modalities?.input;
	const takesImages =
		Array.isArray(inputs) &&
		inputs.some((mime) => String(mime).startsWith("image/"));
	return takesImages ? ["text", "image"] : ["text"];
}

/**
 * The surface this row is served on, as pi's `api` plus the `baseUrl` to reach
 * it, or `undefined` when pi has no adapter for any surface the row names.
 *
 * `recommended_api` is preferred, then the other declared surfaces in the
 * listing's own key order: the vendor's recommendation is the surface it means
 * a client to call.
 * @param {Row} row
 * @param {ResolvedSurface} surface the provider's resolved origin
 * @returns {{api: string, baseUrl: string}|undefined}
 */
export function surfaceFor(row, surface) {
	const declared = row.api;
	if (!declared || typeof declared !== "object") {
		return;
	}
	const order = [
		...(typeof row.recommended_api === "string" ? [row.recommended_api] : []),
		...Object.keys(declared).filter((key) => key !== row.recommended_api),
	];
	for (const key of order) {
		const piApi = SURFACE_TO_PI_API.get(key);
		if (typeof piApi !== "string") {
			continue;
		}
		const entry = declared[key];
		const rowBaseUrl = entry?.base_url;
		if (typeof rowBaseUrl !== "string") {
			continue;
		}
		const sdk = entry?.sdk?.aisdk;
		const sdkApi = typeof sdk === "string" ? SDK_TO_PI_API.get(sdk) : undefined;
		return {
			api: sdkApi ?? piApi,
			baseUrl: onOrigin(rowBaseUrl, surface),
		};
	}
	return;
}

/**
 * @typedef {object} MergedModel
 * @property {string} id
 * @property {string} name
 * @property {string} api pi's adapter for the row's surface
 * @property {string} baseUrl that surface's base, origin override applied
 * @property {boolean} reasoning
 * @property {ThinkingLevelMap|null} thinkingLevelMap
 * @property {boolean} silencesEffort whether `compat.supportsReasoningEffort`
 *   is published as false (a reasoning row with no mappable ladder)
 * @property {("text"|"image")[]} input
 * @property {number|undefined} contextWindow
 * @property {number|undefined} maxTokens
 * @property {PiCost} cost
 */

/**
 * Shape one listing row, or `undefined` when it is not a chat row pi can drive.
 * @param {Row} row
 * @param {ResolvedSurface} surface
 * @returns {MergedModel|undefined}
 */
export function shapeRow(row, surface) {
	if (typeof row?.id !== "string" || row.id.length === 0) {
		return;
	}
	if (row.type !== "chat") {
		return;
	}
	const routed = surfaceFor(row, surface);
	if (!routed) {
		return;
	}
	const thinkingLevelMap = thinkingLevelMapFor(effortValues(row));
	const reasons = row.capabilities?.reasoning?.supported === true;
	return {
		id: row.id,
		name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
		api: routed.api,
		baseUrl: routed.baseUrl,
		reasoning: reasons,
		thinkingLevelMap,
		silencesEffort: reasons && thinkingLevelMap === null,
		input: inputFor(row),
		contextWindow: num(row.limit?.context),
		maxTokens: num(row.limit?.output),
		cost: costFor(row),
	};
}

/**
 * Shape a whole listing into the model list, sorted by id (the canonical order
 * a rerun must reproduce, docs/d050).
 * @param {readonly Row[]} rows
 * @param {ResolvedSurface} surface
 * @returns {MergedModel[]}
 */
export function shapeListing(rows, surface) {
	/** @type {MergedModel[]} */
	const models = [];
	for (const row of rows ?? []) {
		const model = shapeRow(row, surface);
		if (model) {
			models.push(model);
		}
	}
	return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/* ------------------------------ projections -------------------------------- */

/**
 * The extension's model entry.
 *
 * `api` and `baseUrl` are always stated, never inherited from the
 * registration: the provider spans four surfaces, and an inherited default
 * would send an Anthropic-surface model to the OpenAI one.
 *
 * `compat.supportsReasoningEffort` is published **only** as `false`, for a
 * reasoning row whose effort enum pi cannot express. Without it pi's URL
 * detection leaves the effort member on and sends `map[level] ?? level` — the
 * session's raw level over a wire that never named one (docs/d280). No other
 * compat member is set: none is verified for this gateway.
 * @param {MergedModel} model
 * @returns {ProviderChatModelConfig}
 */
export function toExtensionModel(model) {
	/** @type {ProviderChatModelConfig} */
	const entry = {
		id: model.id,
		name: model.name,
		api: model.api,
		baseUrl: model.baseUrl,
		contextWindow: model.contextWindow ?? 128_000,
		maxTokens: model.maxTokens ?? 16_384,
		reasoning: model.reasoning,
		input: model.input,
		cost: model.cost,
	};
	if (model.reasoning && model.thinkingLevelMap) {
		entry.thinkingLevelMap = model.thinkingLevelMap;
	}
	if (model.silencesEffort) {
		entry.compat = { supportsReasoningEffort: false };
	}
	return entry;
}
