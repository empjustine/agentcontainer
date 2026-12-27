/**
 * @fileoverview compat.mjs — the request-shaping facts `/v1/models` cannot
 * carry, each next to the page that decides it.
 *
 * Two kinds live here, and the split is why the file exists:
 *   - `CHAT_COMPAT`, the provider-wide fields: a statement about how the
 *     gateway handles a request, not about a model (the docs' own framing).
 *   - `FLEX_TIERS`, the named Flex ladder: the wire `service_tier` value and
 *     documented price multiplier for each tier (/guides/flex-tier).
 *   - The per-family tables, keyed by `metadata.huggingface_id` rather than
 *     by model id because the `nw-*` rows are tracking aliases that move
 *     between models (/guides/tracking-aliases): a table keyed by id would
 *     keep applying one family's fact to whatever the alias points at next.
 *     `THINKING_KWARGS` is the reasoning-history one;
 *     `BUDGET_REJECTING_FAMILIES` is the budget one.
 *
 * Not here on purpose: `supportsReasoningEffort` and the thinking map are per
 * model, both derived in merge.mjs from the row's own `metadata.reasoning`
 * (`supported_efforts`/`accepted_efforts`/`effort_aliases`). The flag follows
 * the map, never `capabilities.reasoning_effort` alone: pi sends the raw level
 * when no map is published, so a flag without one is an unverifiable string on
 * the wire.
 */

/**
 * The provider-wide compat, from the documentation:
 *
 *   `supportsDeveloperRole: false` — roles are `system, user, assistant,
 *   tool`; "`developer` is not in this list. It is forwarded verbatim rather
 *   than mapped, so use `system`"
 *   (/api-reference/inference/create-a-chat-completion). Also required by the
 *   vendor's pi page (/integrations/pi).
 *
 *   `requiresReasoningContentOnAssistantMessages: false` — the flag's whole
 *   effect is an appended empty `reasoning_content`, which
 *   /api/chat-completions#preserving-reasoning-across-turns forbids
 *   ("Avoid appending an empty companion field just to satisfy a client
 *   compatibility toggle").
 *
 *   `maxTokensField: "max_completion_tokens"` — "OpenAI's newer name for
 *   `max_tokens`; wins when both are sent" (/api/chat-completions).
 *
 * `supportsUsageInStreaming` needs no entry: pi's default is true and
 * /guides/streaming documents `stream_options.include_usage`. `store`,
 * `strict` and mid-conversation system messages stay unset: the provider
 * documents none of them, and a flag enabled on absence-of-evidence changes
 * what pi SENDS (docs/d100).
 * @type {Readonly<Record<string, unknown>>}
 */
export const CHAT_COMPAT = Object.freeze({
	supportsDeveloperRole: false,
	requiresReasoningContentOnAssistantMessages: false,
	maxTokensField: "max_completion_tokens",
});

/**
 * The named Flex tiers (/guides/flex-tier#named-tiers and #pricing): each tier
 * is its own provider id and its own `service_tier` wire value, in ladder
 * order. `flex-35` is plain Flex and the default when a Flex request carries
 * no named tier; `flex-10` has a one-minute wait ceiling and a 10% discount;
 * `flex-50` has a one-hour ceiling and a 50% discount.
 *
 * The listing publishes only the default plain-Flex (`flex-35`) rates on its
 * `-flex` twin rows — a non-default named tier uses a request-scoped quote —
 * so `merge.mjs` derives the other tiers' cost estimates from these documented
 * multipliers over the twin's undiscounted alias price.
 * @type {readonly Readonly<{id: string, serviceTier: string, multiplier: number}>[]}
 */
export const FLEX_TIERS = Object.freeze([
	Object.freeze({ id: "flex-10", serviceTier: "flex-10", multiplier: 0.9 }),
	Object.freeze({ id: "flex-35", serviceTier: "flex-35", multiplier: 0.65 }),
	Object.freeze({ id: "flex-50", serviceTier: "flex-50", multiplier: 0.5 }),
]);

