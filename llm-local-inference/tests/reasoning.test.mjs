/**
 * @fileoverview reasoning.test.mjs — pins the per-family reasoning facts the
 * local-inference layer publishes into llama-swap's metadata mirror.
 *
 * The contract under test is the SPLIT the design rests on: a served repo the
 * table knows gets exactly the members its own template reads, and a repo it
 * does not know gets the farm-wide switch — never a guessed effort string. A
 * family row is read by two consumers (coding-agent's `piModel` and the
 * `pi-tlalocayotl-provider` extension), so the shape here is pi's own
 * `thinkingFormat`/`chatTemplateKwargs`/`thinkingLevelMap`.
 *
 * Cases:
 *  - an unknown family gets the two-state switch, with `enable_thinking`
 *    carried by pi rather than by this table;
 *  - Inkling publishes no off state (its lowest rung does not disable) and one
 *    rung, `xhigh`;
 *  - a Qwen3.6/3.8 repo publishes the effort member with `omitWhenOff`, so the
 *    level `off` is SELECTABLE without the string "off" reaching the wire;
 *  - DeepSeek publishes one state and no thinking format, because its
 *    template's effort is a number pi cannot map;
 *  - a `:QUANT` suffix does not change which family a repo belongs to.
 *
 * Run: ../node-run.sh --test tests/reasoning.test.mjs   (this folder)
 */
import assert from "node:assert/strict";
import test from "node:test";

import { reasoningFacts } from "../lib/reasoning.mjs";

test("an unknown family gets the template switch and nothing else", () => {
	const facts = reasoningFacts("unsloth/gemma-4-12b-it-GGUF:Q6_K");
	assert.equal(facts.reasoning, true);
	assert.deepEqual(facts.compat, { thinkingFormat: "qwen-chat-template" });
	assert.deepEqual(facts.thinkingLevelMap, {
		off: "off",
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: "max",
	});
});

test("a family whose lowest rung still reasons publishes no off state", () => {
	const facts = reasoningFacts("ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF");
	assert.equal(facts.thinkingLevelMap?.off, null);
	assert.equal(facts.thinkingLevelMap?.xhigh, "xhigh");
	assert.deepEqual(facts.compat?.chatTemplateKwargs, {
		reasoning_effort: { omitWhenOff: true },
	});
});

test("a family with a real switch keeps off selectable without sending it", () => {
	// The pairing is the whole point: `off` must be a STRING so pi offers the
	// level (a null value reads as "unsupported"), and `omitWhenOff` keeps that
	// string out of `reasoning_effort` — the switch travels in enable_thinking.
	const facts = reasoningFacts("unsloth/Qwen3.8-27B-GGUF:Q6_K");
	assert.equal(facts.compat?.thinkingFormat, "chat-template");
	assert.deepEqual(facts.compat?.chatTemplateKwargs, {
		enable_thinking: { $var: "thinking.enabled" },
		preserve_thinking: true,
		reasoning_effort: { omitWhenOff: true },
	});
	assert.equal(facts.thinkingLevelMap?.off, "off");
	assert.equal(facts.thinkingLevelMap?.medium, "medium");
	assert.equal(facts.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(facts.thinkingLevelMap?.max, null);
});

test("a numeric-effort template publishes one state and no format", () => {
	const facts = reasoningFacts("ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF");
	assert.equal("compat" in facts, false);
	assert.deepEqual(facts.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: "max",
	});
});

test("the quant suffix does not change the family", () => {
	assert.deepEqual(
		reasoningFacts("unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q8_K_XL"),
		reasoningFacts("byteshape/Qwen3.6-35B-A3B-GGUF"),
	);
});
