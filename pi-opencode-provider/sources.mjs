/**
 * @fileoverview sources.mjs — THE one data source: opencode's own inference
 * listings, read with the operator's key.
 *
 * Why the listings and nothing else (docs/d096's single-fetch shape, docs/d190's
 * no-remembered-lineup rule): with a key sent, each listing IS the filtered
 * view — the models that key may call — which is the whole reason this folder
 * exists next to pi-coding-agent-provider, whose registrations carry a base URL
 * and no catalog (docs/d235).
 *
 * Two surfaces, one vendor family, two key envs here rather than the one env
 * pi's builtin pair shares: these providers are separate accounts in practice
 * (a subscription on opencode-go, credits on zen), and a single env would
 * register a provider whose key the other account's operator never set.
 *
 * Contracts:
 *   - `fetchListing` is the ONLY network call, with an injectable `fetch` and
 *     an injectable URL for tests. No env var redirects it.
 *   - A failure THROWS: a non-2xx answer, a payload with no usable row, or a
 *     transport error. Nothing is remembered behind it (docs/d190).
 *   - An empty-but-200 answer is a FAILURE too: an invalid key answers 200 with
 *     an empty `data` list, and "the provider has no models for you" must reach
 *     pi as a failed refresh, not as a healthy provider with a quiet catalog.
 *
 * Env: `OPENCODE_ZEN_API_KEY`, `OPENCODE_GO_API_KEY` (presence decides whether
 * a provider is registered) and `OPENCODE_ZEN_BASE_URL`,
 * `OPENCODE_GO_BASE_URL` (the origin override, see `originFromEnv`).
 */

import { createHash } from "node:crypto";

/**
 * The canonical origin every opencode surface hangs off. One constant rather
 * than four URLs: the override below replaces this prefix, so a proxy catches
 * the listing and all four surfaces without a per-surface env var.
 * @type {string}
 */
const OPENCODE_ORIGIN = "https://opencode.ai";

/**
 * One row per provider this folder registers. `listingPath` is the surface's
 * own catalog path — the value the vendor answers 200 on without a key and the
 * filtered view on with one.
 * @typedef {object} Surface
 * @property {string} providerId the id pi namespaces the models under
 * @property {string} label the name `/model` renders
 * @property {string} apiKeyEnv the key env (its presence decides registration)
 * @property {string} baseUrlEnv the origin-override env
 * @property {string} listingPath the listing path under the canonical origin
 * @property {string} basePath the openai-compatible base every entry falls back to
 */

/**
 * The upward override rule: `<KEY>_BASE_URL` replaces the canonical origin as a
 * PREFIX, so the paths the vendor serves (`/inference/openai/v1`,
 * `/inference/anthropic/v1`, `/inference/google/v1beta`, …) keep their shape
 * behind a proxy. A base the paths were appended to instead would only move the
 * OpenAI surface and leave the Messages and Responses rows pointing at
 * opencode.ai — three of the four surfaces silently escaping the proxy.
 *
 * A value that is not an absolute http(s) URL throws at load: a loud module
 * error beats quietly using the upstream the operator did not choose.
 * @param {string} baseUrlEnv
 * @param {Record<string,string|undefined>} env
 * @returns {string} the origin to use, canonical when unset or empty
 */
export function originFromEnv(baseUrlEnv, env) {
	const override = env[baseUrlEnv]?.trim();
	if (!override) {
		return OPENCODE_ORIGIN;
	}
	let protocol;
	try {
		protocol = new URL(override).protocol;
	} catch {
		protocol = "";
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`${baseUrlEnv} is not an absolute http(s) URL: ${override}`);
	}
	return override.replace(/\/+$/, "");
}

/**
 * One surface with its origin already resolved against the environment.
 * @typedef {Surface & {origin: string}} ResolvedSurface
 */

/**
 * The two providers, resolved against the environment as it stands at load.
 * Both entries live in this table so a provider is one row, and adding a third
 * opencode surface is one row — never a second `registerProvider` shape.
 * @param {Record<string,string|undefined>} [env]
 * @returns {ResolvedSurface[]}
 */
