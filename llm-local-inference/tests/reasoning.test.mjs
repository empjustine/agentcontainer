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
 *  - a Qwen3.6/3.8 repo publishes the effort member as pi's `thinking.effort`
 *    resolver with `omitWhenOff`, so the level `off` is SELECTABLE without the
 *    string "off" reaching the wire;
 *  - Qwen4 publishes its four documented rungs (`off`/`low`/`high`/`xhigh`)
 *    through the same two members;
 *  - every published member is a shape pi's schema ACCEPTS: a resolver value
 *    carries `$var`, because a bare `{omitWhenOff: true}` makes pi drop the
 *    whole installed models.json, every provider with it;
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
	assert.deepEqual(facts.compat?.chatTemplateKwargs, {
		reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
	});
	// Every rung the LOCALLY SERVED template documents, `xhigh` included: it is
	// the setting the card measured everything at. Synthetic serves the same model
	// under the same id with a narrower documented control, and that side reads its
	// own listing instead of this table (pi-synthetic-provider).
	assert.deepEqual(facts.thinkingLevelMap, {
		off: null,
		minimal: "minimal",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	});
});

test("a family with a real switch keeps off selectable without sending it", () => {
	// The pairing is the whole point: `off` must be a STRING so pi offers the
	// level (a null value reads as "unsupported"), and the `thinking.effort`
	// resolver plus `omitWhenOff` keep that string out of `reasoning_effort` —
	// the switch travels in enable_thinking.
	const facts = reasoningFacts("unsloth/Qwen3.8-27B-GGUF:Q6_K");
	assert.equal(facts.compat?.thinkingFormat, "chat-template");
	assert.deepEqual(facts.compat?.chatTemplateKwargs, {
		enable_thinking: { $var: "thinking.enabled" },
		preserve_thinking: true,
		reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
	});
	assert.equal(facts.thinkingLevelMap?.off, "off");
	assert.equal(facts.thinkingLevelMap?.medium, "medium");
	assert.equal(facts.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(facts.thinkingLevelMap?.max, null);
});

test("Qwen4 publishes the four rungs its template takes", () => {
	// The template's effort is a string with an `off` value of its own, so the
	// selector keeps all four documented rungs and the switch travels in
	// `enable_thinking`; `medium` and `minimal` are not rungs this model has.
	const facts = reasoningFacts("unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K");
	assert.equal(facts.compat?.thinkingFormat, "chat-template");
	assert.deepEqual(facts.compat?.chatTemplateKwargs, {
		enable_thinking: { $var: "thinking.enabled" },
		preserve_thinking: true,
		reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
	});
	assert.deepEqual(facts.thinkingLevelMap, {
		off: "off",
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: "xhigh",
		max: null,
	});
});

test("a numeric-effort template publishes one state and no format", () => {
	const facts = reasoningFacts("ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF");
	// Present but EMPTY: the block says the control was published and names no
	// format, so neither consumer adds `qwen-chat-template` and sends a kwarg
	// this template never reads. Absent would mean "no facts published".
	assert.deepEqual(facts.compat, {});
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

test("every published member is a shape pi's schema accepts", () => {
	// pi's ChatTemplateKwargValueSchema takes a literal or a resolver object
	// whose `$var` is REQUIRED and one of three names; anything else fails
	// validation for the WHOLE installed models.json, so every provider — cloud
	// included — disappears from the selector. A `{}` or a bare
	// `{omitWhenOff: true}` is exactly that failure.
	const accepted = new Set(["thinking.enabled", "thinking.effort", "thinking.budget"]);
	for (const repo of [
		"unsloth/Qwen3.8-27B-GGUF:Q6_K",
		"ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF",
		"unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K",
		"unsloth/gemma-4-12b-it-GGUF:Q6_K",
	]) {
		const kwargs = reasoningFacts(repo).compat?.chatTemplateKwargs ?? {};
		for (const [member, value] of Object.entries(kwargs)) {
			const literal = ["string", "number", "boolean"].includes(typeof value);
			const resolver =
				typeof value === "object" &&
				value !== null &&
				accepted.has(/** @type {any} */ (value).$var);
			assert.ok(literal || resolver, `${repo}: ${member} is not a pi value`);
		}
	}
});

test("the quant suffix does not change the family", () => {
	assert.deepEqual(
		reasoningFacts("unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q8_K_XL"),
		reasoningFacts("byteshape/Qwen3.6-35B-A3B-GGUF"),
	);
});
