# AGENTS.md — pi-opencode-provider

Folder-local rules. Repo-wide rules are in `../AGENTS.md`; the standalone rule is
in `../docs/architecture.md`. What follows is only what is specific here. The
folder contract is `../pi-synthetic-provider/AGENTS.md`'s, applied to a filtered
lineup (docs/d096/d100) — read that one first; only the deltas are below.

## Two providers, two keys, one vendor

- **`opencode-zenf` / `opencode-gof`, never `opencode` / `opencode-go`.** The
  latter are pi's builtin providers: a returned list REPLACES their catalog, and
  `pi-coding-agent-provider` retargets them with a base URL alone by rule
  (docs/d235). The filtered lineups live under their own ids for that reason;
  do not fold them into the native extension as a table row.
- **The key envs are per provider** (`OPENCODE_ZEN_API_KEY`,
  `OPENCODE_GO_API_KEY`) even though pi's builtin pair shares one:
  these providers are separate accounts (credits versus a subscription), and one
  env would register a provider whose key the other account never set.
- **A missing key means no registration.** Not an empty provider, and never the
  unfiltered catalog: both listings answer 200 without a key.

## The listing is the only source

- **Read with the key.** Without one the endpoint answers the full catalog
  (111 / 36 rows), which is the opposite of what this folder promises —
  `fetchListing` throws rather than returning it.
- **Empty is a failure.** An invalid key answers `200` with `data: []`; that must
  reach pi as a failed refresh, not as a healthy provider with nothing in it.
- **No price, limit or capability is invented.** Every member comes from the
  row; a member the row omits is left out or zero-filled because pi's `cost`
  block is mandatory (docs/d057's rule, applied here).
- **No `models: [...]` and no committed lineup** (docs/d190). `refreshModels` is
  the only source; the last verified read is persisted through
  `context.publish({ persist })` and restored in pi's cache-only phase.

## A row states its surface

- **`api` and `baseUrl` on every entry.** The provider spans four protocols on
  four base URLs; an inherited provider default would send an
  `anthropic-messages` model to the OpenAI surface.
- **`recommended_api` first**, then the other declared surfaces in the listing's
  order. A surface pi has no adapter for is skipped — never mapped onto a
  dialect the vendor did not serve that row on.
- **Chat rows only.** A classifier needs a `classifiers` implementation of the
  System One format and an image model an `images` one; embeddings have no pi
  model type. Adding one is a code change with its own verification, not a
  filter edit.

## Reasoning follows docs/d280

- `thinkingLevelMap` carries only the row's declared effort enum, spelled the
  way the vendor spells it (`none` → pi's `off`). A level the enum omits is
  `null`, never absent.
- An enum whose values all miss pi's vocabulary is NO map, and a reasoning row
  with no map publishes `compat.supportsReasoningEffort: false` beside
  `reasoning: true` — otherwise pi sends the session's raw level over a wire
  that never named one.
- No other compat member. None is verified for this gateway, and a flag set on a
  hunch changes what pi sends.

## The store is scoped by key and resolved origin

Each persisted catalog carries a fingerprint of the provider id, resolved
origin and current key hash. A swapped key or moved `OPENCODE_*_BASE_URL`
invalidates the stored rows (including the per-model `baseUrl`s) instead of
serving the previous account/endpoint's lineup; the refresh TTL is thirty
minutes.
