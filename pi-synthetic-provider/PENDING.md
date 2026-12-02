# PENDING — pi-synthetic-provider

The review that collapsed this folder to one source, kept because its argument is
what the shipped shape rests on — not as a worklist. `TODO.md` owns what is open
(the host-side checks), `AGENTS.md` the folder rules, and docs/d092 + docs/d190
pin the decisions.

Every section here that once read as open work is settled: the collapse was
adopted, the defect ledger was closed, and both were pruned from this file rather
than kept as an accumulating register. The full text of the review, section by
section, is in this file's git history.

## The collapse, adopted

**The finding.** Measured against the live listing
(`SYNTHETIC_RELAY_URL=https://api.synthetic.new/openai/v1/models`), running the
three-source merge with and without the two vendored catalogs produced
**byte-identical model records**:

|                                 | live listing alone | models.dev slice             | catwalk slice     |
| ------------------------------- | ------------------ | ---------------------------- | ----------------- |
| lineup                          | **13 rows**        | 12 (4 already rotated away)  | never (ids drift) |
| every emitted field             | **all**            | changed 0 values             | 0 values won      |
| complete four-field price block | **13/13**          | 4 incomplete (block dropped) | 0 values won      |

The second and third rungs never fired, and firing them was worse than not: the
vendored catalogs carried four models the provider had rotated away while
omitting the `syn:*` tier it serves, so an offline generation shipped four ghosts
and a missing tier. The user's framing, which this file adopts: if the provider's
own metadata endpoint is unreachable, WAN, proxy and provider are already broken,
and a stale second catalog cannot make anything work.

**What changed.** `./sources.mjs` fetches the provider's listing and nothing
else; `./merge.mjs` shapes one record from it. The models.dev and catwalk slices,
the per-field precedence engine, the proxy/relay candidates and their env
surfaces, the `MIN_MODELS` floor and the copy step are gone, and the folder IS
the pi package (`./index.mjs` at this level, no `extension/` subfolder). A failed
fetch fails the run rather than falling back.

**What was kept, unchanged** — the folder's real value: `toInput` (docs/d049's
modality gate), `thinkingLevelMapFor`, `piCost` (docs/d057 complete-or-absent),
and the canonical id sort (docs/d050). `ALIAS_TIER_IDS` survives as a WARN-ONLY
checklist rather than as injected rows: the listing is the sole source of truth,
so a tier it stops serving is reported, never invented.

**The consequence, stated because it is the design's honest position.** A fresh
checkout ages until someone regenerates, and `./npm-run.sh pi-synthetic-provider
generate --check` (via the repo root's `npm-run.sh`) is the gate that says so
(docs/d190).

## The defect ledger, closed

The review also carried the defects it found in the tree it arrived in. All of
them were fixed by the change that landed, and they are listed here only so a
reader knows the review was answered rather than abandoned:

| defect           | what it was                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------- |
| cost             | four rows registered without a `cost`, and pi throws on them — the blocker                |
| thinking levels  | the refresh path and the stored path disagreed                                            |
| the alias parser | `parseDisplayName` re-derived a mapping from a display name; deleted, the mapping is data |
| types            | `primary` lost `"contract"`, and `extension/types.d.ts` declared a host module itself     |
| gates            | `biome` format and type errors in the generated files                                     |

## pi 1.4.0 contracts, still worth not re-deriving

Types are authoritative here; the runtime behaviour of a tier re-point is not, so
that one still needs a live pi (`TODO.md` §1).

- `ProviderConfig.refreshModels` is the legacy form and accepts the returned
  array (`dist/core/extensions/types.d.ts`): "The returned list replaces
  extension-provided models."
- `RefreshModelsContext` carries
  `{ credential?, stored?, publish, allowNetwork, force?, signal, baseUrl? }`, and
  `signal` is always present, not optional.
- `ModelsStoreEntry.stored.models` is `readonly AnyModel[]` — pi's pi-ai shape,
  not the `ProviderModelConfig[]` the extension returns, so the offline path
  hands back a different shape (`TODO.md` §1.2).
- `compat` is the field name, and the model fields are `id`, `name`,
  `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`,
  `thinkingLevelMap`, `compat`, `promptCache`, `samplingParams`.
