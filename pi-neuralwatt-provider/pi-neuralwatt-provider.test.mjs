/**
 * @fileoverview pi-neuralwatt-provider.test.mjs — the folder's rules, pinned.
 *
 * Everything here works on plain records or injects its own fetch, so the suite
 * needs no network and no key. The assertions pin RULES (which rows survive,
 * what a null limit becomes, how an alias resolves, what the body carries),
 * never today's lineup: a lineup assertion would fail on every provider rotation
 * and teach nothing.
 *
 * Run: node --test   (from this folder — discovers *.test.mjs)
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
	isChatRow,
	isFlexRow,
	resolveMaxTokens,
	shapeListing,
	thinkingLevelMapFor,
	toInput,
} = await import("./merge.mjs");
const {
	baseUrlFromEnv,
	fetchListing,
	listingUrl,
	NEURALWATT_API_KEY_ENV,
	NEURALWATT_BASE_URL,
	PROVIDER_IDS,
	storeFingerprint,
	storeIsFresh,
} = await import("./sources.mjs");
const {
	CHAT_COMPAT,
	FLEX_TIERS,
	THINKING_KWARGS,
	thinkingKwargsFor,
	thinkingTokenBudgetFieldFor,
} = await import("./compat.mjs");

// The fact-table row lives in ../sources.mjs (one row per folder, docs/d113).
// These literals are the independent copy every consumer is pinned against, so a
// base-url, key-env or provider-id edit there cannot pass silently
// (docs/d024/d070).
/**
 * The two shaping entry points, typed loosely on purpose: the assertions below
 * read through the host's model/compat union, and the project is about
 * behaviour, not about re-proving pi's schema inside every test.
 * @type {any}
 */
const lineups = (/** @type {any} */ rows) => shapeListing(rows);
/** @type {any} */
const levels = (/** @type {any} */ block) => thinkingLevelMapFor(block);

const FACT_BASE_URL = "https://api.neuralwatt.com/v1";
const FACT_API_KEY_ENV = "NEURALWATT_API_KEY";
const FACT_PROVIDER_IDS = {
	standard: "neuralwatt-standard",
	"flex-10": "neuralwatt-flex-10",
	"flex-35": "neuralwatt-flex-35",
	"flex-50": "neuralwatt-flex-50",
};

/**
 * One listing row with the shapes the provider actually publishes, every field
 * overridable so a test names only its own concern.
 * @param {string} id
 * @param {any} [over]
 * @returns {any}
 */
const row = (id, over = {}) => {
	const maxModelLen = over.max_model_len ?? 262_128;
	return {
		id,
		max_model_len: maxModelLen,
		architecture: {
			input_modalities: over.input_modalities ?? ["text"],
		},
		metadata: {
			display_name: over.display_name ?? id,
			huggingface_id: over.huggingface_id ?? null,
			deprecated: over.deprecated ?? false,
			pricing: {
				input_per_million: 1,
				output_per_million: 2,
				cached_input_per_million: 0.1,
				...over.pricing,
			},
			capabilities: {
				vision: false,
				reasoning: false,
				reasoning_effort: false,
				developer_role: false,
				...over.capabilities,
			},
			reasoning: over.reasoning ?? null,
			limits: {
				max_context_length: maxModelLen,
				max_output_tokens: null,
				max_images: null,
				max_images_total: null,
				...over.limits,
			},
		},
	};
};

/**
 * The Flex twin of a row: same model, service_tier "flex", discounted prices.
 * Overrides land on the standard row, so a pair is one call.
 * @param {string} id
 * @param {any} [over]
 * @returns {any}
 */
const flexTwin = (id, over = {}) =>
	row(`${id}-flex`, {
		...over,
		display_name: over.display_name ?? id,
		pricing: {
			input_per_million: 0.65,
			output_per_million: 1.3,
			cached_input_per_million: 0.065,
			service_tier: "flex",
			flex_discount_multiplier: 0.65,
			...over.pricing,
		},
	});

/** A reasoning block with the provider's shape. */
const reasoning = (over = {}) => ({
	mandatory: false,
	supported_efforts: ["max", "high", "low", "none"],
	accepted_efforts: ["max", "xhigh", "high", "medium", "low", "minimal", "none"],
	effort_aliases: { xhigh: "max", medium: "high", minimal: "low" },
	...over,
});

