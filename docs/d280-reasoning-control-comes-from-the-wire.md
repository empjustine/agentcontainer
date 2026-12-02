---
id: d280
type: architecture-design
status: active
title: "d280 — a reasoning control comes from the wire, a capability comes from evidence"
parent: architecture
depends-on: [d057, d033, d189]
references: [d024, d096, d113]
tags: ["providers", "reasoning", "compat", "catalog", "wire"]
---

# d280 — capability from evidence, control from the wire

## Status

Implemented. The rules below are enforced at every place this tree builds a
`thinkingLevelMap` or sets `supportsReasoningEffort`: the coding-agent
generator, the four provider extensions that mirror a catalog, the
`llm-local-inference` layer that publishes the local farm's per-family facts,
and `pi-tlalocayotl-provider`, which reads them back. Remaining unverified
vendor claims are listed in the audit that produced this record
(`.thinkrail/context/reasoning-level-audit.md`, gitignored).

## Problem

pi's model config carries two independent members, and this tree conflated them:

- **`reasoning`** — a _capability_ claim: this model can think.
- **`thinkingLevelMap`** and the reasoning members of **`compat`** — a
  _control_ claim: these are the levels that reach the wire, spelled the way the
  endpoint accepts them.

Filling the second from the first produced four distinct failures, each of them
silent:

1. A reasoning model with no published level ladder got the _ladder_ fabricated
   by pi (`off`…`high`), so six selectable states went out where the wire had
   one.
2. `supportsReasoningEffort: true` with no map sent pi's level strings verbatim
   to a gateway that had only advertised a boolean — `medium`/`high` to a
   server that accepts neither.
3. An effort enum whose values pi cannot express (`default`, `auto`) became an
   **all-null map**, which pi reads as "a reasoning model that supports no
   level", clamps every request to `off`, and the model never thinks.
4. A vendor that documents thinking as impossible to disable still had `off`
   offered, because the mirrored catalog listed a disabling value.

## Decision

### Capability from evidence

`reasoning: true` needs evidence that the model reasons — a published flag, a
reasoning enum, a template that emits a reasoning channel. `reasoning: false`
needs positive evidence that it cannot. Absent evidence is **not** `false`:
this tree's family rule is "a chat model reasons until something says
otherwise", and a wrongly-true flag costs a `thinking` block a server ignores,
while a wrongly-false one hides the feature from a model that has it.

### Control only from a source

A level reaches the published map **only** if a source names it:

- the catalog's own effort enum (models.dev's `reasoning_options`, a gateway's
  `reasoning_levels`, a template's documented kwargs);
