---
id: d260
type: architecture-design
status: active
title: "d260 — OpenRouter service tiers: only the endpoint pool knows, and a broad flex sweep is a lottery"
parent: architecture
depends-on: [d098, d235, d239]
references: [d054, d192, d239]
tags: ["pi", "providers", "openrouter", "service-tiers", "models-json", "cost"]
---

# d260 — OpenRouter service tiers

`service_tier: "flex"` is one line in a request body, and pi can put it there
from `models.json` (the how-to lives in
`../pi-coding-agent-provider/README.md`). This record answers the two questions
that decide whether that line is worth writing: **is flex sold for this model
at all**, and **will it cost less than the standard routing it replaces**. Both
answers live per model in the endpoint pool, neither is in the catalog row the
picker renders, and on a sampled catalog the honest answer to "apply it
everywhere" is no.

Scope: OpenRouter's own API as read on 2026-11-30, plus the pi seams that carry
the field. It does not cover other providers' tier mechanisms, and it does not
propose a catalogue widget.

## What the API exposes

Each tier is a **separate endpoint** of the model, so tier availability is an
endpoint fact, not a model property:

| Call                                           | What it answers                                                                                                                                                                                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/models`                           | one row per model: a single `pricing` block, `links.details` (the path of the per-model call), and an `endpoints` array that is the **API paths** the model serves (`/chat/completions`, `/messages`, `/responses`) — no provider endpoints, no tiers |
| `GET /api/v1/models/{author}/{slug}/endpoints` | the pool itself: every endpoint with `service_tier` (`null` = standard, else `flex`, `priority`, `ultrafast`), **its own** `pricing`, `quantization`, `context_length`, uptime/latency/throughput                                                     |
| `GET /api/v1/models/user`                      | the key-scoped view pi personalizes the catalog with (limits and prices for that key)                                                                                                                                                                 |

So discovery is one request per model — 475 models on the sample date — and
`links.details` is how a model row points at its own pool call. There is no
bulk field to sweep.

## The routing rules, in the vendor's words

`https://openrouter.ai/docs/guides/features/service-tiers` decides the two
questions above, and two of its sentences matter more than the rest:

- Non-default tiers "are only considered when your request asks for them".
- `flex`: "flex endpoints are tried first, sorted by price. Fallback is bounded
  by price: the request only falls back to endpoints whose input and output
  prices are both at or below a flex endpoint's".
- "Where the flex endpoint is the cheapest option for its model … nothing
  qualifies and a flex capacity error surfaces, the same as when you call that
  provider directly."
- "If the pool contains no flex endpoints at all (for example, the model has no
  flex-capable provider), the request routes normally at standard rates."

The third is the one a broad sweep trips: the lowest-priority tier is exactly
the tier with nothing cheaper behind it to absorb a busy moment.

## Measured on 2026-11-30

Every 21st catalog row (23 models), each model's `/endpoints` read in band, the
five flex-capable ones compared field by field. Prices are USD per million
tokens, input/output, from the endpoint's own `pricing`.

| Question                                              | Result                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| models selling a flex endpoint                        | 8 of 23; the other 15 sell none, where the field routes at standard rates and saves nothing |
| flex endpoints per model                              | one each, in pools of 2–25 endpoints                                                        |
| flex vs the model's cheapest standard endpoint, input | cheaper in 6 of 8, by 8–50%; **dearer** in 2 (`qwen3.8-27b` +9%, `nemotron-3-ultra` +60%)   |
| cheap on input _and_ output                           | 2 of the 5 checked; 3 are mixed direction (`qwen3.8-27b` +9% input / −17% output)           |
| the question's own example                            | `tencent/hy4-flash-20261116`: 4 endpoints, **all** standard, no flex                        |

Three cases, because they separate the three outcomes:

| Model                      | catalog row   | cheapest standard | flex                                                                                                                  |
| -------------------------- | ------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| `google/gemini-4-neon`     | $3 / $15      | $3 / $15          | $1.5 / $7.5 — half, and the model's cheapest endpoint, so a busy flex tier is a capacity error rather than a fallback |
| `openai/gpt-6.1-terra-pro` | $1 / $5       | $1 / $5           | $0.5 / $2.5 — same shape                                                                                              |
| `qwen3.8-27b`              | $0.06 / $1.96 | $0.035 / $1.50    | $0.038 / $1.244 — dearer on input, cheaper on output, and neither matches the catalog row                             |

**The catalog row is a summary, not a price.** pi costs usage from the model's
`cost` block, which is filled from that one row: on the first two models it is
the standard rate (so a flex call is over-reported), on the third it is neither
the flex nor the cheapest standard rate. Whatever a tier saves or costs, pi's
own accounting does not see it.

## Consequences

- **A broad sweep is a lottery in both directions.** Two thirds of the sample
  cannot flex at all; where flex exists it is sometimes cheaper, sometimes
  dearer, and on the models where it is cheapest a busy tier surfaces an error
  instead of falling back. None of that is visible from the catalog row, so a
  `modelOverrides` list built without the pool call is a guess with three
  failure modes.
- **Config cannot consult the pool.** `samplingParams` is a static body field:
  no fetch, no predicate, no per-endpoint price comparison. Even a correct
  per-model list drifts as the catalog and the discounts move (several `pricing`
  blocks carry their own `discount`, and one read changed between two probes an
  hour apart).
- **The provider already has the switch.** A workspace's default service tier
  fills `service_tier` into every request that sets none, and the same Routing
  settings page can forbid a tier outright. That is "flex everywhere" as one
  provider-side setting covering every client, which is what a per-model sweep
  in a client config imitates badly.
- **Per model, the cheap route has a name.** `:floor` sorts the whole pool by
  price and admits flex endpoints, so a flex endpoint serves only when it
  genuinely wins on price; an id suffix is expressible in `models.json` as its
  own model row.
- **The per-id field still has a use.** Where the pool call shows a flex
  endpoint and the input/output comparison favours it for the token mix in
  hand, `modelOverrides.<id>.samplingParams` is the one-line way to ask — the
  route `../pi-coding-agent-provider/README.md` documents, and the one
  `pi-neuralwatt-provider` uses wholesale because that vendor publishes the
  tier's prices per twin row.

## Alternatives rejected

- **Chain a fetch at load time to build the list.** It would need one request
  per model (475 today) inside an extension whose stated job is a base-URL
  override, and it fails closed or open depending on the network — a second
  catalog source with no tripwire (d235/d239's reason for retiring watchdogs).
- **Derive "cheaper" from the catalog row alone.** Wrong on 3 of the 5 models
  checked field by field, and blind to whether the tier is sold at all.
- **Treat flex as free money on the models where it is cheapest.** That is
  precisely the capacity-error case.

## Verification status

- **Done:** every endpoint/tier/price figure read from the live API on
  2026-11-30 (23-model sample plus the three cases above, re-read within the
  hour); the routing rules quoted from the service-tiers guide; the `:floor`
  difference read from its own page; the pi side re-verified end to end at
  `pi-coding-agent@1.6.1` — a `modelOverrides` entry reaching a builtin and an
  extension-registered model, `samplingParams` merged last into an
  `openai-completions` body, and ignored by the `anthropic-messages` adapter.
- **Not measured:** `/models/user` (it needs a key, so the key-scoped view pi
  personalizes with is documented here, not probed), the flex capacity error
  itself (quoted from the guide; reproducing it needs a key and a busy tier),
  and whether a workspace default interacts with pi's payload — the setting is
  provider-side, so pi's request is unchanged either way.
- **Prices move.** The table is a dated sample, not a fitted constant; nothing
  here should be read as today's rate for a given model.
