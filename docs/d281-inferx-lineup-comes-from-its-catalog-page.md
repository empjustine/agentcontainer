---
id: d281
type: module-design
status: active
title: "d281 — InferX's lineup comes from its public catalog page, and its rows publish no reasoning control"
parent: coding-agent
depends-on: [coding-agent, d096, d190, d280]
references: [d033, d057, d113, d191, d239]
tags: ["providers", "pi", "extensions", "coding-agent", "inferx", "lineup", "catalog"]
---

# d281 — InferX's lineup comes from its public catalog page

This record decides where `pi-inferx-provider` reads its lineup and what it may
claim about reasoning, the two questions the extension could not answer from the
API. It closes the last open gap in
[d239](d239-generator-extension-parity.md)'s parity table, and it does not cover
the provider's request path: the base URL, the key env and the OpenAI-compatible
dialect are the fact table's (`coding-agent/lib/cloud-providers.json`,
d033). Read [d096](d096-pi-synthetic-extension.md) and
[d190](d190-no-remembered-lineup.md) first if the extension family's one-source
rule is unfamiliar.

**Decided:** the public catalog page is InferX's lineup source, and every
published row is `reasoning: false` with no `thinkingLevelMap` and no `compat`
block.

## Status

Implemented in `pi-inferx-provider` (entry, sources, merge, tests, README),
verified against the live page, and green through `./unit.sh` and `./lint.sh`.
The generator's `inferx` row is retired with it, which leaves the pi generator
emitting no full row at all. One capability is deliberately unpublished —
whatever the gateway does with thinking — and the upgrade procedure lives in
`pi-inferx-provider/AGENTS.md` rather than in an assumption here.

## Problem

InferX is the one provider in the fact table that neither pi nor an extension
served. The generator emitted it as a full row from models.dev, which produced
two faults at once:

- **A wrong lineup.** models.dev's `inferx` slice is a different and older
  endpoint set than the one the publisher serves (d191 records the same drift
  for other rows): it carries ids the gateway no longer lists and lacks ids it
  does.
- **A reasoning claim nobody published.** `catalogPiModel` gave every
  toggle-only row `reasoning: true` with no map, so pi fabricated the standard
  ladder and — because pi-ai's `detectCompat` leaves `supportsReasoningEffort` on
  for any host outside its short denylist — put `reasoning_effort: <level>` on
  the wire verbatim ([d280](d280-reasoning-control-comes-from-the-wire.md)).

Repairing the row was the obvious move and the wrong one: the fleet's rule is
that a provider which publishes its own answer ships the reader (d096, d239).
The obstacle was the source. The API listing is auth-gated
(`/endpoints/v1/models` answers `401 service failure: no tenant context: set a
default tenant or use a tenant-restricted API key`) and this host holds no
`INFERX_API_KEY`, so a folder built on that listing could not be verified at
all.

## Decision

### The catalog page is the publisher's answer

`https://model.inferx.net/catalog/endpoints` answers `200` with twelve
server-rendered rows: the endpoint slug, its context length, four price cells,
the provider family and its tags. That is the publisher's own statement of which
endpoints it serves, reachable without a key, and it is what a host needs before
it has one. The extension reads it on every refresh.

Three properties make it usable as a source rather than a scrape of convenience:

- **It is the same catalog the API would list.** The page's slugs are the
  endpoint ids the OpenAI-compatible base URL serves, which is why the ids
  publish unchanged as model ids.
- **The read is pure where it must be.** `parseCatalog(html)` is a total function
  over markup — no network, no clock, no environment — so a page redesign is
  covered by a fixture test. It recognizes the table by the slug anchor's class
  and reads the context window from a fixed cell position, which is exactly the
  kind of coupling that needs a test rather than a comment.
- **Silence is loud.** `parseCatalog` returns an empty list for markup it does
  not recognize, and `fetchCatalog` THROWS on an empty parse. A redesign becomes
  a reported provider failure, never an empty selector that looks like "this
  provider has no models" (d190's fail-closed rule).

The URL resolves against the base URL's **origin**, not its path: the API lives
under `/endpoints/v1` and the page under `/catalog/endpoints`, so one
`INFERX_BASE_URL` override has to move both surfaces or it moves neither.

