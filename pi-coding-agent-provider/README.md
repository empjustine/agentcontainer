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
  and no wildcard, so "every call" means one entry per id in the catalog.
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

**Where the file is.** `models.json` in pi's agent directory. That file is
host state the generator writes per run and installs (docs/d278) — a hand
edit to the installed copy is lost on the next regeneration, so a durable
entry belongs in the generator's source (the fact table and its shapers) or
in this folder's code, never in the installed file.

**Verified** against `pi-coding-agent@1.6.1`: the entry above put
`service_tier: "flex"` in the captured body of an `openai-completions`
openrouter row, and the same field on an `anthropic-messages` row was dropped
before the wire. Also verified: an override applies on every catalog read, so
it survives a refresh, and a provider registered by an extension accepts
`modelOverrides` too (pi composes them above extension models).

## The opencode metadata endpoints

Note: the console endpoint is key-gated (401 without a key). The inference endpoints answer 200 without a key (the full public catalog) and answer the filtered view when the key is sent in the Authorization header.

| Endpoint                                     | Shape                                                                                                                                                                                           | Notes                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://opencode.ai/console/api/v1/models`  | One object with `opencode` and `opencode-go` surfaces, each carrying `id`/`name`/`models` (per-model entries: type, modalities, capabilities, limit, cost, api.chat-completions.base_url, etc.) | The console view: opencode's 13 rows are the free-tier ids (big-pickle, the -free ids); opencode-go's 24 rows are the same 24 ids the keyed inference list returns (22 chat, decision row jev-1.14, embedding row qwen3-embedding-8b). Console entries drop `object`/`created`/`owned_by` and keep the rest of the inference shape.                              |
| `https://opencode.ai/inference/v1/models`    | OpenAI-style list (`object: list`, `data: [...]`)                                                                                                                                               | The opencode-zen surface; each model carries the same rich per-model fields (type, modalities, capabilities, limit, cost, api.chat-completions.base_url, etc.). Unauthenticated: the full catalog (111 models). With the key sent: the filtered view — the 32 models this key may use (chat, decision rows jev-1.13/jev-1.13-free/jev-1.14, and embedding rows). |
| `https://opencode.ai/inference/go/v1/models` | Same OpenAI-style list                                                                                                                                                                          | The opencode-go surface; unauthenticated: the full catalog (36 models). With the key sent: the filtered view — the 24 models this key may use (chat, one decision row jev-1.14, one embedding row qwen3-embedding-8b).                                                                                                                                           |

The console and inference endpoints are not interchangeable views: the console opencode view lists only the free tier, while the inference lists carry the full catalog — and, with the key, the filtered availability view.

## Filtering available models — what is and is not possible

The builtin openrouter behaviour — with a key, pi lists only the models that key may use, personalized from `GET /models/user` — is emulated in principle by the inference endpoints: sent with the `Authorization: Bearer` key, `inference/v1/models` returns the 32 models the key may use (the full catalog minus the 79 the key may not use) and `inference/go/v1/models` returns the 24 (minus 12). Filtering is real and is a plain subset of the full list.

The console endpoint adds no availability of its own. It is key-gated (401 without a key and 401 for a bad key), and its rows are the surface's plan list rather than the catalog: opencode-go's 24 ids are exactly the ones the keyed inference list returns, and opencode's 13 are the 12 free ids the keyed list also returns plus `tidepool-alpha-free`, which the keyed list does not return. A bad key on either inference endpoint answers 200 with an empty `data` list, so "no key" (full catalog) and "key not accepted" (empty) are distinguishable.

Emulating the openrouter filter would need pi to fetch the filtered list at runtime and replace its catalog — which is exactly the catalog-data behavior that this folder must not carry (no fetch, no catalog watchdog, no model data; docs/d235). pi-coding-agent therefore stays baseUrl-only: it registers the provider and carries no filtered catalog. pi does not consume the opencode inference endpoints for opencode either — its catalog stays the builtin one, rendered as-is. The filter is documented here so that the data exists and is known, not because the extension uses it.

## Building a catalog from these endpoints

models.dev is not a second source: on every row the two share it is the same catalog, and a builder needs nothing beyond the endpoint. Across the 84 zen and 30 go chat rows they have in common, context window, output limit, base price and the per-model `provider.api`/`provider.npm` pair agree in every row, and `reasoning_options` restates `capabilities.reasoning.effort`. The endpoint says more than that in four places.

