/**
 * @fileoverview index.mjs — the pi extension entry: registers the InferX
 * provider (its OpenAI-compatible gateway at the fact table's canonical
 * upstream) with pi, rebuilt at refresh time from the provider's own public
 * catalog page — the only lineup source this folder has.
 *
 * This file, sources.mjs, merge.mjs and package.json ARE the pi package
 * (docs/d096's folder contract, applied here): `pi install
 * ./pi-inferx-provider -l`, a copy into
 * `~/.pi/agent/extensions/pi-inferx-provider/`, or
 * `pi -e ./pi-inferx-provider/index.mjs`. There is no subfolder and no copy
 * step — the folder is the unit.
 *
 * Network access rides the environment's forward proxy (`NODE_USE_ENV_PROXY=1`
 * plus the forwarded `HTTP(S)_PROXY`, docs/d074), the same path the other units
 * take, so this carries no route or relay handling of its own.
 *
 * Deliberately absent: OAuth flows (API-key provider), quota/status UI, a model
 * cache inside the extension (pi persists the verified read), a static seeded
 * lineup (docs/d190), any request-shaping stream wrapper (pi-ai's own retry
 * provider covers it) and any compat flag — a flag enabled on someone else's
 * word changes what pi SENDS, a wire-level claim this folder cannot check.
 */

/**
 * The host's extension surface. A devDependency pins the version whose types
 * are checked here (docs/d107); the runtime instance is the host's own, and the
 * peerDep range states that contract in package.json.
 * @typedef {import("@earendil-works/pi-coding-agent").ExtensionAPI} ExtensionAPI
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderConfig} ProviderConfig
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 */

/**
 * What pi hands `refreshModels`, DERIVED from the registration slot rather than
 * imported from `@earendil-works/pi-ai`: pi-ai is a transitive dependency of the
 * host, not something this folder may name, and a derived type cannot drift
 * from the slot.
 * @typedef {Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]} RefreshModelsContext
 */

import { shapeCatalog, toExtensionModel } from "./merge.mjs";
import {
	fetchCatalog,
	INFERX_API_KEY_ENV,
	INFERX_BASE_URL,
	INFERX_PROVIDER_ID,
	persistLineup,
	storedLineup,
	storeIsFresh,
	storeMatches,
} from "./sources.mjs";

/**
 * The lineup for this refresh phase.
 *
 * Three ordered answers (the d190 amendment): pi's cache-only phase
 * (`allowNetwork: false`) gets the catalog the last verified read persisted, so
 * a process pi has not allowed onto the network still offers a lineup; a stored
 * catalog inside this folder's TTL answers `undefined` because that phase
 * already published it; and a read that succeeds is persisted before it is
 * returned.
 *
 * An unreadable source is a FAILURE, not an empty lineup: the catalog page is
 * this folder's only source, so pi is told which provider broke and the model
 * selector renders "Could not refresh <provider>; showing cached models."
 * (ModelsRefreshResult.errors) instead of silently keeping a list InferX may
 * have retired (docs/d190).
 * @param {RefreshModelsContext} context
 * @returns {Promise<ProviderModelConfig[]|undefined>}
 */
async function refresh(context) {
	context.signal.throwIfAborted();
	const stored = context.stored;
	if (context.allowNetwork === false) {
		return storedLineup(stored);
	}
	if (stored && storeMatches(stored) && storeIsFresh(stored.checkedAt ?? 0)) {
		return;
	}
	/** @type {ProviderModelConfig[]} */
	let models;
	try {
		models = shapeCatalog(await fetchCatalog({ signal: context.signal })).map(
			toExtensionModel,
		);
	} catch (err) {
		if (context.signal.aborted) {
			throw err;
		}
		throw new Error(
			`${INFERX_PROVIDER_ID}: source unreadable (${
				err instanceof Error ? err.message : String(err)
			}) — nothing to publish (docs/d190)`,
			{ cause: err },
		);
	}
	await persistLineup(context, models);
	return models;
}

/**
 * @param {ExtensionAPI} pi
 * @returns {void}
 */
export default function piInferx(pi) {
	pi.registerProvider(INFERX_PROVIDER_ID, {
		name: "InferX",
		baseUrl: INFERX_BASE_URL,
		api: "openai-completions",
		// pi's `$NAME` reference syntax: read from the environment at request
		// time, so no secret is ever written to disk. An unset key leaves the
		// provider unconfigured (pi hides its models from /model) — which is why
		// the LINEUP comes from a public page rather than the auth-gated
		// `/v1/models`: choosing a model is exactly what an unconfigured host
		// cannot do if the refresh needs a key.
		apiKey: `$${INFERX_API_KEY_ENV}`,
		// The endpoint authenticates with Authorization: Bearer rather than an
		// x-api-key header.
		authHeader: true,
		// No `models` list on purpose (docs/d190): a list here is a lineup the
		// provider may have stopped serving, and pi would keep publishing it.
		// `refreshModels` is the only source; when it cannot read one the failure
		// is reported and nothing is offered.
		refreshModels: /** @type {NonNullable<ProviderConfig["refreshModels"]>} */ (
			/** @type {unknown} */ (refresh)
		),
	});
}
