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