test("the fact-table row is pinned: one upstream, one key env, four provider ids and three Flex tiers", () => {
	assert.equal(NEURALWATT_BASE_URL, FACT_BASE_URL);
	assert.equal(NEURALWATT_API_KEY_ENV, FACT_API_KEY_ENV);
	assert.deepEqual({ ...PROVIDER_IDS }, FACT_PROVIDER_IDS);
	assert.equal(listingUrl(), `${FACT_BASE_URL}/models`);
	assert.deepEqual(
		FLEX_TIERS.map((/** @type {any} */ tier) => ({ ...tier })),
		[
			{ id: "flex-10", serviceTier: "flex-10", multiplier: 0.9 },
			{ id: "flex-35", serviceTier: "flex-35", multiplier: 0.65 },
			{ id: "flex-50", serviceTier: "flex-50", multiplier: 0.5 },
		],
	);
});

test("a base-url override is absolute-http(s), trailing-slash-trimmed, loud when malformed", () => {
	assert.equal(
		baseUrlFromEnv(FACT_API_KEY_ENV, FACT_BASE_URL, {
			NEURALWATT_BASE_URL: "https://gateway.example/v1/",
		}),
		"https://gateway.example/v1",
	);
	assert.equal(baseUrlFromEnv(FACT_API_KEY_ENV, FACT_BASE_URL, {}), FACT_BASE_URL);
	assert.throws(
		() =>
			baseUrlFromEnv(FACT_API_KEY_ENV, FACT_BASE_URL, {
				NEURALWATT_BASE_URL: "gateway.example",
			}),
		/NEURALWATT_BASE_URL is not an absolute http\(s\) URL/,
	);
});

test("non-chat rows are dropped: decision/embedding task, deprecated, placeholder pricing", () => {
	assert.equal(isChatRow(row("chat")), true);
	assert.equal(
		isChatRow(row("decision", { capabilities: { task: "decision" } })),
		false,
	);
	assert.equal(
		isChatRow(row("embed", { capabilities: { task: "embed" } })),
		false,
	);
	assert.equal(isChatRow(row("retired", { deprecated: true })), false);
	assert.equal(
		isChatRow(row("tbd", { pricing: { pricing_tbd: true } })),
		false,
	);
	assert.equal(isChatRow(/** @type {any} */ ({ id: "bare" })), false);
});

test("tier-suffix rows are dropped and a flex twin is recognised by its own price marker", () => {
	const rows = [
		row("m"),
		flexTwin("m"),
		row("m-flex-10"),
		row("m-flex-35"),
		row("m-flex-50"),
		row("m-fast"),
		row("m-speed"),
	];
	const { standard, flex } = lineups(rows);
	assert.deepEqual(
		standard.map((/** @type {any} */ model) => model.id),
		["m"],
		"the suffix rows never reach a lineup",
	);
	for (const tier of FLEX_TIERS) {
		assert.deepEqual(
			flex[tier.id].map((/** @type {any} */ model) => model.id),
			["m"],
		);
	}
	assert.equal(isFlexRow(rows[1]), true);
	assert.equal(isFlexRow(rows[0]), false);
});

test("all lineups share the model ids; a row without a twin is standard-only", () => {
	const rows = [
		row("twin"),
		flexTwin("twin"),
		row("loner", { display_name: "The Loner" }),
	];
	const { standard, flex } = lineups(rows);
	assert.deepEqual(
		standard.map((/** @type {any} */ model) => model.id),
		["loner", "twin"],
	);
	for (const tier of FLEX_TIERS) {
		assert.deepEqual(
			flex[tier.id].map((/** @type {any} */ model) => model.id),
			["twin"],
			"no twin means no Flex capability, never a guess",
		);
	}
});

