---
id: pi-hyper-provider
type: module-design
status: active
title: "pi-hyper-provider — the Charm Hyper provider as a pi package"
parent: architecture
depends-on: [d096]
references: [d100, d118]
tags: [pi-extensions, providers, hyper]
---

# pi-hyper-provider — the Charm Hyper provider as a pi package

Registers the **Charm Hyper** gateway (`https://hyper.charm.land/v1`, the
frozen provider row in `sources.mjs`) with
[pi](https://github.com/earendil-works/pi), seeded from committed artifacts
and refreshed at runtime from the provider's own `/provider` catalog.

## Install

```sh
pi install ./pi-hyper-provider -l    # local package from this repo
# or point pi straight at the entry:
pi -e ./pi-hyper-provider/index.mjs
```

## Environment

| Var             | Meaning                                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HYPER_API_KEY` | the key pi sends as `Authorization: Bearer` (an unset key fails the refresh instead — pi resolves `$HYPER_API_KEY` before `refreshModels` runs, so `/model` reports "Could not refresh hyper") |

The catalog itself is PUBLIC — reading it needs no key, so the extension's data
path and the provider's own publication are the same request. Network rides the
environment's forward proxy
(`NODE_USE_ENV_PROXY=1` + the forwarded `HTTP(S)_PROXY`, docs/d074). No relay
ladder, no route files.

## The lineup contract in one screen

One source: the provider's own `/provider` document — lineup, metadata and
prices together. A failed fetch fails the run, with no committed copy behind
it: a broken read leaves the provider unconfigured rather than asserting a
lineup nobody is serving (docs/d190). The one transcribed fact is the
wire-compat mirror (see Provenance below) — everything else (prices, limits,
effort enums, attachment support) comes from the document.

## Files

| File          | Role                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| `index.mjs`   | the extension entry: `registerProvider` + `refreshModels` (the listing at runtime) |
| `sources.mjs` | the ONE source read: the provider's `/provider` catalog at the canonical upstream  |
| `merge.mjs`   | the ONE shaping step: a catalog record becomes the registered-model entry          |

Nothing is generated and nothing is committed: `./npm-run.sh pi-hyper-provider
generate` prints a stub line. The script stays because a unit's `package.json`
is its entrypoint table (docs/d113) — there is no artifact left for a drift gate
to compare, and the extension registers no lineup of its own (docs/d190).

## Provenance

Everything this folder knows comes from three places, with different trust
properties:

- **The provider row** (`sources.mjs`, frozen) — the canonical upstream and
  key env (docs/d024/d070). Live data, one home.
- **The provider's own `/provider` document** — fetched live at generation
  and at refresh. Self-correcting: the source of truth is the source.
- **charmbracelet/pi-hyper-provider** `src/models.ts` — the ONE behavioral
  copy: the wire-compat mirror (`supportsStore: false`, the session-affinity
  pair `sendSessionAffinityHeaders: true` + `sessionAffinityFormat:
  "openai-nosession"` for the upstream's prompt-cache routing,
  `thinkingFormat: "deepseek"`, `maxTokensField: "max_tokens"`) and the
  ON_OFF thinking map are transcribed from that repo, exactly as the fleet's
  modelCompat mirror is (docs/d033). **This is the provenance risk to
  know about**: upstream can revise its compat table and this mirror has no
  tripwire — `tests/pi-hyper-provider.test.mjs` (in this folder) pins the transcribed values so a silent LOCAL
  edit is caught, but an upstream change is caught only by a human
  re-deriving against the repo. Re-derive before changing any value.
- **The vendor's current surface is `/provider/v3`, and it can say what the
  v1 document this folder reads cannot**: `thinking: "always"` (an
  always-reasoning model publishes `can_reason` with no enum, falls to the
  ON_OFF fallback, and would advertise an `off` it must not offer) and
  `default_effort_level` (pi's model shape has no home for a default effort —
  the same rule pi-synthetic-provider's sources state). No served model is
  `"always"`; a re-derive is due before trusting the v1 surface if that
  changes.
- **The client-identity header** (`User-Agent:
  npm:@agentcontainer/pi-hyper-provider`) is a UA the upstream can attribute,
  spelled with OUR package name (the vendor's own has since moved to a
  versioned `<name>/<version>` shape); the fleet's model-016 layer carries its
  own static literal and the two should be unified when the coding-agent seam
  closes.

## Tests

```sh
./npm-run.sh pi-hyper-provider test    # from the repo root
```

Network-free (injected fetch) and rule-pinning: the source contract, the
ON_OFF fallback, the cached-price pairing, the compat transcription, the
cost rule, and the committed artifacts — never the live lineup.

## Base URL override

- `HYPER_BASE_URL` — optional upstream override, derived from the key env the way Azure OpenAI spells the pair (`HYPER_API_KEY` → `HYPER_BASE_URL`). Absolute http(s) only; a trailing slash is trimmed; unset keeps `https://hyper.charm.land/v1`. A malformed value makes the extension fail to load loudly rather than silently use the canonical upstream.