- the vendor's documentation, where it states a limit the catalog contradicts
  (Z.ai's "can only be enabled" family);
- for the local farm, the served template itself, recorded in
  `llm-local-inference/lib/reasoning.mjs`.

**No source, no map.** An absent `thinkingLevelMap` is the honest default: pi
then sends no thinking member and the server's own default applies. A map is
never invented to make a selector look complete.

### An all-null map is no map

A map whose every level is `null` means "reasoning model, zero levels" to pi —
the silent-never-thinks failure. Every builder in this tree therefore returns
`null` (no map) instead of an all-null map, and the rule lives with each
builder because each one reads a different source (docs/d113's copy-unit rule).

### `supportsReasoningEffort` follows the map

The flag is set from _the map being present_, never from a capability flag the
source published. pi with the flag and no map sends the raw level string
verbatim; that is an unverifiable literal on the wire, and on a strict server a 400.

### One shape per surface, and the shape is published with the model

Which member carries a level is a property of the **model's template or
endpoint**, so it cannot live at provider level and cannot be re-derived from a
model id at the consumer.

- The local farm states the reasoning facts once, per family, in
  `llm-local-inference/lib/reasoning.mjs`, and `80-generate-config.mjs` writes
  them into the model's `metadata` block. llama-swap republishes that block
  verbatim, so both consumers — the coding-agent generator's `piModel` and the
  `pi-tlalocayotl-provider` extension — copy it: one publisher, two readers, no
  second derivation.
- A consumer copies only members it knows (`thinkingFormat`,
  `chatTemplateKwargs` for the extension) and merges them **over** the
  provider's transcribed wire facts. The compat block itself is open — pi
  ignores a member it does not know — but the members are filtered anyway
  because the block is operator-written config and a consumer should not
  forward a claim it cannot honour.
- A `chatTemplateKwargs` **value** is the one shape pi validates strictly: a
  literal, or a resolver object whose `$var` names `thinking.enabled`,
  `thinking.effort` or `thinking.budget`. `$var` is required, so a bare
  `{omitWhenOff: true}` or an empty `{}` fails validation for the **whole**
  installed `models.json` — every provider, cloud included, disappears from the
  selector. `thinking.effort` is the resolver that maps the selected level
  through `thinkingLevelMap`; that is the member a family publishes when the
  template reads an effort string.
- The generated entry merges the per-model block over `LLAMA_SWAP_COMPAT` for
  the same reason: the llama.cpp facts (no `store`, `max_tokens` field, no raw
  effort) still hold for every local model, and only the reasoning members are
  the family's.

### `off` is a level, and one surface spells it as a member

Three of pi's wire paths treat `off` as a real disable; `openai-responses`
drops it entirely. Where a family has a genuine switch, the map carries
`off: "off"` — a _string_, so pi offers the level — and the effort member is
paired with `{ $var: "thinking.effort", omitWhenOff: true }` so that string
never reaches the wire while the switch travels in `enable_thinking` (or a
skipped member). Where the family cannot be disabled, `off` is `null` and the
level is hidden.

### Dropping `off` must not empty the map

A vendor filter runs after the enum mapping, so the two rules meet: a family
whose only published value was the disabling one would leave an all-null map —
the silent-never-thinks failure again. Each builder therefore re-checks after
the filter: the extension that has a ladder fallback keeps its ON/OFF map minus
`off` (one state, `max`), and a folder with no ladder fallback publishes no map
at all rather than an invented rung.

## Consequences

- **A ladder the wire lacks is now visible.** The local farm's default family is
  two states (`off`, and `max` as the single "on"), published as the same shape
  the `pi-tlalocayotl-provider` extension uses — `max` and not `medium`, because
  `medium` is pi's default level, and a mid-ladder representative would claim a
  gradient a template switch cannot express.
- **A vendor limit can be contradicted by a catalog** and the vendor wins,
  because the catalog lists a value the vendor says it will not honour.
- **The published facts rot with the models, not with the code.** A renamed
  family silently loses its row and falls back to the two-state default — a
  degradation, not a break: an unread kwarg is ignored by a template.
- **A gateway that republishes a model without the block loses the family
  facts** (llama-swap copies the operator's `metadata` verbatim; a bare row has
  none) and gets the two-state default, which is why the extension's own
  fallback stays rather than being deleted.
- **`models.dev` can publish three kinds of `reasoning_options`** (`efforts`,
  `budget_tokens`, `toggle`) and its `default`/`auto` variants map to nothing —
  both are the "no usable enum" case, which degrades to no map.

## Alternatives rejected

- **Derive the family from the model id in each consumer.** Rejected: the id is
  a name, the family is a fact, and every consumer would carry its own copy of
  the table (this tree already had three) and drift.
- **Ask the server at request time** (`/props` on llama.cpp, a probe on a
  gateway). Rejected: a per-model request on the registration path, a cached
  answer that goes stale, and a call that fails exactly when the model is
  unloading. The operator's config is the cheaper source.
- **Publish the full `off`…`high` ladder and let the server clamp.** Rejected:
  a strict server 400s, a permissive one silently reinterprets, and the user
  sees a level the wire never received.
- **Set `supportsReasoningEffort` from `capabilities.reasoning_effort`.** It was
  the original shape and is failure 2 above.