test("each flex tier publishes the STANDARD id and name with its service_tier and own prices", () => {
	const rows = [
		row("m", {
			display_name: "Model M",
			pricing: { input_per_million: 1, output_per_million: 2 },
		}),
		flexTwin("m", {
			pricing: { input_per_million: 0.65, output_per_million: 1.3 },
		}),
	];
	const { standard, flex } = lineups(rows);
	const standardModel = standard[0];
	assert.deepEqual(standardModel.cost, {
		input: 1,
		output: 2,
		cacheRead: 0.1,
		cacheWrite: 0,
	});
	assert.equal(
		"samplingParams" in standardModel,
		false,
		"absence of the field IS the standard tier",
	);
	/** @type {Record<string, any>} */
	const expected = {
		"flex-10": {
			input: 0.9,
			output: 1.8,
			cacheRead: 0.09,
			cacheWrite: 0,
		},
		"flex-35": {
			input: 0.65,
			output: 1.3,
			cacheRead: 0.065,
			cacheWrite: 0,
		},
		"flex-50": {
			input: 0.5,
			output: 1,
			cacheRead: 0.05,
			cacheWrite: 0,
		},
	};
	for (const tier of FLEX_TIERS) {
		const flexModel = flex[tier.id][0];
		assert.equal(flexModel.id, "m");
		assert.equal(flexModel.name, "Model M");
		assert.deepEqual(flexModel.cost, expected[tier.id]);
		assert.equal(flexModel.samplingParams.service_tier, tier.serviceTier);
	}
});

test("maxTokens: a published cap is kept, null and 0 fall back to the context window", () => {
	assert.equal(resolveMaxTokens(16_384, 262_128), 16_384);
	assert.equal(resolveMaxTokens(null, 262_128), 262_128);
	assert.equal(resolveMaxTokens(0, 262_128), 262_128);
	assert.equal(resolveMaxTokens(undefined, 262_128), 262_128);
	const capped = lineups([
		row("capped", { limits: { max_output_tokens: 16_384 } }),
	]).standard[0];
	assert.equal(capped.maxTokens, 16_384);
	const shared = lineups([row("shared")]).standard[0];
	assert.equal(shared.maxTokens, 262_128, "prompt and output share the window");
});

test("cost is the published price or zero, and cacheWrite is always zero", () => {
	const model = lineups([
		row("free", {
			pricing: {
				input_per_million: null,
				output_per_million: null,
				cached_input_per_million: null,
			},
		}),
	]).standard[0];
	assert.deepEqual(model.cost, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	});
});

test("input is the published modalities intersected with what chat completions reads", () => {
	assert.deepEqual(toInput(row("text")), ["text"]);
	assert.deepEqual(
		toInput(row("vision", { input_modalities: ["text", "image"] })),
		["text", "image"],
	);
	assert.deepEqual(
		toInput(row("audio", { input_modalities: ["text", "image", "audio"] })),
		["text", "image"],
		"audio has no pi arm and is not invented",
	);
	assert.deepEqual(toInput(row("weird", { input_modalities: [] })), ["text"]);
});

test("image limits come from the published numbers, and are absent when none are published", () => {
	const withLimits = lineups([
		row("img", {
			input_modalities: ["text", "image"],
			limits: { max_images: 4, max_images_total: 200 },
		}),
	]).standard[0];
	assert.deepEqual(withLimits.inputLimits, {
		images: { maxPerMessage: 4, maxPerRequest: 200 },
	});
	const textOnly = lineups([
		row("txt", { limits: { max_images: null, max_images_total: null } }),
	]).standard[0];
	assert.equal("inputLimits" in textOnly, false);
});

test("an enum nothing can map drops the capability, and its budget with it", () => {
	// `reasoning: true` over a null map would leave pi's fabricated ladder in the
	// selector; the budget field rides a reasoning row, so it goes too — a key pi
	// can never send (docs/d280).
	const shaped = lineups([
		row("opaque", {
			capabilities: { reasoning: true },
			reasoning: reasoning({
				supported_efforts: ["auto"],
				accepted_efforts: ["auto"],
			}),
		}),
	]).standard[0];
	assert.equal(shaped?.thinkingLevelMap, undefined);
	assert.equal(shaped?.reasoning, false);
	assert.equal(shaped?.compat?.supportsReasoningEffort, false);
	assert.equal(shaped?.compat?.thinkingTokenBudgetField, undefined);

	// A reasoning row with NO published enum keeps its capability and its budget:
	// nothing was discarded, and the budget field is how the control reaches the
	// wire.
	const silent = lineups([
		row("silent", {
			capabilities: { reasoning: true },
			huggingface_id: "Qwen/Qwen3.8-27B",
			reasoning: reasoning({ supported_efforts: [], accepted_efforts: [] }),
		}),
	]).standard[0];
	assert.equal(silent?.thinkingLevelMap, undefined);
	assert.equal(silent?.reasoning, true);
	assert.equal(typeof silent?.compat?.thinkingTokenBudgetField, "string");
});

