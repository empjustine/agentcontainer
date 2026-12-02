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
 * and a thinking-level map. The two are separate claims (docs/d280): these ids
 * are REASONING models — the lineup's own ids and the upstream catalogs say so
 * — while no source publishes the levels ClinePass would accept, so
 * `reasoning: true` carries the capability and NO map carries no control. pi
 * then sends no thinking member at all; inventing a ladder here would put level
 * strings on a wire nobody documented.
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
 * `reasoning: true` while nothing here knows the effort enum, because the two
 * are different claims: a gateway serving GLM-5.2, DeepSeek V4.1, Kimi K3 and
 * Claude serves models that emit thinking tokens, and `reasoning: false` would
 * say none of them ever does. Without a `thinkingLevelMap` pi sends no
 * thinking parameter at all, so the gateway's own default applies — capability
 * from evidence, control only from a source (docs/d280, docs/d057).
 * @param {MergedModel} model
 * @returns {ProviderModelConfig}
 */
export function toExtensionModel({ id, name }) {
	return {
		id,
		name,
		reasoning: true,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: CLINE_PASS_COMPAT,
	};
}
