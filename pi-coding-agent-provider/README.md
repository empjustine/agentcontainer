---
id: pi-coding-agent-provider
type: module-design
status: active
title: "pi-coding-agent-provider — one base-URL override for the providers pi builds in"
parent: architecture
depends-on: [d097, d100, d235, d239]
references: [d070, d118, d192]
tags: [pi, extensions, providers, base-url]
---

# pi-coding-agent-provider — one override, every pi-native provider

This is the pi extension for the providers pi-coding-agent already ships:
google, mistral, nvidia, opencode, opencode-go and openrouter. It registers a
provider only when its key env is present and its `*_BASE_URL` override is
set; the config then carries just that `baseUrl`. It covers no model data,
no fetches and no catalog watchdog (docs/d235). A reader arriving from
`pi-mistral` or `pi-opencode` finds their behavior here.

The six rows are the fleet fact table's `PI_NATIVE_CLOUD_IDS` set, copied as
literals (docs/d113): the generator writes a canonical base-URL layer for each of
them, so a provider missing here would reroute inside a generated agent dir and
nowhere else (docs/d239).

| Provider    | Key env              | Override env          |
| ----------- | -------------------- | --------------------- |
| google      | `GEMINI_API_KEY`     | `GEMINI_BASE_URL`     |
| mistral     | `MISTRAL_API_KEY`    | `MISTRAL_BASE_URL`    |
| nvidia      | `NVIDIA_API_KEY`     | `NVIDIA_BASE_URL`     |
| opencode    | `OPENCODE_API_KEY`   | `OPENCODE_BASE_URL`   |
| opencode-go | `OPENCODE_API_KEY`   | `OPENCODE_BASE_URL`   |
| openrouter  | `OPENROUTER_API_KEY` | `OPENROUTER_BASE_URL` |

The two opencode surfaces share a key env, so one override retargets both, as
in the generator's fact-table rows. A value must be an absolute http(s) URL;
trailing slashes are trimmed. Malformed values are collected into an
`AggregateError` and reported with pi's session-start notification when the
context has UI; a bad override never stops the other providers from
registering. Each collected error carries the original as its `cause`.

## Why nothing else

pi-ai carries each catalog, wire dialect and auth. In pi's composer an
extension layer without `models` passes the built-in catalog through
untouched, while a returned list REPLACES it. The retired watchdogs only
reported an unreachable listing and never improved that data; their fetch,
timers and per-provider error state are gone (docs/d235).

## The flex tier, from `models.json` instead