test("thinking levels are alias-expanded so a legacy pick keeps working", () => {
	// qwen-3.8-27b's shape: four distinct levels, seven accepted, aliases for
	// the rest. A user's :high pick must resolve to the served xhigh.
	const map = levels(
		reasoning({
			supported_efforts: ["xhigh", "medium", "low", "none"],
			effort_aliases: { max: "xhigh", high: "xhigh", minimal: "low" },
		}),
	);
	assert.deepEqual(map, {
		off: "none",
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "xhigh",
		xhigh: "xhigh",
		max: "xhigh",
	});
	// glm-5.3's shape: reasoning cannot be turned off.
	const mandatory = levels(
		reasoning({
			mandatory: true,
			supported_efforts: ["max", "high", "low"],
			accepted_efforts: ["max", "xhigh", "high", "medium", "low", "minimal"],
			effort_aliases: { xhigh: "max", medium: "high", minimal: "low" },
		}),
	);
	assert.equal(mandatory.off, null);
	assert.equal(mandatory.medium, "high");
	assert.equal(levels(null), null);
});

test("an alias whose target the provider does not publish falls back to the identity the gateway accepts", () => {
	const aliased = levels(
		reasoning({
			supported_efforts: ["high", "none"],
			effort_aliases: { max: "not-a-published-level" },
		}),
	);
	assert.equal(aliased.max, "max", "accepted_efforts still admits the literal");
	assert.equal(aliased.high, "high");
	const rejected = levels(
		reasoning({
			supported_efforts: ["high", "none"],
			accepted_efforts: ["high", "none"],
			effort_aliases: {},
		}),
	);
	assert.equal(rejected.max, null, "neither accepted nor aliased: hidden");
});

test("a non-reasoning model carries no thinking map, and a missing block invents nothing", () => {
	const plain = lineups([row("plain")]).standard[0];
	assert.equal("thinkingLevelMap" in plain, false);
	const declared = lineups([
		row("declared", { capabilities: { reasoning: true }, reasoning: null }),
	]).standard[0];
	assert.equal(declared.reasoning, true);
	assert.equal("thinkingLevelMap" in declared, false);
});

test("compat is the documented four, and supportsReasoningEffort follows the map", () => {
	assert.equal(CHAT_COMPAT.supportsDeveloperRole, false);
	assert.equal(
		CHAT_COMPAT.requiresReasoningContentOnAssistantMessages,
		false,
	);
	assert.equal(CHAT_COMPAT.maxTokensField, "max_completion_tokens");
	// The capability flag alone claims an effort is understood without naming
	// which strings it understands, and pi sends the raw level when a map is
	// absent — so the flag follows the map (docs/d280).
	const mapped = lineups([
		row("m", {
			capabilities: { reasoning: true, reasoning_effort: true },
			reasoning: { supported_efforts: ["low", "high"], accepted_efforts: ["low", "high"] },
		}),
	]).standard[0];
	assert.equal(mapped.compat.supportsDeveloperRole, false);
	assert.equal(mapped.compat.supportsReasoningEffort, true);
	assert.equal(mapped.compat.maxTokensField, "max_completion_tokens");
	const unmapped = lineups([
		row("n", { capabilities: { reasoning: true, reasoning_effort: true } }),
	]).standard[0];
	assert.equal(unmapped.compat.supportsReasoningEffort, false);
	assert.equal("thinkingLevelMap" in unmapped, false);
});

test("an effort enum none of whose values are pi levels yields no map", () => {
	// The all-null map is the silent failure this guards: pi reads it as a
	// reasoning model that supports no level, clamps to "off", and never sends
	// a thinking request at all.
	const model = lineups([
		row("m", {
			capabilities: { reasoning: true, reasoning_effort: true },
			reasoning: { supported_efforts: ["default"], accepted_efforts: ["default"] },
		}),
	]).standard[0];
	assert.equal("thinkingLevelMap" in model, false);
	assert.equal(model.compat.supportsReasoningEffort, false);
});

