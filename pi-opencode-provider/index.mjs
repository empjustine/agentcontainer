/**
 * @fileoverview index.mjs — the pi extension entry: registers `opencode-zenf`
 * and `opencode-gof`, the two filtered opencode providers.
 *
 * Each provider is registered only when its own key env holds a value, and its
 * lineup comes from the vendor's listing read WITH that key — the listing's
 * filtered view is the models the key may call, which is the point of the
 * folder. The builtin `opencode` / `opencode-go` providers stay untouched:
 * `pi-coding-agent-provider` keeps retargeting them with a base URL and no
 * catalog (docs/d235), and a filtered lineup must not replace a builtin one.
 *
 * This file, sources.mjs, merge.mjs and package.json ARE the pi package
 * (docs/d096's folder contract): `pi install ./pi-opencode-provider -l`, a copy
 * into `~/.pi/agent/extensions/pi-opencode-provider/`, or
 * `pi -e ./pi-opencode-provider/index.mjs`. No subfolder, no copy step.
 *
 * Network access rides the environment's forward proxy (`NODE_USE_ENV_PROXY=1`
 * plus the forwarded `HTTP(S)_PROXY`, docs/d074) — no route or relay handling
 * lives here.
 *
 * Deliberately absent: a `models` list (docs/d190), OAuth, quota UI, a stream
 * wrapper, and any request-shaping compat flag beyond
 * `supportsReasoningEffort: false` where a reasoning row has no mappable
 * ladder (docs/d280).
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
 * host, not something this folder may name (pnpm's isolated node_modules would
 * not resolve it), and a derived type cannot drift from the slot.
 * @typedef {Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]} RefreshModelsContext
 */

import { shapeListing, toExtensionModel } from "./merge.mjs";
import {
	baseUrl,
	fetchListing,
	persistLineup,
	storedLineup,
	storeIsFresh,
	storeMatches,
	surfacesFromEnv,
} from "./sources.mjs";

/**
 * The lineup for this refresh phase.
 *
 * Three ordered answers (docs/d190's amendment): pi's cache-only phase
 * (`allowNetwork: false`) gets the catalog the last verified read persisted, so
 * a process pi has not allowed onto the network still offers a lineup; a stored
 * catalog inside this folder's TTL answers `undefined` because that phase
 * already published it; and a read that succeeds is persisted before it is
 * returned.
 *
 * An unreadable source is a FAILURE, not an empty lineup: the keyed listing is
 * this folder's only source, so pi is told which provider broke and the model
 * selector renders "Could not refresh <provider>; showing cached models."
 * (ModelsRefreshResult.errors) instead of silently keeping a list the vendor
 * may have stopped serving (docs/d190).
 * @param {import("./sources.mjs").ResolvedSurface} surface
 * @param {RefreshModelsContext} context
 * @returns {Promise<ProviderModelConfig[]|undefined>}
 */
async function refresh(surface, context) {
	context.signal.throwIfAborted();
	const stored = context.stored;
	if (context.allowNetwork === false) {
		return storedLineup(stored, surface);
	}
	if (stored && storeMatches(stored, surface) && storeIsFresh(stored.checkedAt ?? 0)) {
		return;
	}
	/** @type {ProviderModelConfig[]} */
	let models;
	try {
		const rows = await fetchListing({ surface, signal: context.signal });
		models = shapeListing(rows, surface).map(toExtensionModel);
	} catch (err) {
		if (context.signal.aborted) {
			throw err;
		}
		throw new Error(
			`${surface.providerId}: source unreadable (${
				err instanceof Error ? err.message : String(err)
			}) — nothing to publish (docs/d190)`,
			{ cause: err },
		);
	}
	await persistLineup(context, models, surface);
	return models;
}

/**
 * @param {ExtensionAPI} pi
 * @param {import("./sources.mjs").ResolvedSurface} surface
 * @returns {void}
 */
function register(pi, surface) {
	// The host types `refreshModels` as resolving a list; `undefined` is the
	// documented "that phase has nothing to publish" answer (pi-ai's
	// `Models.refresh` reads it that way), so this cast states the contract the
	// signature leaves out.
	const refreshModels = /** @type {NonNullable<ProviderConfig["refreshModels"]>} */ (
		/** @type {unknown} */ ((/** @type {RefreshModelsContext} */ context) =>
			refresh(surface, context))
	);
	pi.registerProvider(surface.providerId, {
		name: surface.label,
		baseUrl: baseUrl(surface),
		api: "openai-completions",
		// pi's `$NAME` reference syntax: read at request time, so no secret is
		// ever written to disk.
		apiKey: `$${surface.apiKeyEnv}`,
		// The inference endpoints authenticate with Authorization: Bearer.
		authHeader: true,
		// No `models` list on purpose (docs/d190): every row states its own
		// `api`/`baseUrl` for the surface the vendor serves it on, and the list
		// this refresh returns is the only lineup.
		refreshModels,
	});
}

/**
 * @param {ExtensionAPI} pi
 * @returns {void}
 */
export default function piOpencode(pi) {
	// The environment as it stands at load: a reload after an operator sets a key
	// registers the provider without a fresh process (docs/d235's table rule).
	for (const surface of surfacesFromEnv()) {
		if (process.env[surface.apiKeyEnv]?.trim()) {
			register(pi, surface);
		}
	}
}