- **Conditional prices.** `cost.text.input.overrides[].when.context.gt` moves a row to a second rate above a threshold, and a cache write is priced per retention (`{"30m": 0.125, "12h": 0.25}`). models.dev flattens both to one number and keeps only the threshold rate in `tiers`.
- **`multipliers`.** A per-model list of request conditions and factors: `service_tier` `priority` ×2 or ×2.5, `fast` ×2, `flex` ×0.5, `ultrafast` ×3 before 2027-03-01 and ×6 after; `batch` ×0.5 or ×0.8; a `date` window on a few rows. models.dev carries no multiplier.
- **Row `type`.** Every row states one (chat, decision, embedding, image, realtime, transcription, video). models.dev types 3 zen decision rows and no go row at all, and lists no embedding, image, realtime, transcription or video row for either surface.
- **Per-surface wiring.** `api.<surface>.base_url` plus `sdk.aisdk` plus `compatibility.reasoning_field` and the surface's own `capabilities.tools.choice` — one entry per surface the model is served on, against models.dev's single `provider.api`.

models.dev adds history and identity instead: its all-types catalog (`https://models.dev/api.json?type=all`) still lists 66 zen and 18 go chat ids the live catalog no longer serves (claude-sonnet-4, glm-4.7, gemini-3-pro on `.../inference/google/v1beta`, …), and its per-model page carries the cross-provider join (lab, other providers) that no opencode endpoint offers.

### Not every model is on every surface

The `api` object is that map, and a single provider `baseUrl` cannot express it:

| Surface            | zen | go  | pi adapter                                                                       |
| ------------------ | --- | --- | -------------------------------------------------------------------------------- |
| `chat-completions` | 21  | 17  | `openai-completions`, `mistral-conversations` for the one `@ai-sdk/mistral` row  |
| `responses`        | 36  | 6   | `openai-responses`                                                               |
| `messages`         | 18  | 7   | `anthropic-messages`                                                             |
| `generate-content` | 10  | 1   | `google-generative-ai`                                                           |
| `interactions`     | 9   | 1   | none, and none needed: those rows also carry `generate-content`, which pi speaks |
| `systemone`        | 5   | 3   | `typesafe-system-one`                                                            |
| `embeddings`       | 12  | 3   | none — pi has no embedding model type                                            |
| `images`           | 3   | —   | none in `models.json`; pi's image rows come from OpenRouter and Radius           |
| `live`             | 2   | —   | none                                                                             |
| `transcriptions`   | 2   | —   | none                                                                             |
| `videos`           | 3   | —   | none                                                                             |

Twelve rows carry two surfaces and `recommended_api` picks one of them: the nine Gemini chat rows are `generate-content` + `interactions` (recommended `interactions`, the one pi does not speak), `gemini-nano-banana-2.1` is `generate-content` + `images`, and on go `gemini-4-argon` repeats the first pair and `minimax-m4` carries `chat-completions` + `messages`.

One id also prices differently per surface, so a catalog merges nothing across them: `deepseek-v4-pro` costs 1.74 in and 3.48 out on zen, 0.66 and 1.98 on go; `glm-5.3` 0.56 and 1.76 on zen, 1.4 and 4.4 on go.

### What neither source carries

A pi row also needs an adapter name (the surface picks it), verified `compat` flags, `thinkingLevelMap`, `inputLimits`, `promptCache` and `samplingParams`. The endpoints' `compatibility` answers two of those (`reasoning_field`, `media_input`), models.dev none, and the rest is pi's hand-verified catalog — which is why this folder registers a `baseUrl` and carries no rows (docs/d235).

That hand-verified snapshot differs from the live lists in both directions: four served zen chat ids stay out of pi (`gpt-5.3-codex-spark`, `subq-savant-1.4-free`, `tinsel-alpha-free`, `deepseek-v4.1-flash-ultra-fast`), and three pi ids are in no live list (`beam-free`, `kimi-k2.7-code`, `tidepool-alpha-free`, the last listed on the console as free). Two rows disagree on the context window with both sources at once: `claude-sonnet-4-5` is 200K in pi against 1,000,000, `gpt-5.4` 272K against 1,050,000.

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