test("the reasoning budget field follows the vendor's per-family table", () => {
	// The docs' blanket row accepts everywhere but two named rejecters; only
	// the served rejection (gemma-4-31b) has a published huggingface id, so a
	// family-less or rejecting row carries no field at all.
	const accepting = lineups([
		row("m", {
			capabilities: { reasoning: true, reasoning_effort: true },
			huggingface_id: "Qwen/Qwen3.8-27B-FP8",
		}),
	]).standard[0];
	assert.equal(
		accepting.compat.thinkingTokenBudgetField,
		"thinking_token_budget",
	);
	const rejecting = lineups([
		row("gemma-4-31b", {
			capabilities: { reasoning: true, reasoning_effort: true },
			huggingface_id: "nvidia/Gemma-4-31B-IT-NVFP4",
		}),
	]).standard[0];
	assert.equal("thinkingTokenBudgetField" in rejecting.compat, false);
	const unkeyed = lineups([
		row("bare", { capabilities: { reasoning: true }, reasoning: null }),
	]).standard[0];
	assert.equal("thinkingTokenBudgetField" in unkeyed.compat, false);
	const quiet = lineups([row("plain")]).standard[0];
	assert.equal("thinkingTokenBudgetField" in quiet.compat, false);
	assert.equal(thinkingTokenBudgetFieldFor(null), undefined);
});

test("the thinking-preservation kwarg is keyed by huggingface_id, so a tracking alias follows its model", () => {
	assert.ok(THINKING_KWARGS["Qwen/Qwen3.6-35B-A3B-FP8"]);
	assert.deepEqual(thinkingKwargsFor("deepseek-ai/DeepSeek-V4.1-Flash-1017"), {
		drop_thinking: false,
	});
	assert.equal(thinkingKwargsFor("zai-org/GLM-5.3"), undefined);
	assert.equal(thinkingKwargsFor(null), undefined);
	assert.equal(thinkingKwargsFor("__proto__"), undefined);
	assert.equal(thinkingKwargsFor("toString"), undefined);
	// The alias nw-flash points at the DeepSeek model, so it gets its kwarg; the
	// same row under another family would not.
	const rows = [
		row("nw-flash", {
			huggingface_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
		}),
		flexTwin("nw-flash", {
			huggingface_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
		}),
	];
	const { standard, flex } = lineups(rows);
	assert.deepEqual(standard[0].samplingParams, {
		chat_template_kwargs: { drop_thinking: false },
	});
	for (const tier of FLEX_TIERS) {
		assert.deepEqual(flex[tier.id][0].samplingParams, {
			service_tier: tier.serviceTier,
			chat_template_kwargs: { drop_thinking: false },
		});
	}
});

test("the store TTL is the refresh gate, not an absolute clock", () => {
	assert.equal(storeIsFresh(Date.now() - 60_000), true);
	assert.equal(storeIsFresh(Date.now() - 5 * 60 * 60 * 1000), false);
});

test("fetchListing composes the caller signal and throws on a bad answer", async () => {
	/** @type {any} */
	let seen;
	await fetchListing({
		fetchImpl: /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
			seen = { url, init };
			return {
				ok: true,
				status: 200,
				json: async () => ({ data: [{ id: "x" }] }),
			};
		}),
	});
	assert.equal(seen.url, listingUrl());
	assert.ok(seen.init.signal, "fetch was called with a signal");
	await assert.rejects(
		() =>
			fetchListing({
				fetchImpl: /** @type {any} */ (
					async () => ({ ok: false, status: 503, json: async () => ({}) })
				),
			}),
		/answered 503/,
	);
	await assert.rejects(
		() =>
			fetchListing({
				fetchImpl: /** @type {any} */ (
					async () => ({
						ok: true,
						status: 200,
						json: async () => ({ data: [] }),
					})
				),
			}),
		/no usable rows/,
	);
});

test("the extension registers four providers, one per tier, with no remembered lineup", async () => {
	const entry = await import("./index.mjs");
	/** @type {any[]} */
	const registered = [];
	entry.default(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
				registered.push({ id, config });
			},
		}),
	);
	assert.equal(registered.length, 4, "three flex tiers and standard");
	assert.deepEqual(
		registered.map((registration) => registration.id),
		[
			PROVIDER_IDS["flex-10"],
			PROVIDER_IDS["flex-35"],
			PROVIDER_IDS["flex-50"],
			PROVIDER_IDS.standard,
		],
	);
	assert.deepEqual(
		registered.map((registration) => registration.config.name),
		[
			"Neuralwatt Flex 10",
			"Neuralwatt Flex 35",
			"Neuralwatt Flex 50",
			"Neuralwatt Standard",
		],
	);
	for (const { config } of registered) {
		// A list on the registration outlives the provider's own catalog, which
		// is the remembered lineup docs/d190 removed.
		assert.equal("models" in config, false);
		assert.equal(typeof config.refreshModels, "function");
		assert.equal(config.baseUrl, FACT_BASE_URL);
		assert.equal(config.api, "openai-completions");
		assert.equal(config.apiKey, `$${FACT_API_KEY_ENV}`);
		assert.equal(config.authHeader, true);
		assert.equal(
			await config.refreshModels({
				allowNetwork: false,
				signal: new AbortController().signal,
			}),
			undefined,
			"nothing remembered and no network wanted: nothing to offer",
		);
	}
});

