/**
 * @fileoverview merge.mjs — the one place a published lineup entry becomes a
 * registered pi model: the extension maps the table through `shapeCatalog`
 * and `toExtensionModel`, and nothing else reads a model shape.
 *
 * Every field besides id and display name is pi's own schema default, because
 * no source publishes one for these ids (docs/d189). `cost` is the one field
 * the registration schema requires and no source supplies: a subscription
 * bills the quota, not the token, so the honest block is zero.
 *
 * Deliberately absent: alias tiers (ClinePass publishes no rotating tier ids)
 * and any reasoning claim. The ids are reasoning models, but pi has TWO states
 * and neither describes "reasons, and pi must never ask it to" (docs/d280):
 * `reasoning: true` without a map still puts pi's fabricated ladder in the
 * selector — every level sends nothing, or worse, `reasoning_effort` reaches a
 * gateway that publishes no enum. `reasoning: false` is the state that sends
 * nothing on every wired path, so the gateway's own default applies; the
 * capability is under-claimed, the wire is never wrong.
 */

import { CLINE_PASS_ID_PREFIX } from "./sources.mjs";
/** @typedef {import("./sources.mjs").LineupEntry} LineupEntry */
/**
 * pi's registration surface for one model — the host's own type, so a field
 * pi's schema changes is a tsc finding here rather than a runtime surprise in
 * the model selector (the folder's devDependency pins the version, docs/d107).
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 */

/**
 * The gateway's ONE compat fact (docs/d022, docs/d033): ClinePass rejects the
 * `developer` role pi-ai emits for reasoning models, and without this those
 * models answer 400.
 * @type {Readonly<{supportsDeveloperRole: boolean}>}
 */
export const CLINE_PASS_COMPAT = Object.freeze({
	supportsDeveloperRole: false,
});

/**
 * One published model, still schema-agnostic: the id in the billing namespace
 * and the table's display name.
 * @typedef {object} MergedModel
 * @property {string} id
 * @property {string} name
 */

/**
 * Shape the lineup into the emitted rows: drop an id outside the billing
 * namespace (docs/d040) and sort by id — the canonical order a rerun must
 * reproduce, so a table reorder never shows up as an artifact diff.
 * @param {readonly LineupEntry[]} lineup
 * @returns {MergedModel[]}
 */
export function shapeCatalog(lineup) {
	return lineup
		.filter((entry) => entry.id.startsWith(CLINE_PASS_ID_PREFIX))
		.map(({ id, name }) => ({ id, name }))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The extension projection: pi's schema requires the fields a lineup entry
 * does not carry, so they carry its documented defaults and the zero cost
 * block (docs/models-configuration.md).
 *
 * `reasoning: false` while the models do reason: pi's selector is a promise
 * that a level reaches the wire, and no source publishes the levels this
 * gateway accepts, so the honest state is the one that never sends a thinking
 * member and never offers a level that does nothing. The capability is
 * under-claimed on purpose, and the generated layer's ClinePass spec says the
 * same, so the extension and the installed layer cannot disagree (docs/d280).
 * @param {MergedModel} model
 * @returns {ProviderModelConfig}
 */
export function toExtensionModel({ id, name }) {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: CLINE_PASS_COMPAT,
	};
}
