---
id: pi-opencode-provider
type: module-design
status: active
title: "pi-opencode-provider — opencode's filtered lineups as two pi providers"
parent: architecture
depends-on: [d096, d190, d192]
references: [d100, d235, d239, d280, d113]
tags: [pi-extensions, providers, opencode, catalog]
---

# pi-opencode-provider — the models this key may use

Registers two providers with [pi](https://github.com/earendil-works/pi) —
`opencode-zenf` and `opencode-gof` — whose lineups come from opencode's own
inference listings read **with the operator's key**. With a key sent, those
listings answer the models that key may call, so the picker shows what the
account can actually use and never a model the API would refuse.

The ids are deliberately not `opencode` / `opencode-go`: those are pi's builtin
providers, and `pi-coding-agent-provider` keeps retargeting them with a base
URL and no catalog (docs/d235). A returned list REPLACES a builtin catalog, so
a filtered lineup must live under its own id.

## Install

```sh
pi install ./pi-opencode-provider -l    # local package from this repo
# or point pi straight at the entry:
pi -e ./pi-opencode-provider/index.mjs
```

## Environment

| Var                     | Provider        | Meaning                                                                                          |
| ----------------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| `OPENCODE_ZEN_API_KEY`  | `opencode-zenf` | the key pi sends as `Authorization: Bearer`; without it the provider is not registered at all    |
| `OPENCODE_GO_API_KEY`   | `opencode-gof`  | the same for the subscription surface                                                            |
| `OPENCODE_ZEN_BASE_URL` | `opencode-zenf` | optional origin override: `https://opencode.ai` is replaced by this value everywhere (see below) |
| `OPENCODE_GO_BASE_URL`  | `opencode-gof`  | the same for the go surface                                                                      |

Network rides the environment's forward proxy (`NODE_USE_ENV_PROXY=1` plus the
forwarded `HTTP(S)_PROXY`, docs/d074). No relay ladder, no route files.

## What the picker shows

The keyed listing, chat rows only. Captured 2026-12-07 with one
`OPENCODE_API_KEY`:

| Provider        | Rows | chat → registered | decision | embedding |
| --------------- | ---- | ----------------- | -------- | --------- |
| `opencode-zenf` | 32   | 21                | 3        | 8         |
| `opencode-gof`  | 24   | 22                | 1        | 1         |

The numbers are the key's, not the catalog's: the same endpoints answer 111 and
36 rows when no key is sent, and a different account answers a different count.

Decision rows (the `jev` classifiers) and embedding rows are listed by the
vendor and dropped here: a classifier needs an implementation of the System One
wire format and an embedding has no pi model type at all. `cost.multipliers` —
the time-of-day and service-tier factors a couple of rows carry — has no pi
field either, so the base rate is what `/model` shows and what pi accounts.

## A row carries its own surface

The provider spans four wire protocols on four base URLs, so the registration's
`api` and `baseUrl` are defaults and every model entry states its own:

| Listing surface    | pi `api`                                    | zen | go  |
| ------------------ | ------------------------------------------- | --- | --- |
| `chat-completions` | `openai-completions`                        | 15  | 15  |
| `chat-completions` | `mistral-conversations` (`@ai-sdk/mistral`) | 1   | —   |
| `messages`         | `anthropic-messages`                        | 3   | 4   |
| `responses`        | `openai-responses`                          | 2   | 3   |
| `generate-content` | `google-generative-ai`                      | —   | —   |
| anything else      | dropped                                     | 11  | 2   |

A row that names several surfaces takes the first one pi speaks, `recommended_api`
first — which is how a Gemini row carrying `interactions` + `generate-content`
is served over the dialect pi has (`generate-content`), while a row carrying
only `interactions` is dropped.

### The origin override

One env var per provider moves the whole surface, not just the OpenAI one:
`OPENCODE_ZEN_BASE_URL=https://proxy.example/oc` makes the listing
`https://proxy.example/oc/inference/v1/models` and the Messages rows
`https://proxy.example/oc/inference/anthropic/v1`. The canonical origin is
replaced as a prefix, so a proxy catches every protocol.

## The lineup contract in one screen

- **No `models` list on either registration.** `refreshModels` reads the keyed
  listing on every run (docs/d190), and the last verified read is persisted
  through `context.publish({ persist })` so pi's cache-only phase can restore
  it.
- **A failure is a failure.** A non-2xx answer, a payload without `data`, an
  empty list (an invalid key answers 200 with `data: []`) and a transport error
  all throw; pi then reports the provider as unreadable rather than serving a
  lineup nobody verified.
- **The store is key-scoped by TTL, not by key.** It records no fingerprint of
  the key that produced it, so the TTL is one hour rather than the sibling
  folders' four: a swapped key converges within it.
- **A thinking level needs the row's own enum** (docs/d280). The listing states
  one per model, so `thinkingLevelMap` carries exactly those levels, spelled
  the way the vendor spells them (`none` is pi's `off`). A reasoning row with
  no mappable enum keeps `reasoning: true` beside
  `compat.supportsReasoningEffort: false`, so no invented level reaches the
  wire.
- **Prices are copied, not inferred.** The base rate, and the four rates of a
  context-threshold tier, come from the row. A retention-keyed cache write
  (`{"5m": 1.875, "1h": 3}`) takes the cheapest retention, because pi holds one
  `cacheWrite` rate.

## Files

| File          | Role                                                                           |
| ------------- | ------------------------------------------------------------------------------ |
| `index.mjs`   | the entry: two conditional `registerProvider` calls, each with `refreshModels` |
| `sources.mjs` | the two listing reads, the key envs, the origin override, the store helpers    |
| `merge.mjs`   | the ONE shaping step: a listing row becomes the registered-model entry         |

Nothing is generated and nothing is committed: `./npm-run.sh pi-opencode-provider
generate` prints a stub line. The script stays because a unit's `package.json`
is its entrypoint table (docs/d113) — there is no artifact for a drift gate to
compare.

## Provenance

Every fact this folder publishes is live data from one place: opencode's own
inference listing, read at refresh with the operator's key. No behavioral copy
of another extension exists here — no compat block beyond the one
`supportsReasoningEffort: false` docs/d280 requires, no transcribed model table,
no price table. The surface vocabulary (`chat-completions`, `messages`,
`responses`, `generate-content`, `interactions`, `embeddings`, `systemone`,
`images`, `live`, `transcriptions`, `videos`) is the vendor's own field name,
mapped to pi's adapter names in `merge.mjs` and nowhere else.

The sibling folders' shapes are the prior art read for this one:
`pi-verboo-provider` for the two-phase store and the failure rule,
`pi-synthetic-provider` for the folder contract. Neither is copied in code.
