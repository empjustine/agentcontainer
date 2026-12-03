/**
 * @fileoverview merge.mjs — the ONE place a catalog row becomes a model record.
 * The extension is the only consumer: `refreshModels` imports this file and maps
 * the result through `toExtensionModel`, so the shape a user sees is exactly the
 * shape this file builds (one shape in, one shape out; docs/d096's folder
 * contract, applied here).
 *
 * Three absences are deliberate and are what the prior art does differently
 * (README, Prior art):
 *
 *   - NO reasoning control: the catalog page publishes no thinking vocabulary —
 *     no effort enum, no toggle, and no mention of thinking anywhere on an
 *     endpoint's page — so `reasoning: false` on every row and no
 *     `thinkingLevelMap`. A capability with nothing to map is the state d280
 *     refuses ("a control that cannot be mapped takes the capability with it"),
 *     and the prior art's family toggle is a wire claim from outside this repo
 *     that nothing here can verify.
 *   - NO price, ever: the page's price cells are `—` for every row and the
 *     column header names no currency, so the mandatory block is zeros
 *     (docs/d057). A price wrong by a factor of a million is worse than none.
 *   - NO `compat` block: the prior art asserts `supportsDeveloperRole: false`
 *     and `maxTokensField: "max_tokens"` for this vLLM surface; both are real
 *     claims about a wire this folder cannot check, and a published compat
 *     block is the publisher's statement (d280).
 *
 * The one projection difference from models.json is pi's own: `cost` is
 * OPTIONAL in a layer and MANDATORY on a registered model.
 */

/** @typedef {import("./sources.mjs").CatalogRow} CatalogRow */
/**
 * pi's registration surface, and the CHAT arm of its model union — the arm this
 * folder always emits (no `type` field; pi normalizes that to "chat"). The
 * host's own types, pinned by the folder's devDependency (docs/d107), so a
 * schema field pi changes becomes a tsc finding here.
 * @typedef {import("@earendil-works/pi-coding-agent").ProviderModelConfig} ProviderModelConfig
 * @typedef {Extract<ProviderModelConfig, {reasoning: boolean}>} ProviderChatModelConfig
 */

/**
 * One model, shaped but still schema-agnostic: everything downstream is a
 * projection of this.
 * @typedef {object} MergedModel
 * @property {string} id
 * @property {string} name display name — the page publishes none, so the id
 *   itself is the honest name
 * @property {("text"|"image")[]} input text only: the page publishes no
 *   modality, and claiming vision the gateway never stated would send image
 *   parts to a text-only endpoint
 * @property {number} [contextWindow] the context length the page publishes
 * @property {false} reasoning no source names a thinking vocabulary, so no
 *   control is published (d280)
 */

/**
 * Shape one catalog row. Returns the model record, or undefined when the row
 * carries no id.
 * @param {CatalogRow} row
 * @returns {MergedModel|undefined}
 */
export function shapeCatalogRow(row) {
	const id = row?.id;
	if (typeof id !== "string" || id.length === 0) {
		return;
	}
	const contextWindow =
		typeof row.contextWindow === "number" && Number.isFinite(row.contextWindow)
			? row.contextWindow
			: undefined;
	/** @type {MergedModel} */
	const model = { id, name: id, input: ["text"], reasoning: false };
	if (contextWindow !== undefined) {
		model.contextWindow = contextWindow;
	}
	return model;
}

/**
 * Shape a whole catalog into the model list, sorted by id (the canonical order
 * a rerun must reproduce, docs/d050).
 * @param {readonly CatalogRow[]} rows
 * @returns {MergedModel[]}
 */
export function shapeCatalog(rows) {
	/** @type {MergedModel[]} */
	const models = [];
	for (const row of rows ?? []) {
		const model = shapeCatalogRow(row);
		if (model) {
			models.push(model);
		}
	}
	return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The extension's model entry: pi's `ProviderChatModelConfig` surface.
 *
 * `cost` is MANDATORY on a registered model and `calculateCost()` dereferences
 * the block on every scored turn, so an omitted block throws instead of
 * streaming. Zeros are both the honest fill and pi's own assumption for an
 * absent block — which is why the merged record carries no `cost` of its own.
 *
 * `maxTokens` is stated (the schema default 16384) rather than inherited: the
 * shape takes the field as given, and 16384 is pi's value, not an invented
 * vendor fact — the page publishes no cap.
 * @param {MergedModel} model
 * @returns {ProviderChatModelConfig}
 */
export function toExtensionModel(model) {
	return {
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow ?? 128_000,
		maxTokens: 16_384,
		reasoning: false,
		input: model.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}