export function surfacesFromEnv(env = process.env) {
	/** @type {Surface[]} */
	const rows = [
		{
			providerId: "opencode-zenf",
			label: "OpenCode Zen (filtered)",
			apiKeyEnv: "OPENCODE_ZEN_API_KEY",
			baseUrlEnv: "OPENCODE_ZEN_BASE_URL",
			listingPath: "/inference/v1/models",
			basePath: "/inference/openai/v1",
		},
		{
			providerId: "opencode-gof",
			label: "OpenCode Go (filtered)",
			apiKeyEnv: "OPENCODE_GO_API_KEY",
			baseUrlEnv: "OPENCODE_GO_BASE_URL",
			listingPath: "/inference/go/v1/models",
			basePath: "/inference/go/openai/v1",
		},
	];
	return rows.map((row) => ({
		...row,
		origin: originFromEnv(row.baseUrlEnv, env),
	}));
}

/**
 * The listing URL for one surface under its resolved origin.
 * @param {ResolvedSurface} surface
 * @returns {string}
 */
export function listingUrl(surface) {
	return `${surface.origin}${surface.listingPath}`;
}

/**
 * The openai-compatible base for one surface under its resolved origin — the
 * value the provider registration carries and every chat-completions row
 * repeats explicitly.
 * @param {ResolvedSurface} surface
 * @returns {string}
 */
export function baseUrl(surface) {
	return `${surface.origin}${surface.basePath}`;
}

/**
 * Rewrite a listing's own base URL onto the resolved origin, so the origin
 * override moves the Messages and Responses rows too. A row whose `base_url`
 * does not sit on the canonical origin is returned unchanged: the vendor
 * served it from somewhere else, and rewriting a URL this folder does not
 * understand is worse than leaving it where the vendor put it.
 * @param {string} rowBaseUrl
 * @param {ResolvedSurface} surface
 * @returns {string}
 */
export function onOrigin(rowBaseUrl, surface) {
	return rowBaseUrl.startsWith(OPENCODE_ORIGIN)
		? `${surface.origin}${rowBaseUrl.slice(OPENCODE_ORIGIN.length)}`
		: rowBaseUrl;
}

/** @typedef {object} Row
 * @property {string} id
 * @property {string} [name]
 * @property {string} [type] one of chat, decision, embedding, image, realtime,
 *   transcription, video
 * @property {{context?: number, input?: number, output?: number}} [limit]
 * @property {{text?: {input?: {price?: number, cache?: {read?: number, write?: number|Record<string,number>}, overrides?: unknown[]}, output?: {price?: number, overrides?: unknown[]}}, multipliers?: unknown[]}} [cost]
 * @property {{input?: string[], output?: string[]}} [modalities]
 * @property {{reasoning?: {supported?: boolean, effort?: string[], toggle?: boolean}, tools?: {supported?: boolean}}} [capabilities]
 * @property {Record<string, {base_url?: string, sdk?: {aisdk?: string}, compatibility?: {reasoning_field?: string}}>} [api]
 * @property {string} [recommended_api]
 */

const REQUEST_TIMEOUT_MS = 15_000;
// A long cache held a stale lineup across a config regeneration, so the gate
// expires inside one work session instead.
const MODEL_STORE_TTL_MS = 30 * 60 * 1000;

/**
 * The request signal: the caller's cancellation composed with this folder's own
 * deadline. Both, never either — pi always hands a concrete signal, so
 * `signal ?? AbortSignal.timeout(…)` silently dropped the ceiling and a revoked
 * refresh waited on an upstream that never answers (docs/d045).
 * @param {AbortSignal} [caller]
 * @returns {AbortSignal}
 */