### No reasoning control is published

The page names no thinking, reasoning or effort vocabulary — neither in the
table nor on the detail pages, which carry the family, the context length and
the base URL and nothing else. Under d280 a control comes from the wire, so
there is nothing to publish:

- `reasoning: false` on every row. This is a deliberate under-claim, the same one
  `pi-cline-pass-provider` ships, and it is the only state in which no session
  default and no settings value can put an effort member on a wire with no
  published enum.
- no `thinkingLevelMap` (an absent map means "the source said nothing", which is
  true) and no `compat` block (every `thinkingFormat` branch is an emitter, so a
  format is a wire claim).

The prior art does more and its extra is unverifiable here:
`nrynss/pi-inferx-provider` classifies each id into a family and gives the
`deepseek` and `glm` families `compat.thinkingFormat: "chat-template"` with
`chatTemplateKwargs: { thinking: { $var: "thinking.enabled" } }`, commented
"verified live". No effort enum appears anywhere in it — a family toggle is its
whole reasoning story. Adopting it would be copying a wire claim from another
repository, which is the one thing a capability may not rest on.

### Prices stay absent

Every price cell is `—` today. The extension asserts pi's mandatory zeros and
does not read the column even when a number appears: the header says "Input /
1M" with no currency and no unit, and a price wrong by a factor of a million is
worse than no price (d057's rule for a facts-only provider).

### The generator keeps no full row

With InferX served by its extension, the generator's last full row is retired:
`emitFull`, `generateFullLayers`, `loadProvider`, `catalogPiModel` and the
models.dev full slice are deleted rather than left conditional, and
`refresh-models-dev.mjs`'s `REQUIRED_PROVIDERS` loses `inferx` with the last
reader of its row. The layers left are `model-010-local-default.json` and
`model-012-cloud-pi-native.json`.

The consequence is the one the prune already accepted: **an extension is now
required**. A host that runs this generator without installing
`pi-inferx-provider` has no InferX provider at all — the fleet's documented
`llama-swap`-without-farm failure ([d190](d190-no-remembered-lineup.md)) — which
is the honest state, because a generated block was the row that could not be
verified.

## Consequences

- `pi-inferx-provider` is the provider's only definition, and its lineup is
  fetched from the publisher per refresh. A host with the folder installed sees
  InferX; a host without it does not.
- The extension cannot be built against the API listing, so no tenant-scoped
  lineup exists. A tenant key that serves fewer endpoints is a request-time
  `404`, not a lineup question.
- A page redesign fails the provider loudly. That is a deliberate trade: the
  alternative is a silent empty lineup that reads as a provider with no models.
- Reasoning behaviour for the `deepseek` and `glm` families stays unpublished
  until someone can probe it with a key. The upgrade is written down in
  `pi-inferx-provider/AGENTS.md`, so the next reader probes instead of
  rediscovering.

## Verification

- `node --test pi-inferx-provider/tests/*.test.mjs` — 23 passing, network-free:
  the parser against a fixture of the real table markup, the dash and degenerate
  cases, the projection, and the entry's refresh paths with an injected fetch.
- A live run of `parseCatalog` against the page — `200`, 12 rows, ids and context
  windows matching the page.
- The generator's layers after the retirement — `model-010` and `model-012`
  only, merged into `models.json`.

## Alternatives rejected

- **Repair the `inferx` row in the generator.** The lineup would still be
  models.dev's stale set, and a host without the generated dir would still have
  no provider. The row is gone instead ([d239](d239-generator-extension-parity.md)).
- **Read the models.dev slice from the extension.** It describes a different
  endpoint set than the publisher, and a folder may not reach into a sibling unit
  (d113).
- **Adopt the prior art's family toggle.** Its `chat-template` shape is a live
  claim from outside this repository, and unverifiable without a key. A wrong
  request beats a correct-looking selector, so the capability is dropped with the
  control.
- **Cache the parsed lineup inside the folder.** pi persists the verified read
  and hands it back in the cache-only phase; a second store inside the unit would
  be a remembered lineup by another name (d190).
