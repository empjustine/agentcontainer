/**
 * @fileoverview Per-family reasoning facts for the local farm.
 *
 * llama.cpp puts the reasoning control in the MODEL's Jinja template, so what
 * reaches the wire is a `chat_template_kwargs` member — and which members exist
 * is a property of the template, not of the server. This module is the single
 * place that records what each served family's template actually reads, so
 * that `80-generate-config.mjs` can state it in the llama-swap `metadata`
 * mirror (a pi segment `models.json` entry) instead of every consumer
 * re-deriving it, and so a family whose template is unknown is visibly the
 * default rather than a guess.
 *
 * Every entry is quoted from the family's own model card under `model-cards/`.
 * `llama-swap` copies the `metadata` block verbatim onto its served row, so
 * these members travel with the model WITHOUT a code change on either side.
 *
 * The shape is pi's own (see `docs/models-configuration.md`): `thinkingFormat`
 * names the wire family, `chatTemplateKwargs` is the member map, and
 * `thinkingLevelMap` maps a pi level to the template's value (`null` = pi hides
 * the level). A member's value is a literal, or pi's resolver object — and the
 * resolver's `$var` is REQUIRED: pi's schema accepts exactly
 * `thinking.enabled`, `thinking.effort` and `thinking.budget`, so a bare
 * `{omitWhenOff: true}` or an empty `{}` makes the whole installed models.json
 * unreadable, every provider gone (docs/d280). `thinking.effort` is the one
 * that maps the selected level through `thinkingLevelMap`, which is why a
 * family that can turn thinking off pairs it with `omitWhenOff`: the map then
 * carries a real `off` value (pi reads `null` as "unsupported" and hides the
 * level) without that value ever reaching the wire.
 *
 * @typedef {Record<string, string | number | boolean | { $var: "thinking.enabled" | "thinking.effort" | "thinking.budget", omitWhenOff?: boolean }>} ChatTemplateKwargs
 * @typedef {Record<"off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max", string|null>} ThinkingLevelMap
 * @typedef {{ reasoning: boolean, compat?: { thinkingFormat?: string, chatTemplateKwargs?: ChatTemplateKwargs }, thinkingLevelMap?: ThinkingLevelMap }} ReasoningFacts
 */

/**
 * Two wire states, and `max` is the representative "on" — the same shape the
 * `pi-tlalocayotl-provider` extension publishes, so the layer and the extension
 * cannot disagree about a ladder llama.cpp does not have. `enable_thinking` is
 * the one key llama.cpp injects into EVERY template context (chat.cpp), so the
 * farm-wide default is safe on a template that never reads it: an unread key is
 * silently ignored, never an error.
 * @type {ReasoningFacts}
 */
const SWITCH_ONLY = {
	reasoning: true,
	compat: { thinkingFormat: "qwen-chat-template" },
	thinkingLevelMap: {
		off: "off",
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: "max",
	},
};

/**
 * A family whose template takes no kwarg this tree can honestly drive: the
 * effort is the launch macro's (`--chat-template-kwargs` in
 * `03-llama-swap-core.json`) and the selector has exactly one state. Emitting
 * no `thinkingFormat` sends no thinking member at all, so the server-side value
 * stands — which is the measured value the model card documents.
 * @type {ReasoningFacts}
 */
const FIXED_AT_LAUNCH = {
	reasoning: true,
	// An EMPTY compat block is the statement "published, and it names no
	// format": both consumers read a present block as authoritative, so neither
	// falls back to `qwen-chat-template` and sends a kwarg this template never
	// reads. Omitting the key instead would be read as "no facts published".
	compat: {},
	thinkingLevelMap: {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: "max",
	},
};

/**
 * One row per family, matched on the served repo (quant suffixes are stripped
 * first). `levels` are the values the family's template compares against —
 * never a made-up rung: a family whose template has no ladder gets
 * `FIXED_AT_LAUNCH`, and a level the card does not show stays `null`.
 * @type {ReadonlyArray<{ match: RegExp, facts: ReasoningFacts }>}
 */
