/**
 * @fileoverview sources.mjs — THE one data source: the provider's own
 * `/v1/models` listing, plus the one-row fact table that says where it lives
 * and which key env it reads.
 *
 * Why one source (docs/d096/d057 applied here): the listing publishes the
 * lineup, prices, limits, modalities and the reasoning contract, so it is also
 * the only place any of those may come from — models.dev is not consulted
 * (d191's no-catalog rule) and no fact cache is kept.
 *
 * The route machinery never existed here. This reads the canonical upstream
 * (docs/d070) directly and relies on the environment's forward proxy
 * (`NODE_USE_ENV_PROXY=1` + the forwarded `HTTP(S)_PROXY`, docs/d074).
 *
 * Contracts:
 *   - `fetchListing` is the ONLY network call. Injectable fetch for tests; no
 *     environment variable redirects it beyond the base-url pair below.
 *   - A failure THROWS. There is no committed fallback: an unreadable source
 *     means this provider cannot say what it serves today (docs/d190).
 *   - The listing is documented public and keyless ("a missing key degrades to
 *     a shorter list rather than an error"), so the bearer is optional HERE: pi
 *     never reaches this call without the key (index.mjs), which leaves the
 *     keyless path for manual probes, and a set `NEURALWATT_API_KEY` returns the
 *     customer catalog in place of the public one. Acting on the returned
 *     `scope` is an open item, not a rule this file invents.
 *
 * Env: `NEURALWATT_API_KEY` (optional to this file, mandatory in practice — pi
 * resolves `$NEURALWATT_API_KEY` before it runs any refresh, so an unset key
 * fails the refresh instead of falling back to the public listing) and
 * `NEURALWATT_BASE_URL` (optional upstream override).
 */

import { createHash } from "node:crypto";
import { FLEX_TIERS } from "./compat.mjs";

/**
 * The fact-table row this folder exists for (docs/d024): the ONE place the
 * upstream URL and the key env are declared. A one-row literal rather than a
 * shared table, because every consumer is a copy unit of its own (docs/d113)
 * and this folder depends on exactly this row.
 *
 * No `support` tier: the fleet has no neuralwatt row, so there is no d064
 * promise to restate — this folder is a pi package, not a fleet provider.
 */
const NEURALWATT = Object.freeze({
	/** @type {string} the vendor the provider ids namespace under. */
	id: "neuralwatt",
	/** @type {string} human-readable name. */
	label: "Neuralwatt",
	/**
	 * @type {string} env var holding the real key — pi reads it for requests,
	 * and this file reads it once for the listing's optional bearer.
	 */
	apiKeyEnv: "NEURALWATT_API_KEY",
	/** @type {string} the provider's canonical upstream (docs/d070). */
	baseUrl: "https://api.neuralwatt.com/v1",
	note: "Four providers, one vendor and one key (docs/d100's registration shape): neuralwatt-flex-10, neuralwatt-flex-35 and neuralwatt-flex-50 serve the same models at the named Flex tiers, neuralwatt-standard at the standard tier. /v1/models is public and keyless; the docs' own pi page configures pi against api.neuralwatt.com/v1 with NEURALWATT_API_KEY and requires supportsDeveloperRole: false.",
});

/**
 * The provider ids pi namespaces model ids under. Symmetric on purpose: the
 * same model id appears under every tier, so switching tier keeps the wire
 * model name — and therefore the server-side prefix cache — unchanged.
 * @type {Readonly<Record<string, string>>}
 */
export const PROVIDER_IDS = Object.freeze({
	standard: `${NEURALWATT.id}-standard`,
	...Object.fromEntries(
		FLEX_TIERS.map((tier) => [tier.id, `${NEURALWATT.id}-${tier.id}`]),
	),
});

/**
 * The upstream this unit uses: `<KEY>_BASE_URL` derived from the key env the
 * way Azure OpenAI spells the pair, absolute http(s) only, trailing slashes
 * trimmed. Unset or empty keeps the row's canonical URL. A malformed value
 * throws at load: a loud extension error beats silently using an upstream the
 * operator did not choose.
 * @param {string} apiKeyEnv
 * @param {string|undefined} canonical
 * @param {Record<string, string|undefined>} env
 * @returns {string|undefined}
 */