test("a failed refresh throws with the provider id and the cause carried", async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = /** @type {any} */ (
		async () => ({ ok: false, status: 503, json: async () => ({}) })
	);
	try {
		const entry = await import("./index.mjs");
		/** @type {any[]} */
		const registered = [];
		entry.default(
			/** @type {any} */ ({
				registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
					registered.push({ id, config });
				},
			}),
		);
		for (const { id, config } of registered) {
			await assert.rejects(
				() =>
					config.refreshModels({
						allowNetwork: true,
						signal: new AbortController().signal,
					}),
				(/** @type {any} */ err) => {
					assert.ok(err.message.includes(id), "the failing provider is named");
					assert.ok(err.cause instanceof Error, "the cause is carried (d045)");
					return true;
				},
			);
		}
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a successful refresh serves each tier from the SAME listing", async () => {
	const payload = {
		data: [
			row("m", { display_name: "Model M" }),
			flexTwin("m", { display_name: "Model M" }),
			row("loner", { display_name: "Loner" }),
		],
	};
	const realFetch = globalThis.fetch;
	globalThis.fetch = /** @type {any} */ (
		async () => ({ ok: true, status: 200, json: async () => payload })
	);
	try {
		const entry = await import("./index.mjs");
		/** @type {any[]} */
		const registered = [];
		entry.default(
			/** @type {any} */ ({
				registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
					registered.push({ id, config });
				},
			}),
		);
		const byId = new Map(
			registered.map((registration) => [registration.id, registration.config]),
		);
		const context = () => ({
			allowNetwork: true,
			signal: new AbortController().signal,
			// pi hands every refresh a publication channel; what this folder
			// persists through it is asserted on its own below.
			publish: async () => true,
		});
		/** @type {Record<string, number>} */
		const expectedInput = {
			"flex-10": 0.9,
			"flex-35": 0.65,
			"flex-50": 0.5,
		};
		for (const tier of FLEX_TIERS) {
			const flexModels = await byId
				.get(PROVIDER_IDS[tier.id])
				.refreshModels(context());
			assert.deepEqual(
				flexModels.map((/** @type {any} */ model) => model.id),
				["m"],
				"only the row with a twin is Flex-capable",
			);
			assert.equal(
				flexModels[0].samplingParams.service_tier,
				tier.serviceTier,
			);
			assert.equal(flexModels[0].cost.input, expectedInput[tier.id]);
		}
		const standardModels = await byId
			.get(PROVIDER_IDS.standard)
			.refreshModels(context());
		assert.deepEqual(
			standardModels.map((/** @type {any} */ model) => model.id),
			["loner", "m"],
		);
		assert.equal(standardModels[1].cost.input, 1, "the list price");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a fresh store short-circuits the fetch, and a stale one does not", async () => {
	const entry = await import("./index.mjs");
	/** @type {any[]} */
	const registered = [];
	entry.default(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
				registered.push({ id, config });
			},
		}),
	);
	const config = registered.find(
		(registration) => registration.id === PROVIDER_IDS.standard,
	).config;
	const realFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = /** @type {any} */ (
		async () => {
			calls += 1;
			return {
				ok: true,
				status: 200,
				json: async () => ({ data: [row("m")] }),
			};
		}
	);
	try {
		const fingerprint = storeFingerprint(
			/** @type {string} */ (PROVIDER_IDS.standard),
		);
		assert.equal(
			await config.refreshModels({
				allowNetwork: true,
				stored: { models: [], checkedAt: Date.now(), fingerprint },
				signal: new AbortController().signal,
			}),
			undefined,
		);
		assert.equal(calls, 0, "a fresh store means no request");
		const stale = await config.refreshModels({
			allowNetwork: true,
			stored: {
				models: [],
				checkedAt: Date.now() - 5 * 60 * 60 * 1000,
				fingerprint,
			},
			signal: new AbortController().signal,
			publish: async () => true,
		});
		assert.equal(calls, 1, "a stale store is refetched");
		assert.deepEqual(
			stale.map((/** @type {any} */ model) => model.id),
			["m"],
		);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("pi's cache-only phase restores the catalog the last verified read stored", async () => {
	const entry = await import("./index.mjs");
	/** @type {any[]} */
	const registered = [];
	entry.default(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
				registered.push({ id, config });
			},
		}),
	);
	const realFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = /** @type {any} */ (async () => {
		calls += 1;
		throw new Error("the cache-only phase must not reach the network");
	});
	try {
		for (const { id, config } of registered) {
			const storedModel = {
				id: `restored-${id}`,
				name: "Restored",
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000,
				maxTokens: 100,
			};
			const restored = await config.refreshModels({
				allowNetwork: false,
				// Older than the TTL on purpose: pi asked for cache-only init, and
				// a week-old snapshot still beats an empty picker.
				stored: {
					models: [storedModel],
					checkedAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
					fingerprint: storeFingerprint(id),
				},
				signal: new AbortController().signal,
			});
			assert.deepEqual(restored, [storedModel]);
		}
		assert.equal(calls, 0, "no network in the cache-only phase");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a stored catalog from another tier, base URL or key is not restored", async () => {
	const standardId = /** @type {string} */ (PROVIDER_IDS.standard);
	const flex10Id = /** @type {string} */ (PROVIDER_IDS["flex-10"]);
	assert.notEqual(
		storeFingerprint(standardId, { NEURALWATT_API_KEY: "one" }),
		storeFingerprint(standardId, { NEURALWATT_API_KEY: "two" }),
	);
	assert.notEqual(
		storeFingerprint(standardId),
		storeFingerprint(flex10Id),
	);
	const entry = await import("./index.mjs");
	/** @type {any} */
	let config;
	entry.default(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ _id, /** @type {any} */ c) => {
				config = c;
			},
		}),
	);
	assert.equal(
		await config.refreshModels({
			allowNetwork: false,
			stored: {
				models: [{ id: "a", input: ["text"] }],
				checkedAt: Date.now(),
				fingerprint: "another-configuration",
			},
			signal: new AbortController().signal,
		}),
		undefined,
	);
});

