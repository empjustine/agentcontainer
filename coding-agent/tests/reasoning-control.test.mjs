/**
 * @fileoverview reasoning-control.test.mjs — piModel carries a model's
 * published reasoning control, and adds nothing when nothing was published.
 *
 * The rule (docs/d280): a thinking level's wire shape is a property of the
 * model's own template or service, so the layer that states it publishes it
 * WITH the model and the projection copies it. pi reads an ABSENT
 * `thinkingLevelMap` as "fabricate the standard ladder" and an absent compat
 * member as "use the detected dialect", so both absences are the honest
 * default — never a filled-in guess.
 *
 * Cases:
 *  - a published map and compat ride onto the entry, the compat merged OVER the
 *    provider block rather than replacing it;
 *  - a kwarg value pi would reject is dropped, and every other member the
 *    operator published still travels;
 *  - an empty published block adds no thinking format;
 *  - a model without them gains neither key;
 *  - a cloud row (no llama-swap metadata) is untouched by the merge.
 *
 * Run: node --test   (from this folder — discovers tests/*.test.mjs)
 */
import assert from "node:assert/strict";
import test from "node:test";

import { piModel } from "../gen-lib.mjs";

const MAP = {
	off: "off",
	minimal: null,
	low: null,
	medium: "medium",
	high: null,
	xhigh: "xhigh",
	max: null,
};

test("a published control rides with the model, over the provider block", () => {
	const model = piModel(
		/** @type {any} */ ({
			id: "unsloth/Qwen3.8-27B-GGUF:Q6_K",
			meta: {
				llamaswap: {
					reasoning: true,
					thinkingLevelMap: MAP,
					compat: {
						thinkingFormat: "chat-template",
						chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
					},
				},
			},
		}),
	);
	assert.deepEqual(model.thinkingLevelMap, MAP);
	// Merged, not replaced: the per-model block adds the reasoning members while
	// the llama.cpp facts still apply.
	assert.equal(model.compat?.thinkingFormat, "chat-template");
	assert.equal(model.compat?.supportsReasoningEffort, false);
	assert.equal(model.compat?.maxTokensField, "max_tokens");
});

test("a kwarg value pi would reject is dropped, not forwarded", () => {
	// `$var` is REQUIRED on a resolver object: a bare `{omitWhenOff: true}` — the
	// shape an operator hand-editing a llama-swap config writes most naturally —
	// fails pi's schema, and the failure is the WHOLE installed models.json, every
	// provider gone, cloud included. The bad member goes; the others stay.
	const model = piModel(
		/** @type {any} */ ({
			id: "unsloth/Qwen3.8-27B-GGUF:Q6_K",
			meta: {
				llamaswap: {
					reasoning: true,
					compat: {
						thinkingFormat: "chat-template",
						chatTemplateKwargs: {
							enable_thinking: { $var: "thinking.enabled" },
							reasoning_effort: { omitWhenOff: true },
							preserve_thinking: true,
						},
					},
				},
			},
		}),
	);
	assert.deepEqual(model.compat?.chatTemplateKwargs, {
		enable_thinking: { $var: "thinking.enabled" },
		preserve_thinking: true,
	});
});

test("an operator member beside the checked one still travels", () => {
	// The value check is ONE member's shape, not a curation of the block: a
	// compat member this file never reads is the operator's business, and
	// dropping it would silently un-fix whatever quirk it was set for.
	const model = piModel(
		/** @type {any} */ ({
			id: "unsloth/Qwen3.8-27B-GGUF:Q6_K",
			meta: {
				llamaswap: {
					reasoning: true,
					compat: {
						thinkingFormat: "chat-template",
						supportsDeveloperRole: true,
						chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
					},
				},
			},
		}),
	);
	assert.equal(model.compat?.supportsDeveloperRole, true);
	assert.deepEqual(model.compat?.chatTemplateKwargs, {
		enable_thinking: { $var: "thinking.enabled" },
	});
});

test("an empty published block adds no format", () => {
	// A family whose control this tree cannot drive publishes `compat: {}` —
	// "published, and it names no format" — and this reader must not add the
	// llama.cpp thinking format back: `enable_thinking` is a kwarg that template
	// never reads (docs/d280).
	const model = piModel(
		/** @type {any} */ ({
			id: "ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF",
			meta: { llamaswap: { reasoning: true, compat: {} } },
		}),
	);
	assert.equal("thinkingFormat" in (model.compat ?? {}), false);
	assert.equal(model.compat?.maxTokensField, "max_tokens");
});

test("a model that published no control gains no key", () => {
	const model = piModel(
		/** @type {any} */ ({
			id: "unsloth/gemma-4-12b-it-GGUF:Q6_K",
			meta: { llamaswap: { reasoning: true } },
		}),
	);
	assert.equal("thinkingLevelMap" in model, false);
	assert.equal("compat" in model, false);
});

test("a cloud row keeps its own dialect and gains no compat", () => {
	const model = piModel({
		id: "some-model",
		limit: { context: 128_000, output: 8192 },
	});
	assert.equal("compat" in model, false);
	assert.equal("thinkingLevelMap" in model, false);
});