export function baseUrlFromEnv(apiKeyEnv, canonical, env) {
	const name = apiKeyEnv.endsWith("_API_KEY")
		? `${apiKeyEnv.slice(0, -"_API_KEY".length)}_BASE_URL`
		: null;
	const override = name === null ? undefined : env[name]?.trim();
	if (!override) {
		return canonical;
	}
	let protocol;
	try {
		protocol = new URL(override).protocol;
	} catch {
		protocol = "";
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`${name} is not an absolute http(s) URL: ${override}`);
	}
	return override.replace(/\/+$/u, "");
}

/** @type {string} this unit's effective upstream (the row's canonical by default). */
export const NEURALWATT_BASE_URL = /** @type {string} */ (
	baseUrlFromEnv(NEURALWATT.apiKeyEnv, NEURALWATT.baseUrl, process.env)
);
/** @type {string} the env var holding the real key. */
export const NEURALWATT_API_KEY_ENV = NEURALWATT.apiKeyEnv;

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The request signal: the CALLER's cancellation composed with this folder's
 * deadline. Both, never either — pi always hands a concrete signal, so
 * `signal ?? timeout` would silently drop the ceiling (docs/d045).
 * @param {AbortSignal} [caller]
 * @returns {AbortSignal}
 */
function requestSignal(caller) {
	return caller
		? AbortSignal.any([caller, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

// A long cache held a stale lineup across a config regeneration, so the gate
// expires inside one work session instead.
const MODEL_STORE_TTL_MS = 30 * 60 * 1000;

/**
 * One listing row, as far as this folder reads it. Everything is optional but
 * `id`: a published field can disappear without the register failing, and the
 * shaping degrades field by field (merge.mjs decides what an absent field
 * means).
 *
 * @typedef {object} ListingPricing
 * @property {number|null} [input_per_million]
 * @property {number|null} [output_per_million]
 * @property {number|null} [cached_input_per_million]
 * @property {boolean} [pricing_tbd]
 * @property {"standard"|"flex"} [service_tier]
 * @property {number|null} [flex_discount_multiplier]
 *
 * @typedef {object} ListingCapabilities
 * @property {boolean} [vision]
 * @property {boolean} [reasoning]
 * @property {boolean} [reasoning_effort]
 * @property {boolean} [developer_role]
 * @property {string} [task]
 *
 * @typedef {object} ListingReasoning
 * @property {boolean} [mandatory]
 * @property {string[]} [supported_efforts]
 * @property {string[]} [accepted_efforts]
 * @property {Record<string, string>} [effort_aliases]
 *
 * @typedef {object} ListingLimits
 * @property {number|null} [max_context_length]
 * @property {number|null} [max_output_tokens]
 * @property {number|null} [max_images]
 * @property {number|null} [max_images_total]
 *
 * @typedef {object} ListingMetadata
 * @property {string} [display_name]
 * @property {string|null} [huggingface_id]
 * @property {boolean} [deprecated]
 * @property {ListingPricing} [pricing]
 * @property {ListingCapabilities} [capabilities]
 * @property {ListingReasoning|null} [reasoning]
 * @property {ListingLimits} [limits]
 *
 * @typedef {object} ListingRow
 * @property {string} id
 * @property {number} [max_model_len]
 * @property {{ input_modalities?: string[] }} [architecture]
 * @property {ListingMetadata} [metadata]
 */

/**
 * The listing URL — canonical upstream plus the path the OpenAI surface is
 * served under, derived in ONE place.
 * @returns {string}
 */
export function listingUrl() {
	return `${NEURALWATT_BASE_URL}/models`;
}

/**
 * One listing fetch, returning the RAW rows: interpretation belongs to
 * merge.mjs, so a parse change is a shaping change in one place.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl] injected by tests
 * @param {string} [options.url] injected by tests
 * @returns {Promise<ListingRow[]>}
 * @throws {Error} on a transport failure, a non-2xx answer, or a payload with
 *   no usable rows — the caller has nothing to publish (docs/d190)
 */
export async function fetchListing({
	signal,
	fetchImpl = fetch,
	url = listingUrl(),
} = {}) {
	const key = process.env[NEURALWATT.apiKeyEnv]?.trim();
	const headers = key ? { Authorization: `Bearer ${key}` } : undefined;
	const res = await fetchImpl(url, {
		...(headers ? { headers } : {}),
		signal: requestSignal(signal),
	});
	if (!res.ok) {
		throw new Error(
			`model listing answered ${res.status} — nothing to publish`,
		);
	}
	const payload = /** @type {unknown} */ (await res.json());
	const payloadRows = Array.isArray(payload)
		? payload
		: Array.isArray(/** @type {{data?: unknown}} */ (payload)?.data)
			? /** @type {unknown[]} */ (
					/** @type {{data?: unknown}} */ (payload).data
				)
			: [];
	/** @type {ListingRow[]} */
	const kept = [];
	for (const row of payloadRows) {
		const candidate = /** @type {{id?: unknown}} */ (row);
		if (typeof candidate?.id !== "string") {
			continue;
		}
		kept.push(/** @type {ListingRow} */ (candidate));
	}
	if (kept.length === 0) {
		throw new Error("model listing carried no usable rows");
	}
	return kept;
}

/**
 * Whether a persisted model store is still inside the refresh TTL — the gate
 * that keeps a model-selector open from re-fetching, not a remembered lineup
 * (docs/d190: nothing is registered or committed, and an unreadable source
 * still throws).
 * @param {number} checkedAt epoch ms of the stored catalog
 * @returns {boolean}
 */
export function storeIsFresh(checkedAt) {
	return Date.now() - checkedAt < MODEL_STORE_TTL_MS;
}

/**
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 * @typedef {Parameters<NonNullable<import("@earendil-works/pi-coding-agent").ProviderConfig["refreshModels"]>>[0]} RefreshModelsContext
 * @typedef {NonNullable<Parameters<RefreshModelsContext["publish"]>[0]["persist"]>} PersistedCatalog
 */

/**
 * A stable identity for one tier's stored catalog: provider id, effective base
 * URL and the current key hash. A key or base-URL change invalidates the
 * snapshot instead of serving another endpoint/account's lineup.
 * @param {string} providerId
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function storeFingerprint(providerId, env = process.env) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				providerId,
				NEURALWATT_BASE_URL,
				env[NEURALWATT_API_KEY_ENV]?.trim() ?? null,
			]),
		)
		.digest("hex");
}

/**
 * Whether a persisted catalog was written for this provider configuration.
 * @param {RefreshModelsContext["stored"]} stored
 * @param {string} providerId
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
export function storeMatches(stored, providerId, env = process.env) {
	return (
		/** @type {{fingerprint?: unknown} | undefined} */ (stored)?.fingerprint ===
		storeFingerprint(providerId, env)
	);
}

/**
 * The lineup pi stored for this provider on its last verified read, or
 * `undefined` when nothing usable is there.
 *
 * pi runs `refreshModels` twice per cycle: a cache-only phase (`allowNetwork:
 * false`) whose whole purpose is this restore, then the network phase this
 * folder's TTL gate guards (pi-ai's `Models.refresh` — the phase order is why
 * nothing needs re-publishing on the TTL path). The store is a file, so the
 * rows are re-narrowed to what a model list can render: a row without `input`
 * crashes pi's own `--list-models` formatter, and a row without an id names
 * nothing.
 * @param {RefreshModelsContext["stored"]} stored
 * @param {string} providerId
 * @returns {ProviderModelConfig[]|undefined}
 */
export function storedLineup(stored, providerId) {
	if (!storeMatches(stored, providerId)) {
		return;
	}
	const rows = stored?.models;
	if (!Array.isArray(rows)) {
		return;
	}
	const kept = rows.filter(
		(row) => typeof row?.id === "string" && Array.isArray(row.input),
	);
	return kept.length > 0
		? /** @type {ProviderModelConfig[]} */ (/** @type {unknown} */ (kept))
		: undefined;
}

/**
 * Store this provider's verified lineup so the next process has something to
 * serve during the cache-only phase (the d190 amendment).
 *
 * `checkedAt` is what `storeIsFresh` gates the next read on. The cast: pi types
 * a persisted row as its own `AnyModel`, while the payload stays this folder's
 * model config — the registration owns `api` and `baseUrl`, and both are
 * env-overridable, so a snapshot that froze them would keep sending requests to
 * an upstream the operator moved away from; the fingerprint makes that snapshot
 * expire when either changes.
 * @param {RefreshModelsContext} context
 * @param {ProviderModelConfig[]} models
 * @param {string} providerId
 * @returns {Promise<void>}
 */
export async function persistLineup(context, models, providerId) {
	await context.publish({
		persist: /** @type {PersistedCatalog} */ (
			/** @type {unknown} */ ({
				models,
				checkedAt: Date.now(),
				fingerprint: storeFingerprint(providerId),
			})
		),
	});
}
