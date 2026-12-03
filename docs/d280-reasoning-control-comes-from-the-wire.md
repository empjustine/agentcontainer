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

**The one exception is a provider whose control this tree cannot state at all**
— see "Two states, and the flag can be the only one".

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

### A control that cannot be mapped takes the capability with it

Where a source publishes an effort enum and no value survives into a pi level,
the row publishes **no map and no capability** (`reasoning: false`). A null map
beside `reasoning: true` leaves pi's fabricated `off`…`high` ladder in the
selector, and the level a session defaults to is then one nobody published —
the failure this record exists to remove. Refusing the capability costs a true
claim about a model that does reason; assuming it costs a request the vendor
never documented, and between a wrong selector and a wrong request the request
is the one that leaves the machine.

A capability without a control stays **only where the same publication also
silences the effort member**, and the two sources make that statement in
different ways:

- `pi-neuralwatt-provider` derives `supportsReasoningEffort` from its own map, so
  a row that reasons with no enum publishes `supportsReasoningEffort: false`
  beside its `thinkingTokenBudgetField` — no effort member rides, and the
  capability is truthful.
- `pi-verboo-provider` publishes no compat block at all, because none of the
  members is verified for that gateway. Without one, pi's URL detection leaves
  `supportsReasoningEffort` on and sends `map[level] ?? level`, so a row with no
  map would put the session's raw level on the wire. There the capability goes
  with the control — a `reasoning` object whose enum is empty or unmappable is
  registered `reasoning: false`, the choice the sibling extension
  (github.com/ivan-cavero/pi-verboo-provider) reaches from the same trap, and the
  one this record's own principle demands: a flag that cannot be checked must not
  be assumed.

This is also why ClinePass publishes `reasoning: false` per row rather than per
provider: no row there has a control to map, so no row may offer a level (see
"Two states, and the flag can be the only one").

### `supportsReasoningEffort` follows the map

The flag is set from _the built map being present_, never from the raw effort
enum and never from a capability flag the source published. The two differ
exactly where it matters: an enum whose values all miss pi's vocabulary builds
no map, and with the flag still set pi sends the requested level **verbatim** —
an unverifiable literal on the wire, and on a strict server a 400. Every
builder derives it from its own map (`pi-hyper-provider`,
`pi-synthetic-provider`, `pi-neuralwatt-provider`,
`pi-cline-pass-provider`), so a model either has a ladder and may send an
effort member, or has neither.

### A present compat block is the publisher's statement

A row that publishes `compat` has stated the control, and a consumer must not
add a fallback format to it. `llm-local-inference` publishes an **empty**
`compat: {}` for a family whose control it cannot drive (a launch-time
`reasoning_effort` number, for instance): the block says "published, and it
names no format", which is how the extension and `piModel` both avoid adding
`qwen-chat-template` and sending `enable_thinking` to a template that never
reads it. Absent means "no facts published" and keeps the transcribed
llama.cpp default. The distinction is presence, not truthiness — an empty
object is a value, and `80-generate-config.mjs` writes it out.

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
- Both consumers forward the published block **whole** and replace only the
  member whose value shape pi validates strictly. The block is open — pi
  ignores a member it does not know — and its author is this tree
  (`llm-local-inference`'s per-family table, read back from the serving API),
  not an upstream guess, so a member one reader does not read is still the
  publisher's statement and travels. Filtering by NAME was the earlier shape and
  it split the two readers: an operator's `supportsDeveloperRole: true` reached
  `models.json` and was silently dropped by the extension. One rule, both
  readers, no list to keep in sync (docs/d239).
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

### Two states, and the flag can be the only one

pi's model type has two relevant fields and no third state between them: a
`reasoning` boolean and a `thinkingLevelMap`. `thinkingLevelMap` maps a level
to the wire value; there is no way to spell "the model reasons, and pi must
never ask it to". Every spelling of "send nothing" is therefore a real member
on the wire (`enable_thinking: false`, `thinking: {type: "disabled"}`,
`reasoning: {effort: "none"}`, `thinkingBudget: 0`), each read by one api path
only — and of the compat keys, only a `chat-template` block whose every member
is `{…, omitWhenOff: true}` can degenerate to sending nothing at all, because
the request builder then returns `undefined`.

So when a provider publishes **no** control this tree can state, the flag goes
off with the control: `reasoning: false` collapses pi's ladder to `["off"]` on
every api path at once, so no session default and no settings value can request
a level, and the server's own default applies. `ClinePass` is that case — a
gateway serving GLM-5.2, DeepSeek V4.1, Kimi K3 and Claude, whose levels no
source publishes. Its ids reason; its published state says otherwise, because
the alternative is a selector whose every entry either sends nothing or puts a
`reasoning_effort` on a wire with no published enum (pi's URL detection sets
`supportsReasoningEffort` for `api.cline.bot` all by itself). The capability is
under-claimed on purpose. The generated layer said the same while it existed
(`onOffThinking: false`, no model compat); the extension is the only surface
now ([d239](d239-generator-extension-parity.md)).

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
- **One model id can have two serving sides, and each publishes its own
  ladder.** `hf:thinkingmachines/Inkling-2-Mini` is served by the tlalocayotl
  container's llama.cpp (whose embedded template documents `none`…`max` and
  whose card measured everything at `xhigh`) and by Synthetic's API (whose
  documentation offers `low`, `medium` and `high`). The local family table is
  keyed on the locally served repo and states the template's ladder; the
  Synthetic provider states the listing's. Neither copies the other, because a
  rung the serving side does not read is a selector entry that sends a value
  nothing honours.
- **The generator holds no reasoning rule of its own for an extension's
  provider.** Its `ON_OFF_THINKING_LEVEL_MAP`, its per-model compat mirror and
  its `modelCompat` hook were the hyper row's, so they left with the row; a
  published control now comes from the extension that read the source
  ([d239](d239-generator-extension-parity.md)).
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
