---
id: d286
type: module-design
status: active
title: "d286 — the filtered opencode providers: two ids, two keys, the keyed listing as the lineup"
parent: coding-agent
depends-on: [d190, d235, d280]
references: [d057, d096, d100, d113, d239]
tags: ["providers", "pi", "extensions", "opencode", "catalog"]
---

# d286 — the filtered opencode providers

`pi-opencode-provider` registers `opencode-zenf` (`OPENCODE_ZEN_API_KEY`) and
`opencode-gof` (`OPENCODE_GO_API_KEY`), whose lineup is opencode's own inference
listing read with the key — the filtered view of what that key may call. This
record is the "new decision" d235 asked for before a provider that is not
catalog-less could be added to the family, and it keeps both providers out of
`pi-coding-agent-provider`, whose rule (one `baseUrl`, no model data) stands
unchanged.

## Status

Implemented. The folder ships with a 30-test network-free suite; the row counts
below are one key's, captured from the live listings on 2026-12-07.

## Problem

pi ships `opencode` and `opencode-go` with a builtin catalog, and d235 keeps
them retargeted by a base URL alone: a returned list would REPLACE that catalog,
so no extension may hand pi a filtered one under those ids. The builtin rows are
therefore the union of what the vendor serves, and a key that can call 32 of
111 zen models is offered all of them — the failure mode `GET /models/user`
solves for openrouter, and opencode publishes the same capability one endpoint
away.

Two surfaces answer it: with `Authorization: Bearer <key>` sent,
`https://opencode.ai/inference/v1/models` returns 32 rows and
`https://opencode.ai/inference/go/v1/models` returns 24, each a plain subset of
the 111 / 36 the same endpoints answer without a key. The rows also carry more
than any other source the tree reads — the price with its retention-keyed cache
write, the limits, the MIME-level modalities, the effort enum, and the surface
each model is served on (`api.<surface>.base_url`, `sdk.aisdk`,
`recommended_api`).

## Decision

### Two ids, because a filtered lineup must not replace a builtin one

`opencode-zenf` and `opencode-gof` are new provider ids pi has never heard of,
so their `refreshModels` result replaces nothing. The names are not
`opencode-zen` / `opencode-go-filtered` either: one id per key env keeps the
registration table a table, and the `f` suffix marks the filtered view.

### One key env per provider, and no registration without it

pi's builtin pair shares `OPENCODE_API_KEY`; these two do not, because they are
separate accounts in practice (credits on zen, a subscription on go) and a
shared env would register a provider whose key the other account never set. A
provider registers only when its own env holds a non-blank value, so `/model`
never shows a half-configured twin.

### Chat rows only, on the surface the row names

A listing row is kept when it is a `chat` row pi has an adapter for, and it
carries that adapter's `api` and that surface's `baseUrl` itself: the
registration's pair is a default, and this provider spans four protocols on four
base URLs — 16/15 `openai-completions` (one of them
`mistral-conversations`), 3/4 `anthropic-messages`, 2/3 `openai-responses`.
`recommended_api` picks first; a row that also carries `generate-content` is
served over it, and a surface pi cannot drive is skipped rather than rerouted.

Dropped, and named so the omission is a decision: the decision rows (a
classifier needs a `classifiers` implementation of the System One format), the
embedding rows (pi has no embedding model type), and `cost.multipliers` (pi has
no field for a time-of-day or service-tier factor, so the base rate is what the
picker shows and what pi accounts).

### The origin override moves every surface

`OPENCODE_ZEN_BASE_URL` / `OPENCODE_GO_BASE_URL` replace the canonical origin
`https://opencode.ai` as a prefix, in the listing URL and in every model's
`baseUrl`. Per-surface env vars would be four per provider; a base the paths
were appended to instead would move only the OpenAI surface and leave the
Messages and Responses rows pointing at the vendor.

### Reasoning follows d280, prices follow the row

`thinkingLevelMap` carries only the levels the row's effort enum names, spelled
the way the vendor spells them (`none` is pi's `off`). A reasoning row with no
mappable enum keeps `reasoning: true` beside
`compat.supportsReasoningEffort: false`, so no level string the vendor never
published reaches the wire. The base rate and a context-threshold tier's four
rates are copied; a retention-keyed cache write takes the cheapest retention,
because pi holds one `cacheWrite` rate.

### The store is key-scoped by TTL, not by fingerprint

`refreshModels` restores pi's `stored` lineup in the cache-only phase and
persists every verified read (d190's amendment). The store records no key
fingerprint, so its TTL is one hour rather than the sibling folders' four: a
swapped or rotated key converges inside that window instead of serving the
previous key's rows for an afternoon.

## Consequences

- Two more providers exist on a bare host, and neither is a fleet fact-table
  row: they are not in `PI_NATIVE_CLOUD_IDS`, the generator emits no layer for
  them, and d239's parity table does not gain a row. d239's "where the
  extensions lead" list does, since this is a provider set only an extension
  provides.
- pi's builtin `opencode` / `opencode-go` catalogs are untouched, so a user who
  wants the union keeps it, and one who wants the filtered view selects the
  `-f` provider.
- A key whose account loses a model loses the row at the next refresh; a failure
  to read the listing is a failed refresh, never a remembered lineup (d190).
- The model count is a property of the key, not of the folder — the README
  states the counts as one capture, and no test asserts a lineup.

## Verification

- `node --test pi-opencode-provider/tests/*.test.mjs` — 30 passing: the two
  pinned rows, the origin override's rebase, the read's failure modes, surface
  routing and dropping, the d280 rules, tier pricing, the store's three phases
  and the conditional registrations.
- Shaped against both live keyed payloads: 32 → 21 models (15 + 1 + 3 + 2) and
  24 → 22 (15 + 4 + 3).
- `./check-types.sh`, `./lint.sh`, `./test.sh` pass; `knip` sees the folder's
  entry through its explicit list.

## Alternatives rejected

- **A `models` list on the builtin providers.** It would replace pi's catalog,
  which is the substitution d235 forbids for a native provider, and the
  filtered view would then be the only view.
- **`filterModels` beside a full committed catalog.** pi applies a credential
  filter after confirming auth, so a host with no key would still show the
  unfiltered rows — and a committed catalog is the artifact d190 retired.
- **One provider with a per-key env switch.** Two accounts, two lineups, two
  base paths: one id would have to rename itself per environment.
- **Registering the decision and embedding rows.** Both need an implementation
  this folder does not have (a `classifiers` or `images` api), and pi has no
  embedding model type at all.
- **Keeping `pi-coding-agent-provider` as the home.** Its rule is a `baseUrl`
  and nothing else; a catalog there would make one folder two designs.