`service_tier: "flex"` is a request-body field, and pi's `models.json` already
carries those: a `modelOverrides` entry merges `samplingParams` into the model,
and the OpenAI-compatible adapters apply that over the named request fields
**last**, so the value reaches the wire body unchanged. It cannot live in this
extension instead — `samplingParams` is a model field, a `models` list replaces
the whole catalog, and this folder carries no model data by rule.

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "deepseek/deepseek-flash-latest": {
          "samplingParams": { "service_tier": "flex" }
        }
      }
    }
  }
}
```

What that entry can and cannot say, read as a per-model override rather than a
provider policy:

- **One exact model id at a time.** There is no provider-level `samplingParams`
  and no wildcard, so "every call" means one entry per id in the catalog today.
  openrouter's list is refetched and personalized from `GET /models/user`, so a
  model the key gains later stays on the standard tier until its id is added,
  and an id that leaves the catalog is ignored.
- **`openai-completions` rows only.** `samplingParams` is applied by the
  OpenAI-compatible adapters and ignored by the rest: of openrouter's bundled
  412 chat rows, 392 run `openai-completions` and 20 run `anthropic-messages`,
  where the value never reaches the body. The vendor does accept `service_tier`
  on its Messages API, so those 20 rows are reachable — but through a request
  hook, not through config.
- **A tier request, not a guarantee.** Non-default tiers "are only considered
  when your request asks for them", `flex` tries flex endpoints first and
  fallback "is bounded by price" to endpoints whose input and output prices are
  **both** at or below a flex endpoint's — so a model with no flex endpoint
  routes normally at standard rates (the field is a no-op), and where the flex
  endpoint is the model's cheapest option "nothing qualifies and a flex capacity
  error surfaces". docs/d260 quotes the rules in full.
- **Not a listing, and not a price.** `/model` shows the builtin catalog, whose
  one price row summarises the endpoint pool rather than any endpoint's: it can
  be the standard rate, the flex rate or neither, and pi costs usage from it.
  So a flex call is accounted at neither its own rate nor the pool's cheapest.
  Hiding rows is a different request and a different seam (docs/d098).

### Before writing the entry

Availability is an endpoint fact, and only the pool call knows it:
`GET /api/v1/models/{author}/{slug}/endpoints` reports `service_tier` per
endpoint (`null` for standard, else `flex`, `priority`, `ultrafast`) with that
endpoint's own `pricing`. The bulk catalog carries none of it — its `endpoints`
field is the API paths the model serves — so this costs one request per model.

What that call said about the 2026-11-30 catalog: 15 of a 23-model sample sold
no flex endpoint at all, and of the 8 that did, 2 priced flex **above** their
cheapest standard endpoint on input; the three cases and the token-mix problem
are in docs/d260. A broad selection is therefore a lottery in both directions —
a no-op on most ids, a discount on some, a surcharge or a capacity error on
others — and none of it is visible from the row the picker renders.

What to reach for instead, in the provider's own order:

- **A workspace default service tier** (OpenRouter Routing settings) fills in
  `service_tier` for every request under that workspace that sets none, and the
  same page's "Allowed Service Tiers" can forbid one outright. Provider-side,
  so it needs no client config and covers every client — this is the switch for
  "flex everywhere", and a per-model sweep in `models.json` imitates it badly.
- **`:floor`** on the ids that matter: it sorts the whole pool by price and
  admits flex endpoints, so flex serves only when it is genuinely the cheapest
  (`https://openrouter.ai/docs/guides/routing/model-variants/floor`). A suffix
  rides on a model id, which `models.json` can express as its own model row.
- **Per-id `service_tier`** (the `modelOverrides` route above) only where that
  model's pool call shows a flex endpoint **and** the input/output comparison
  favours it.

**Where the file is.** `models.json` in pi's agent directory. Inside a
containerized agent dir that file is a **generator artifact** — installed from
the committed `coding-agent/models.json` and rebuilt by `generate.sh`
(docs/d054) — so a fleet-durable entry belongs in a `coding-agent/model-*.json`
layer, never in a hand edit to the installed copy.

**Verified** against `pi-coding-agent@1.6.1`: the entry above put
`service_tier: "flex"` in the captured body of an `openai-completions`
openrouter row, and the same field on an `anthropic-messages` row was dropped
before the wire. Also verified: an override applies on every catalog read, so
it survives a refresh, and a provider registered by an extension accepts
`modelOverrides` too (pi composes them above extension models).

## Layout

The folder itself is the pi package: `package.json` carries
`pi.extensions`, `index.mjs` is the entry, `tests/` imports it
by literal specifier, and `pnpm-lock.yaml` pins the host types (docs/d192).
No `lib/`, no generated artifact and no sibling module. Install with
`pi install ./pi-coding-agent-provider -l` or load with
`pi -e ./pi-coding-agent-provider/index.mjs`.

## Documentation references

The vendor MCP servers named by the retired folders remain reference only:
`https://api.mistral.ai/mcp` (key-gated; can redeploy or delete workspace
objects), `https://opencode.ai/console/mcp`, and
`https://mcp.openrouter.ai/mcp` (OAuth-gated). The fleet entries in
`../coding-agent/mcp.json` stay disabled and hidden (docs/d061).
