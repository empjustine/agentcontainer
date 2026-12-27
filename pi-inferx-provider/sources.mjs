/**
 * @fileoverview sources.mjs — THE one data source: the provider's own public
 * catalog page, `https://model.inferx.net/catalog/endpoints`.
 *
 * Why that page and not the API's `/v1/models` (docs/d190 applied to an
 * auth-gated listing): the listing answers `401 service failure: no tenant
 * context: set a default tenant or use a tenant-restricted API key` to an
 * unauthenticated read, while the catalog page is server-rendered HTML that
 * publishes the same lineup without one. A refresh path that only works when a
 * key is present would report "could not refresh" on every host that has not
 * configured the provider yet — the state in which a user is CHOOSING a model.
 *
 * Why not models.dev, which carries an `inferx` row: that row is stale. It
 * lists `mimo-v25`, `Ornith-1.0-35B-FP8` and `Qwen3.6-27B-FP8`; the live page
 * serves `deepseek-v4.1-flash`, `glm-5.3`, `Qwen3.8-27B-FP8` and `gpt-oss-20b`
 * instead. The publisher's own page is the lineup; a third-party catalog is
 * not (docs/d191).
 *
 * Contracts:
 *   - `parseCatalog` is PURE and returns `[]` for markup it does not
 *     recognize; `fetchCatalog` is the ONLY network call and THROWS on an
 *     empty parse, so a markup change is a loud provider error rather than a
 *     silently empty selector.
 *   - No key is read or sent: the page is public. `INFERX_API_KEY` is only the
 *     `${ENV}` reference the registration carries (pi resolves it at request
 *     time).
 *   - Network access rides the environment's forward proxy (`NODE_USE_ENV_PROXY`
 *     plus the forwarded `HTTP(S)_PROXY`, docs/d074), the same path every other
 *     unit takes — this folder carries no relay or route machinery.
 */

import { createHash } from "node:crypto";

/**
 * The fact-table row this folder exists for (docs/d024): the ONE place the
 * upstream and the key env are declared here. A one-row copy rather than a
 * shared table, because a folder is a copy unit (docs/d113) and this extension
 * depends on exactly one provider.
 */
const INFERX = Object.freeze({
	/** @type {string} the provider id pi namespaces model ids under. */
	id: "inferx",
	/** @type {string} human-readable name. */
	label: "InferX",
	/** @type {string} env var holding the provider's key — carried as a
	 * `${env.*}`-style reference by the registration, never inlined. */
	apiKeyEnv: "INFERX_API_KEY",
	/** @type {string} the provider's canonical upstream (docs/d070): the
	 * OpenAI-compatible surface the fleet's fact table and estige's allowlist
	 * already key on. */
	baseUrl: "https://model.inferx.net/endpoints/v1",
	/** @type {string} docs/d064's promise for this row. */
	support: "best-effort",
});

/**
 * The catalog page's path on the SAME host as the API base. Derived against
 * the base URL's origin rather than appended to it, because the API lives
 * under a path suffix (`/endpoints/v1`) and a naive join would ask for
 * `/endpoints/v1/catalog/endpoints`; deriving it this way keeps one
 * `INFERX_BASE_URL` override moving both surfaces together.
 */
const CATALOG_PATH = "/catalog/endpoints";

/**
 * The upstream this unit uses (the base-url schema, coding-agent/DESIGN.md):
 * `<KEY>_BASE_URL` derived from the key env, absolute http(s) only, trailing
 * slashes trimmed. Unset or empty keeps the row's canonical URL. A malformed
 * value throws at load: a loud extension error beats silently using an
 * upstream the operator did not choose.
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
	return override.replace(/\/+$/, "");
}

/** @type {string} this unit's effective upstream (the row's canonical by default). */
export const INFERX_BASE_URL = /** @type {string} */ (
	baseUrlFromEnv(INFERX.apiKeyEnv, INFERX.baseUrl, process.env)
);
/** @type {string} the env var holding the key. */
export const INFERX_API_KEY_ENV = INFERX.apiKeyEnv;
/** @type {string} the provider id pi namespaces model ids under. */
export const INFERX_PROVIDER_ID = INFERX.id;