function requestSignal(caller) {
	return caller
		? AbortSignal.any([caller, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

/**
 * One listing read. Returns the RAW rows; every interpretation lives in
 * merge.mjs, so a parse change is a shaping change in one place.
 * @param {object} options
 * @param {ResolvedSurface} options.surface
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl] injected by tests
 * @param {string} [options.url] injected by tests
 * @param {Record<string,string|undefined>} [options.env] injected by tests
 * @returns {Promise<Row[]>}
 * @throws {Error} on a transport failure, a non-2xx answer, or a payload with
 *   no usable rows
 */
export async function fetchListing({
	surface,
	signal,
	fetchImpl = fetch,
	url = listingUrl(surface),
	env = process.env,
}) {
	const key = env[surface.apiKeyEnv]?.trim();
	if (!key) {
		// Unreachable through the entry, which registers the provider only when
		// the key exists — but the read is exported and a call without a key would
		// get the UNFILTERED catalog (200, 111 rows), which is the opposite of
		// what this provider means.
		throw new Error(`${surface.apiKeyEnv} is unset — nothing to filter`);
	}
	const res = await fetchImpl(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: requestSignal(signal),
	});
	if (!res.ok) {
		throw new Error(`${surface.providerId}: model listing answered ${res.status}`);
	}
	const payload = /** @type {unknown} */ (await res.json());
	const rows = /** @type {{data?: unknown}} */ (payload)?.data;
	if (!Array.isArray(rows)) {
		throw new Error(`${surface.providerId}: listing carried no data array`);
	}
	/** @type {Row[]} */
	const kept = [];
	for (const row of /** @type {{id?: unknown}[]} */ (rows)) {
		if (typeof row?.id === "string") {
			kept.push(/** @type {Row} */ (row));
		}
	}
	if (kept.length === 0) {
		throw new Error(
			`${surface.providerId}: listing carried no usable rows — the key may not be accepted`,
		);
	}
	return kept;
}

/**
 * Whether a persisted store is still inside this folder's refresh TTL.
 *
 * The window stays short on purpose: the lineup is key-scoped and the store
 * does not record which key produced it, so a rotated or swapped key would
 * otherwise keep answering with the previous key's rows for the whole window.
 * @param {number} checkedAt epoch ms of the stored catalog
 * @returns {boolean}
 */
export function storeIsFresh(checkedAt) {
	return Date.now() - checkedAt < MODEL_STORE_TTL_MS;
}

/** @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig */
/** @typedef {Parameters<NonNullable<import("@earendil-works/pi-coding-agent").ProviderConfig["refreshModels"]>>[0]} RefreshModelsContext */
/** @typedef {NonNullable<Parameters<RefreshModelsContext["publish"]>[0]["persist"]>} PersistedCatalog */

/**
 * A stable identity for this surface's stored catalog: provider id, resolved
 * origin and the current key hash. A key or origin change invalidates the
 * snapshot instead of serving another endpoint/account's models (including
 * the stale per-model `baseUrl`s the listing shaped).
 * @param {ResolvedSurface} surface
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function storeFingerprint(surface, env = process.env) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				surface.providerId,
				surface.origin,
				env[surface.apiKeyEnv]?.trim() ?? null,
			]),
		)
		.digest("hex");
}

/**
 * Whether a persisted catalog was written for this surface configuration.
 * @param {RefreshModelsContext["stored"]} stored
 * @param {ResolvedSurface} surface
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
export function storeMatches(stored, surface, env = process.env) {
	return (
		/** @type {{fingerprint?: unknown} | undefined} */ (stored)?.fingerprint ===
		storeFingerprint(surface, env)
	);
}

/**
 * The lineup pi stored for this provider on its last verified read, or
 * `undefined` when nothing usable is there.
 *
 * pi runs `refreshModels` twice per cycle: a cache-only phase
 * (`allowNetwork: false`) whose whole purpose is this restore, then the network
 * phase the TTL gate guards (pi-ai's `Models.refresh`). The store is a file, so
 * the rows are re-narrowed to what a model list can render: a row without
 * `input` crashes pi's `--list-models` formatter, and a row without an id names
 * nothing.
 * @param {RefreshModelsContext["stored"]} stored
 * @param {ResolvedSurface} surface
 * @returns {ProviderModelConfig[]|undefined}
 */
export function storedLineup(stored, surface) {
	if (!storeMatches(stored, surface)) {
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
 * serve during the cache-only phase.
 *
 * `checkedAt` is what `storeIsFresh` gates the next read on. The cast: pi types
 * a persisted row as its own `AnyModel`, while the payload stays this folder's
 * model config — the registration owns `api` and `baseUrl`, both
 * env-overridable, so a snapshot that froze them would keep requests on an
 * upstream the operator moved away from; the fingerprint makes that snapshot
 * expire when either changes.
 * @param {RefreshModelsContext} context
 * @param {ProviderModelConfig[]} models
 * @param {ResolvedSurface} surface
 * @returns {Promise<void>}
 */
export async function persistLineup(context, models, surface) {
	await context.publish({
		persist: /** @type {PersistedCatalog} */ (
			/** @type {unknown} */ ({
				models,
				checkedAt: Date.now(),
				fingerprint: storeFingerprint(surface),
			})
		),
	});
}