const FAMILIES = [
	{
		// The embedded template accepts `none`, `minimal`, `low`, `medium`, `high`,
		// `xhigh`, `max` and a number from 0.0 to 0.99, and the card's whole results
		// table was measured at `xhigh` — so the ladder is every documented rung
		// except `off`: the base model's card says the lowest setting does not fully
		// disable reasoning, and a level that only pretends to disable is worse than
		// a hidden one (model-cards/ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF.md,
		// "Chat template and reasoning effort").
		//
		// This table is keyed on the LOCALLY SERVED repo, so it describes the local
		// llama.cpp template only. The same model id is also served by Synthetic,
		// whose own documented control is narrower — that side publishes its ladder
		// from its own listing (pi-synthetic-provider) and never reads this file.
		match: /\/Inkling-2-Mini-/,
		facts: {
			reasoning: true,
			compat: {
				thinkingFormat: "chat-template",
				chatTemplateKwargs: {
					reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
				},
			},
			thinkingLevelMap: {
				off: null,
				minimal: "minimal",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
			},
		},
	},
	{
		// Qwen3.6/3.8 templates read both keys: `enable_thinking` switches the
		// mode, `preserve_thinking` keeps prior turns' reasoning, and
		// `reasoning_effort` is what the qwen38 macro already passes at launch
		// ("medium"). Publishing the two rungs the cards measure keeps the
		// selector inside what was verified.
		match: /\/Qwen3\.[68]-/,
		facts: {
			reasoning: true,
			compat: {
				thinkingFormat: "chat-template",
				chatTemplateKwargs: {
					enable_thinking: { $var: "thinking.enabled" },
					preserve_thinking: true,
					reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
				},
			},
			thinkingLevelMap: {
				off: "off",
				minimal: null,
				low: null,
				medium: "medium",
				high: null,
				xhigh: "xhigh",
				max: null,
			},
		},
	},
	{
		// Qwen4's template takes the effort as a string (`xhigh`, `high`, `low`,
		// `off`) and turns thinking off with `enable_thinking`, so the selector can
		// carry the four documented rungs without inventing one; `high` is the
		// template's own default. `preserve_thinking` is what the qwen4 launch macro
		// already asks the template for, and the same member is published here so a
		// consumer copying the block cannot drop it
		// (unsloth.ai/docs/models/qwen4, "Recommended Settings").
		match: /\/Qwen4-/,
		facts: {
			reasoning: true,
			compat: {
				thinkingFormat: "chat-template",
				chatTemplateKwargs: {
					enable_thinking: { $var: "thinking.enabled" },
					preserve_thinking: true,
					reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
				},
			},
			thinkingLevelMap: {
				off: "off",
				minimal: null,
				low: "low",
				medium: null,
				high: "high",
				xhigh: "xhigh",
				max: null,
			},
		},
	},
	{
		// The dsv41 macro already pins the numeric effort
		// (`--chat-template-kwargs '{"reasoning_effort":50}'`); the template's
		// effort is a NUMBER, and pi drops a non-string map value, so a
		// per-request level cannot be expressed. One state instead of a ladder
		// of rungs that all send 50
		// (model-cards/ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF.md).
		match: /\/DeepSeek-V4\.1-/,
		facts: FIXED_AT_LAUNCH,
	},
];

/**
 * The reasoning facts for one served repo: the family row when the repo matches
 * one, the switch-only default otherwise. An unknown family is the default on
 * purpose — an unread kwarg is ignored by the template, so the default cannot
 * break a model, while a guessed effort string could.
 * @param {string} hfRepo the served repo, with or without a `:QUANT` suffix
 * @returns {ReasoningFacts}
 */
export function reasoningFacts(hfRepo) {
	const repo = hfRepo.split(":")[0] ?? hfRepo;
	const family = FAMILIES.find((entry) => entry.match.test(repo));
	return family ? family.facts : SWITCH_ONLY;
}