/**
 * Reasoning history survives a turn boundary only if the client echoes prior
 * assistant reasoning AND the model's template keeps it; which kwarg opts into
 * that is per family (/api/chat-completions#per-model-behavior):
 *
 *   - Qwen3.6-35B is suffix-only by default → `preserve_thinking: true`.
 *   - DeepSeek V4.1-Flash is suffix-only without tools → `drop_thinking:
 *     false` makes full history unconditional (tools already override it, so
 *     the value is harmless when tools are present).
 *   - GLM-5.3 and Qwen3.8-27B already keep full history by default, so they
 *     need no row: absent means "no kwarg", never "unknown family, guess".
 *
 * The route is `samplingParams` (fields merged into every request body), not
 * `compat.chatTemplateKwargs`: that one is sent only when `thinkingFormat` is
 * `chat-template`, and that format sends the effort through the template
 * instead of `reasoning_effort` — which the page above requires to keep
 * working alongside the kwarg
 * (https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models-configuration.md).
 * @type {Readonly<Record<string, Readonly<Record<string, boolean>>>>}
 */
export const THINKING_KWARGS = Object.freeze({
	"Qwen/Qwen3.6-35B-A3B-FP8": Object.freeze({ preserve_thinking: true }),
	"deepseek-ai/DeepSeek-V4.1-Flash-1017": Object.freeze({
		drop_thinking: false,
	}),
});

/**
 * The chat_template_kwargs body for one family, or undefined when the family
 * needs no opt-in. A row without a `huggingface_id` (the field is nullable)
 * gets no kwarg rather than a guess.
 * @param {string|null|undefined} huggingfaceId
 * @returns {Record<string, boolean>|undefined}
 */
export function thinkingKwargsFor(huggingfaceId) {
	if (typeof huggingfaceId !== "string") {
		return;
	}
	if (!Object.hasOwn(THINKING_KWARGS, huggingfaceId)) {
		return;
	}
	const kwargs = THINKING_KWARGS[huggingfaceId];
	return kwargs ? { ...kwargs } : undefined;
}

/**
 * The families whose serving build rejects `thinking_token_budget` — the
 * vendor's own verified table, whose blanket row is the reason the default is
 * acceptance (/api/chat-completions#support-per-model, "Verified across the
 * whole catalog on 2026-08-26": `deepseek-v4-flash` (and `-flex`,
 * `-0731-canary`) and `gemma-4-31b` "Rejected with a `400`", "Every other
 * model we serve — Accepted"). Support tracks the vLLM build a model runs
 * on, not the family, so the docs warn to handle the 400 rather than assume
 * the field: a family that loses support across an image bump surfaces the
 * provider's explicit error, never a silent no-op.
 *
 * The `deepseek-v4-flash` rejecter is not in today's catalog and no source
 * this folder reads publishes its huggingface id, so only the served
 * rejection is keyed. If that family returns, re-read the docs table before
 * trusting the accept-everything-else default.
 * @type {Readonly<string[]>}
 */
const BUDGET_REJECTING_FAMILIES = Object.freeze([
	"nvidia/Gemma-4-31B-IT-NVFP4",
]);

/**
 * The reasoning-budget request field for one family, or undefined when the
 * family is a documented rejecter or carries no `huggingface_id` to key. The
 * acceptance default is the vendor's own blanket row, not absence of
 * evidence.
 * @param {string|null|undefined} huggingfaceId
 * @returns {"thinking_token_budget"|undefined}
 */
export function thinkingTokenBudgetFieldFor(huggingfaceId) {
	if (typeof huggingfaceId !== "string") {
		return;
	}
	return BUDGET_REJECTING_FAMILIES.includes(huggingfaceId)
		? undefined
		: "thinking_token_budget";
}
