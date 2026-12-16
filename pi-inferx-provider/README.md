---
id: pi-inferx-provider
type: module-design
status: active
title: "pi-inferx-provider — the InferX provider as a pi package"
parent: architecture
depends-on: [d096]
references: [d070, d190, d280, d281]
tags: [pi-extensions, providers, inferx]
---

# pi-inferx-provider — the InferX provider as a pi package

Registers the **InferX** OpenAI-compatible gateway
(`https://model.inferx.net/endpoints/v1`, the fact-table row `sources.mjs`
carries) with [pi](https://github.com/earendil-works/pi), with the lineup read
on every run from the provider's own public catalog page.

## Install

```sh
pi install ./pi-inferx-provider -l    # local package from this repo
# or point pi straight at the entry:
pi -e ./pi-inferx-provider/index.mjs
```

## Environment

| Var               | Meaning                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INFERX_API_KEY`  | the key pi sends as `Authorization: Bearer`; unset leaves the provider unconfigured, which hides its models from `/model` — it does NOT hide the lineup, because the catalog is public |
| `INFERX_BASE_URL` | optional override of the upstream (docs/d070). The catalog URL follows its ORIGIN, so one override moves both surfaces                                                                 |

Network rides the environment's forward proxy
(`NODE_USE_ENV_PROXY=1` + the forwarded `HTTP(S)_PROXY`, docs/d074). No relay
ladder, no route files.

## The lineup contract in one screen

The API's `/v1/models` listing is AUTH-GATED — unauthenticated it answers
`401 … no tenant context` — so it cannot be the lineup for a host that is still
choosing a model. The provider's public catalog page
(`/catalog/endpoints`, server-rendered HTML) publishes the same lineup without a
key: one row per endpoint with its id and its context length.

models.dev also carries an `inferx` row and it is **stale** — a different, older
set of endpoints — so it is not a source here (docs/d191).

What the page publishes, and what the extension therefore asserts:

| Published                 | Asserted                                                      |
| ------------------------- | ------------------------------------------------------------- |
| endpoint id               | the model id, and its name (nothing else is)                  |
| context length            | `contextWindow`                                               |
| nothing about thinking    | `reasoning: false`, no `thinkingLevelMap`, no `compat` (d280) |
| nothing about modality    | `input: ["text"]`                                             |
| nothing about output caps | pi's schema default `maxTokens: 16384`                        |
| price cells, all `—`      | the mandatory zero `cost` (docs/d057)                         |

## Files

| File          | Role                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| `index.mjs`   | the extension entry: `registerProvider` + `refreshModels` (the catalog at runtime) |
| `sources.mjs` | the ONE source read: the catalog page, parsed by a pure, tested function           |
| `merge.mjs`   | the ONE shaping step: a catalog row becomes the registered-model entry             |

Nothing is generated and nothing is committed: `./npm-run.sh
pi-inferx-provider generate` prints a stub line. The script stays because a
unit's `package.json` is its entrypoint table (docs/d113), and the extension
registers no lineup of its own (docs/d190) — `refreshModels` is the only source,
so a failed read is reported rather than answered from a remembered list.

The last verified read is persisted through `context.publish({ persist })`, so
pi's cache-only phase (a process it has not allowed onto the network yet) still
offers the lineup the last fetch answered.

## Provenance

Everything this folder knows comes from two places, both live: the fact-table
row in `sources.mjs` (the canonical upstream and key env, docs/d024/d070) and
the provider's public catalog page, fetched at every refresh. It makes NO
behavioral copy of any third-party repo — no compat flags, no transcribed
tables. Every wire claim here is either the provider's own publication or pi's
own schema default. The parse is a pure function with a throw-on-empty
contract, so a markup redesign is a loud provider error, never a silent empty
selector.

## Prior art

[`nrynss/pi-inferx-provider`](https://github.com/nrynss/pi-inferx-provider) is
reference material, never a source. It reads the same gateway and the same
catalog page (its own three-step lean: `/v1/models` → page scrape → embedded
list), and it answers the reasoning question differently:

- it classifies ids by FAMILY from the id and the page's `data-provider`, then
  asserts a two-state toggle — `chat_template_kwargs.thinking.enabled` for the
  `deepseek`/`glm` families and `enable_thinking` (`qwen-chat-template`) for
  `qwen` — with a comment that the live Qwen endpoints render CoT into content;
- it sets `reasoning` per id from an embedded preset table, and forces it off
  for an id matching `no[-_ ]?thinking`;
- it has **no effort-level enum anywhere** — nothing this folder could map a
  `thinkingLevelMap` from, which is the fact the audit needed;
- the same `compat` also asserts `supportsDeveloperRole: false` and
  `maxTokensField: "max_tokens"` for the vLLM surface, and it registers a static
  `models` list plus a disk model cache.

None of that is adopted: the family toggle is a wire-level claim nothing in this
repo can verify (d280), the static list is the remembered lineup that d190
removed,
and pi persists the verified read itself. `AGENTS.md` carries the one-command
procedure for upgrading the reasoning stance should a key ever be available.

## Tests

`node --test tests/*.test.mjs` in this folder (also part of `./unit.sh` and
`./test.sh`). Network-free and key-free by construction: every test drives an
injected fetch or a literal HTML fixture, which is what a PUBLIC source buys.

## Base URL override

`INFERX_BASE_URL` replaces the canonical upstream (docs/d070's
`<KEY>_BASE_URL` schema); an absolute http(s) URL only, trailing slashes
trimmed, and the catalog URL follows its origin. Malformed values throw at load
rather than being silently ignored.