test("a stored row pi could not render is dropped, not published", async () => {
	const entry = await import("./index.mjs");
	/** @type {any} */
	let config;
	entry.default(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ _id, /** @type {any} */ c) => {
				config = c;
			},
		}),
	);
	assert.equal(
		await config.refreshModels({
			allowNetwork: false,
			// pi's model list formatter reads `input` unconditionally, and a row
			// without an id names nothing: neither may reach the picker.
			stored: {
				models: [{ name: "no id" }, { id: "no-input" }],
				checkedAt: 1,
				fingerprint: storeFingerprint(
					/** @type {string} */ (PROVIDER_IDS.standard),
				),
			},
			signal: new AbortController().signal,
		}),
		undefined,
	);
});

test("a verified read is persisted with the gate's clock, and a failed one is not", async () => {
	const realFetch = globalThis.fetch;
	/** @type {any[]} */
	const published = [];
	try {
		const entry = await import("./index.mjs");
		/** @type {any[]} */
		const registered = [];
		entry.default(
			/** @type {any} */ ({
				registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
					registered.push({ id, config });
				},
			}),
		);
		/** @type {any} */
		const publish = async (/** @type {any} */ publication) => {
			published.push(publication);
			return true;
		};
		globalThis.fetch = /** @type {any} */ (async () => ({
			ok: true,
			status: 200,
			json: async () => ({ data: [row("m"), flexTwin("m")] }),
		}));
		const before = Date.now();
		const models = await registered[0].config.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish,
		});
		assert.equal(published.length, 1, "one publication per verified read");
		assert.deepEqual(
			published[0].persist.models,
			models,
			"what was served is what is stored",
		);
		assert.ok(
			published[0].persist.checkedAt >= before,
			"checkedAt is the read's clock, which is the TTL's input",
		);

		published.length = 0;
		globalThis.fetch = /** @type {any} */ (
			async () => ({ ok: false, status: 503, json: async () => ({}) })
		);
		await assert.rejects(() =>
			registered[0].config.refreshModels({
				allowNetwork: true,
				signal: new AbortController().signal,
				publish,
			}),
		);
		assert.equal(published.length, 0, "a failed read publishes nothing (docs/d190)");
	} finally {
		globalThis.fetch = realFetch;
	}
});
