---
id: pi-verboo-provider
type: module-design
status: active
title: "pi-verboo-provider — the Verboo provider as a pi package"
parent: architecture
depends-on: [d096]
references: [d100, d118]
tags: [pi-extensions, providers, verboo]
---

# pi-verboo-provider — the Verboo provider as a pi package

Registers the **Verboo** gateway (`https://code.verboo.ai/router/v1`, the
fact-table row `sources.mjs` carries) with
[pi](https://github.com/earendil-works/pi), seeded from committed artifacts and
refreshed at runtime from the provider's own `/models` listing.

## Install

```sh
pi install ./pi-verboo-provider -l    # local package from this repo
# or point pi straight at the entry:
pi -e ./pi-verboo-provider/index.mjs
```

## Environment

| Var              | Meaning                                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VERBOO_API_KEY` | the key pi sends as `Authorization: Bearer` — and the key a regeneration needs (the listing is auth-gated; an unset key fails the refresh before `refreshModels` runs) |

Network rides the environment's forward proxy
(`NODE_USE_ENV_PROXY=1` + the forwarded `HTTP(S)_PROXY`, docs/d074). No relay
ladder, no route files.

## The lineup contract in one screen

One source, and necessarily so: models.dev carries no verboo row (the fleet's
catalogOptional case, docs/d057) — the provider's `/models` listing is the
only lineup there is. It publishes capabilities (context window, vision,
effort enums) but NO prices and NO output limits, so it asserts neither: the
extension fills the mandatory zero cost and the schema's own 16384 default
(docs/d057). Reading it needs the key.

## Files

| File          | Role                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| `index.mjs`   | the extension entry: `registerProvider` + `refreshModels` (the listing at runtime) |
| `sources.mjs` | the ONE source read: the provider's `/models` listing at the canonical upstream    |
| `merge.mjs`   | the ONE shaping step: a listing row becomes the registered-model entry             |

Nothing is generated and nothing is committed: `./npm-run.sh pi-verboo-provider
generate` prints a stub line. The script stays because a unit's `package.json`
is its entrypoint table (docs/d113) — there is no artifact left for a drift gate
to compare, and the extension registers no lineup of its own (docs/d190).
The extension registers no lineup of its own (docs/d190): `refreshModels` is
the only source, so the
artifact has no runtime reader — it is the drift gate's subject.

## Provenance

Everything this folder knows comes from two places, both live data: the
fact-table row in `sources.mjs` (the canonical upstream and key env,
docs/d024/d070) and the provider's own listing, fetched at generation and at
refresh. It makes NO behavioral copy of any third-party repo — no compat
flags, no transcribed tables: a plain OpenAI-compatible gateway where pi's
defaults are correct as-is, so every wire claim this folder makes is either
the provider's own publication or pi's own schema default. The committed
artifacts' only non-live input was the seeding at landing, recorded in
AGENTS.md — the fleet keeps no cache of the listing (docs/d191).

## Prior art

[ivan-cavero/pi-verboo-provider](https://github.com/ivan-cavero/pi-verboo-provider)
is the sibling implementation of this same gateway as a pi extension, and the
only prior art this folder has. It is reference material, never a source: this
folder copies none of it (see Provenance), and the divergences below are
deliberate. It is worth the read when a wire question comes up, because it
answers some with a live probe (`scripts/probe-report.json`, 2026-09-25) that
this folder never ran.

Its reasoning handling, read at the pinned source:

- **Every level is an explicit map entry.** `src/thinking-levels.ts` derives the
  map the way this folder does — `none` → `off`, same-named efforts pass
  through, every other pi level an explicit `null` — and its header states the
  same trap independently: `getSupportedThinkingLevels` treats an OMITTED
  `off`/`minimal`/`low`/`medium`/`high` key as supported, so a level the listing
  never declared must be `null`, never absent (docs/d280; that header cites pi-ai
  0.87.1, and the pinned host's `getSupportedThinkingLevels` filters identically).
- **A `reasoning` object with no usable enum is not a capability.**
  `entryFromLiveCapability` sets `reasoning = thinkingLevelMapFromEfforts(...)
  !== undefined`, so a row that declares `reasoning` but no `effort_levels` is
  registered "off only (conservative, honest)" rather than with a fabricated
  ladder. That is the same boundary this folder draws.
- **`default_effort` is parsed and never applied**, because pi's model shape has
  no default-effort field. Its README's remark that pi "clamps the request up to
  the nearest supported level (usually Verboo's own `default_effort`)" describes
  `clampThinkingLevel`, which walks UP the ladder first — an observation about
  pi, not a mechanism the extension implements.
- **No budget cap and no `thinkingTokenBudgetField`**: the listing publishes
  neither, and neither folder invents one (docs/d125).

Where this folder diverges, and why:

- **Compat: measured there, absent here.** Its `VERBOO_COMPAT` carries six
  probe-measured members. Five of them agree with what pi detects for this host;
  the sixth, `maxTokensField: "max_tokens"`, is the one where detection disagrees
  (pi picks `max_completion_tokens` for a host outside its own list). No probe
  here has settled which the gateway accepts, so this folder publishes no compat
  block at all: an unverified block is a wire claim, and pi's detection is
  already right on the members that matter (docs/d280).
- **A committed baseline there, no lineup here.** Its package commits
  `src/catalog.generated.ts` as the offline fallback, and that table has rotted
  against the live listing: the README's rows (`deepseek-v4-flash`, `mimo-v2.5`,
  and `deepseek-v4.1-flash` without a disable level) are not what `/models`
  serves today (`deepseek-v4-pro`, `deepseek-v4-pro-0813`, `hy4-flash`,
  `mimo-v2.6-flash`, and a `none` on `deepseek-v4.1-flash`). This folder keeps
  no lineup at all (docs/d190) and reports an unreadable source as a failure
  instead of reviving a remembered one.
- **`maxTokens`: a wide envelope there, the schema default here.** It registers
  65536 for every model with a caveat measured by the probe (262144 accepted on
  the 1M-context rows, 131072 on `qwen3.8-27b`, 502 above); this folder states
  the schema's own 16384. Both refuse to invent a published cap, which the
  listing does not carry.
- **Its error taxonomy and committed model cache are out of scope here.**
  `src/verboo-errors.ts` maps structured status/codes to cause and fix, and its
  `fetchModels` persists a `models-store.json` snapshot with no freshness gate.
  This folder keeps pi's own error surface and its own cached-lineup answer
  (docs/d190).

## Tests

```sh
./npm-run.sh pi-verboo-provider test     # from the repo root
```

Network-free (injected fetch) and rule-pinning: the source contract, the
auth-gated bearer, the no-price/no-maxTokens rules, the map-from-enum rule (a
capability needs a usable map, not a `reasoning` object), and the published
levels — never the live lineup.

## Base URL override

- `VERBOO_BASE_URL` — optional upstream override, derived from the key env the way Azure OpenAI spells the pair (`VERBOO_API_KEY` → `VERBOO_BASE_URL`). Absolute http(s) only; a trailing slash is trimmed; unset keeps `https://code.verboo.ai/router/v1`. A malformed value makes the extension fail to load loudly rather than silently use the canonical upstream.
