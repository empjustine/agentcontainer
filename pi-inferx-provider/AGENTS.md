# AGENTS.md — pi-inferx-provider

Folder-local rules. Repo-wide rules are in `../AGENTS.md`; the standalone rule
is in `../docs/architecture.md`. What follows is only what is specific here. The
folder contract is `../pi-synthetic-provider/AGENTS.md`'s, applied to this
provider (docs/d096/d100) — read that one first; only the InferX deltas are
below.

## One source of truth, and it is the provider's PUBLIC page

- **The catalog page is the only input.** `https://model.inferx.net/catalog/endpoints`
  is server-rendered HTML — there is no JSON catalog (every guess answered 404)
  and no OpenAPI document.
- **The page, not `/v1/models`,** because the listing is auth-gated: it answers
  `401 … no tenant context` without a tenant key, and the lineup is what a host
  needs BEFORE it has a key. Reading the page needs no credential, so nothing
  here is seeded, cached, or committed.
- **models.dev is not a source.** It carries an `inferx` row and that row is
  stale — a different, older endpoint set — so the publisher's own page wins
  (docs/d191).
- **The parse is PURE and TOTAL.** `parseCatalog(html)` returns `[]` for markup
  it does not recognize and never half-parses; `fetchCatalog` throws on an empty
  parse. A page redesign is a reported provider error, not an empty selector.
  The read is positional (the SECOND cell of a row is the context length), which
  is exactly why the function is pure and tested rather than inline in the fetch.

## What is asserted, and what is not

- **No price is ever asserted.** The page HAS price columns and every row is
  `—` today. Even a number is not read: the header says "Input / 1M" and names
  no currency, and a price wrong by a factor of a million is worse than none
  (docs/d057).
- **No reasoning control is published.** The page names no thinking vocabulary —
  no effort enum, no toggle, and an endpoint's detail page says nothing about
  thinking, temperature or `max_model_len` — so every row is `reasoning: false`
  with no `thinkingLevelMap` and NO `compat` block (docs/d280: a control that
  cannot be mapped takes the capability with it). The prior art's family
  classification is a wire claim from outside this repo; it is not adopted.
- **No `maxTokens` is asserted**: unpublished; the extension carries pi's schema
  default (16384) explicitly, because its shape takes the field as given.
- **`input` is text only**: the page publishes no modality, and claiming vision
  would send image parts to an endpoint that never said it takes them.

### Upgrading the reasoning stance, when a key exists

Nothing in this environment holds `INFERX_API_KEY`, which is why the stance is
the conservative one. The upgrade is one commit, and this is the procedure:

1. Probe one `deepseek` and one `glm` endpoint through
   `chat_template_kwargs: { thinking: { enabled: true } }` and again with
   `enabled: false`; a differing `reasoning_content` in the response is the
   proof the toggle exists.
2. If it holds, add a family table (id → family, from the page's
   `data-provider`), publish a two-state `thinkingLevelMap`, and set
   `compat.thinkingFormat: "chat-template"` — the same shape `llm-local-inference`
   uses for a switch-only model.
3. Record the finding in
   [d280](../docs/d280-reasoning-control-comes-from-the-wire.md) (the
   reasoning-control record) since it is a wire fact about a provider, not a
   folder detail.

Do not adopt the prior art's table on its word: an unverified toggle that turns
out to be a no-op is exactly the "wrong request over a correct-looking selector"
failure d280 exists to prevent.

## Nothing is committed

No lineup, no fallback, no manifest. `refreshModels` reads the catalog page on
every run (docs/d190), and `generate` is a stub that prints its own name — so
there is no artifact to hand-edit, no `--check` drift gate, and no generated file
in `biome.jsonc`'s ignore list. A stub rather than a deleted script keeps the
unit's entrypoint table whole (docs/d113).

**The last verified read is persisted, not remembered.** `refreshModels` answers
pi's cache-only phase with the catalog `context.stored` holds, and stores every
successful read through `context.publish({ persist })` (docs/d190's amendment) —
a snapshot of what the provider actually answered, never a seed: a failed read
still throws and stores nothing.

## The generator seam is CLOSED

`../coding-agent/generate-pi-coding-agent.mjs` no longer derives a layer for this
provider: with InferX served here, the shared generator has no full rows left
and its `emitFull` machinery is gone. `INFERX_API_KEY` and the base URL stay in
`../coding-agent/lib/cloud-providers.json` because the fleet's env forwarding and
estige's allowlist read that table, not the generator.