/**
 * A row of the catalog page, as far as this folder reads it. The page also
 * publishes a price per row — `—` for every row today — and a `data-provider`
 * family; neither is read. The price's unit and currency are published
 * nowhere on the page ("Input / 1M" with no currency), and a price wrong by a
 * factor of a million is worse than no price (docs/d057), so the mandatory
 * block stays zeros until the unit is.
 * @typedef {object} CatalogRow
 * @property {string} id the endpoint slug, which is the model id.
 * @property {number} [contextWindow] the page's context length, when the row
 *   carries a number
 */

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The request signal: the CALLER's cancellation composed with this folder's
 * own deadline. Both, never either — `signal ?? AbortSignal.timeout(…)` drops
 * the ceiling on every real refresh, because pi always hands a concrete signal
 * (pi-ai's RefreshModelsContext), so a revoked refresh then waits on an
 * upstream that never answers (docs/d045).
 * @param {AbortSignal} [caller] pi's signal, when the caller has one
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
 * The catalog page URL: CATALOG_PATH resolved against the API base's ORIGIN,
 * so one `INFERX_BASE_URL` override moves the two surfaces together.
 * @param {string} [baseUrl] injected by tests
 * @returns {string}
 */
export function catalogUrl(baseUrl = INFERX_BASE_URL) {
	return new URL(CATALOG_PATH, baseUrl).toString();
}

/**
 * The catalog table, from the page's HTML.
 *
 * The table is server-rendered: one `<tr>` per endpoint, a
 * `class="endpoint-slug-link"` anchor carrying the id (with a `?tenant=public`
 * query), then one `<td>` per column whose SECOND cell is the context length as
 * a bare integer. That positional read is why this is a PURE, tested function:
 * a markup change must break here, loudly, instead of half-parsing.
 * @param {string} html
 * @returns {CatalogRow[]}
 */
export function parseCatalog(html) {
	/** @type {CatalogRow[]} */
	const rows = [];
	/** A repeated slug keeps its FIRST row: one id may not appear twice in a
	 * model list (pi renders one entry per id, and a duplicate is a crash). */
	const seen = new Set();
	for (const block of String(html ?? "")
		.split(/<tr\b/i)
		.slice(1)) {
		const id =
			/class="endpoint-slug-link"[^>]*href="[^"]*\/catalog\/endpoints\/([^"?#]+)/i
				.exec(block)?.[1]
				?.trim();
		if (!id || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const context = /<td[^>]*>\s*(\d+)\s*<\/td>/i.exec(block);
		if (context?.[1] === undefined) {
			rows.push({ id });
			continue;
		}
		rows.push({ id, contextWindow: Number(context[1]) });
	}
	return rows;
}

/**
 * One catalog fetch. Returns the RAW rows; all interpretation belongs to
 * merge.mjs, so a shaping change is one place.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl] injected by tests
 * @param {string} [options.url] injected by tests
 * @returns {Promise<CatalogRow[]>}
 * @throws {Error} on a transport failure, a non-2xx answer, or a page this
 *   folder cannot read — nothing is published rather than a remembered list
 *   (docs/d190)
 */
export async function fetchCatalog({
	signal,
	fetchImpl = fetch,
	url = catalogUrl(),
} = {}) {
	const res = await fetchImpl(url, { signal: requestSignal(signal) });
	if (!res.ok) {
		throw new Error(`catalog answered ${res.status} — nothing to publish`);
	}
	const rows = parseCatalog(await res.text());
	if (rows.length === 0) {
		throw new Error("catalog carried no endpoint rows — nothing to publish");
	}
	return rows;
}

/**
 * Whether a persisted model store is still inside the refresh TTL.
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
 * A stable identity for this provider's stored catalog: provider, effective
 * base URL and the current key hash. A key or base-URL change invalidates the
 * snapshot instead of serving another endpoint/account's lineup.
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function storeFingerprint(env = process.env) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				INFERX.id,
				INFERX_BASE_URL,
				env[INFERX_API_KEY_ENV]?.trim() ?? null,
			]),
		)
		.digest("hex");
}

/**
 * Whether a persisted catalog was written for this provider configuration.
 * @param {RefreshModelsContext["stored"]} stored
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
export function storeMatches(stored, env = process.env) {
	return (
		/** @type {{fingerprint?: unknown} | undefined} */ (stored)?.fingerprint ===
		storeFingerprint(env)
	);
}

/**
 * The lineup pi stored for this provider on its last verified read, or
 * `undefined` when nothing usable is there.
 *
 * pi runs `refreshModels` twice per cycle: a cache-only phase (`allowNetwork:
 * false`) whose whole purpose is this restore, then the network phase this
 * folder's TTL gate guards (pi-ai's `Models.refresh`). The store is a file, so
 * the rows are re-narrowed to what a model list can render: a row without
 * `input` crashes pi's own `--list-models` formatter, and a row without an id
 * names nothing.
 * @param {RefreshModelsContext["stored"]} stored
 * @returns {ProviderModelConfig[]|undefined}
 */
export function storedLineup(stored) {
	if (!storeMatches(stored)) {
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
 * serve during the cache-only phase (docs/d190's amendment).
 *
 * `checkedAt` is what `storeIsFresh` gates the next read on. The cast: pi types
 * a persisted row as its own `AnyModel`, while the payload stays this folder's
 * model config — the registration owns `api` and `baseUrl`, and both are
 * env-overridable, so a snapshot that froze them would keep sending requests to
 * an upstream the operator moved away from; the fingerprint makes that snapshot
 * expire when either changes.
 * @param {RefreshModelsContext} context
 * @param {ProviderModelConfig[]} models
 * @returns {Promise<void>}
 */
export async function persistLineup(context, models) {
	await context.publish({
		persist: /** @type {PersistedCatalog} */ (
			/** @type {unknown} */ ({
				models,
				checkedAt: Date.now(),
				fingerprint: storeFingerprint(),
			})
		),
	});
}
