/**
 * @fileoverview index.mjs — the pi extension entry: FOUR registrations for one
 * vendor, rebuilt from the provider's own `/v1/models` listing at every
 * refresh.
 *
 * `neuralwatt-flex-10`, `neuralwatt-flex-35`, `neuralwatt-flex-50` and
 * `neuralwatt-standard` serve the same models at the tiers the provider sells
 * (/guides/flex-tier#named-tiers). Each flex provider attaches its own
 * `service_tier` to every request body and publishes that tier's prices, so
 * the cost display matches the bill; the standard provider sends nothing and
 * keeps the list price. Every provider keeps the STANDARD model id, which is
 * what keeps the wire model name — and the shared server-side prefix cache —
 * unchanged across a tier switch (/guides/flex-tier#prompt-caching-and-model-names).
 *
 * Why separate registrations from one entry (docs/d100): one vendor, one key
 * env, one listing, and failure surfaces that cannot silence each other. The
 * README says which tier is the operator default.
 *
 * This file, sources.mjs, merge.mjs, compat.mjs and package.json ARE
 * the pi package (docs/d096's folder contract): `pi install ./pi-neuralwatt-provider -l`,
 * a copy into `~/.pi/agent/extensions/pi-neuralwatt-provider/`, or
 * `pi -e ./pi-neuralwatt-provider/index.mjs`. There is no subfolder and no copy step.
 *
 * Network access rides the environment's forward proxy (`NODE_USE_ENV_PROXY=1`
 * plus the forwarded `HTTP(S)_PROXY`, docs/d074), so this carries no route or
 * relay handling of its own.
 *
 * Deliberately absent: OAuth flows (API-key provider), quota/status/energy UI,
 * any request-shaping stream wrapper, and any model list on the registration —
 * a lineup here would be a claim about the provider that outlives its catalog
 * (docs/d190).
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

import { FLEX_TIERS } from "./compat.mjs";
import { shapeListing } from "./merge.mjs";
import {
	fetchListing,
	NEURALWATT_API_KEY_ENV,
	NEURALWATT_BASE_URL,
	persistLineup,
	PROVIDER_IDS,
	storedLineup,
	storeIsFresh,
	storeMatches,
} from "./sources.mjs";

/**
 * @param {string} lineupKey "standard" or a named Flex tier id
 * @returns {string} the provider id pi namespaces model ids under
 */
function providerIdFor(lineupKey) {
	const providerId = PROVIDER_IDS[lineupKey];
	if (providerId === undefined) {
		throw new Error(`unknown Neuralwatt lineup: ${lineupKey}`);
	}
	return providerId;
}

/**
 * The tier's lineup for this refresh phase.
 *
 * Three ordered answers (docs/d190's amendment): the cache-only phase returns
 * the catalog the last verified read stored, so a process pi has not allowed
 * onto the network still offers a lineup; a stored catalog inside this folder's
 * TTL returns `undefined` because that same phase already published it; and a
 * read that succeeds is persisted before it is returned.
 *
 * An unreadable source is a FAILURE, not an empty lineup (docs/d190/d192): pi
 * records the provider in `ModelsRefreshResult.errors` and the model selector
 * renders "Could not refresh <provider>; showing cached models." instead of
 * silently keeping a list the provider may have stopped serving. An empty array
 * would REPLACE the catalog with nothing, and a persisted one would survive the
 * failure.
 * @param {RefreshModelsContext} context
 * @param {string} lineupKey "standard" or a named Flex tier id
 * @returns {Promise<ProviderModelConfig[]|undefined>}
 */
async function refresh(context, lineupKey) {
	context.signal.throwIfAborted();
	const providerId = providerIdFor(lineupKey);
	const stored = context.stored;
	if (context.allowNetwork === false) {
		return storedLineup(stored, providerId);
	}
	if (stored && storeMatches(stored, providerId) && storeIsFresh(stored.checkedAt ?? 0)) {
		return;
	}
	/** @type {ProviderModelConfig[]} */
	let models;
	try {
		const lineups = shapeListing(
			await fetchListing({ signal: context.signal }),
		);
		const lineup =
			lineupKey === "standard"
				? lineups.standard
				: lineups.flex[lineupKey];
		if (lineup === undefined) {
			throw new Error(`unknown Neuralwatt lineup: ${lineupKey}`);
		}
		models = lineup;
	} catch (err) {
		if (context.signal.aborted) {
			throw err;
		}
		throw new Error(
			`${providerId}: source unreadable (${
				err instanceof Error ? err.message : String(err)
			}) — nothing to publish (docs/d190)`,
			{ cause: err },
		);
	}
	await persistLineup(context, models, providerId);
	return models;
}

/**
 * @param {ExtensionAPI} pi
 * @param {string} lineupKey "standard" or a named Flex tier id
 * @param {string} name
 * @returns {void}
 */
function register(pi, lineupKey, name) {
	pi.registerProvider(providerIdFor(lineupKey), {
		name,
		baseUrl: NEURALWATT_BASE_URL,
		api: "openai-completions",
		// pi's `$NAME` reference syntax: read from the environment at request
		// time, so no secret is ever written to disk. An unset key is NOT a
		// hidden provider: pi resolves the reference BEFORE the network refresh
		// phase, so `refresh` below never runs, the provider lands in
		// `ModelsRefreshResult.errors`, and the selector reports "Could not
		// refresh <provider>" (measured on pi 1.5.2). The sandbox run path has to
		// name the env in `coding-agent/run.mjs`'s allowlist for it to arrive.
		apiKey: `$${NEURALWATT_API_KEY_ENV}`,
		// The endpoint authenticates with Authorization: Bearer.
		authHeader: true,
		// No `models` list on purpose (docs/d190): `refreshModels` is the only
		// source, and when it cannot read one the failure is reported and
		// nothing is offered.
		refreshModels: /** @type {NonNullable<ProviderConfig["refreshModels"]>} */ (
			/** @type {unknown} */ (
				(/** @type {RefreshModelsContext} */ context) =>
					refresh(context, lineupKey)
			)
		),
	});
}

/**
 * @param {ExtensionAPI} pi
 * @returns {void}
 */
export default function piNeuralwatt(pi) {
	for (const tier of FLEX_TIERS) {
		register(pi, tier.id, `Neuralwatt Flex ${tier.id.slice("flex-".length)}`);
	}
	register(pi, "standard", "Neuralwatt Standard");
}
