---
id: d025
type: architecture-design
status: deprecated
title: "shared model-data tables live in `lib/`"
parent: architecture
tags: ["lib", "data-sharing"]
---

# d025 — shared model-data tables live in `lib/`

## Status

Deprecated by [d273](../d273-retire-the-peer-routing-and-generator-era-records.md): a repo-root `lib/` does not exist (d113) and the tables are per-unit copies — the GGUF one folded into `llm-local-inference/07-model-entries.json` (d254).

## Problem

The canonical GGUF model definitions (`llamacpp-model-data.json`) lived in
`llm-local-inference/`, but the `local-llm/` cache tooling (`download_models.py`,
`fetch_hf_manifests.py`, `generate_vram_fit_tables.py`, `scan_cache_coverage.py`,
`fetch-model-cards.sh`) reads it directly via `../llm-local-inference/…` — a data
edge that reaches into a sibling runner folder, outside the documented
"folder + `../lib`" standalone rule (docs/architecture.md). The rule prohibits
reaching into sibling _runners_; a file that is genuinely shared needs a home
that doesn't look like one runner reaching into another.

## Decision

Move `llamacpp-model-data.json` to the repo-level `lib/` (the shared
infrastructure folder, alongside `models.dev.api.json` and
`cloud-providers.mjs`). Shared **data** tables and shared **code** both live
there; a folder reading from `lib/` is always within its copy unit.

Ownership is unchanged: `llm-local-inference/` still _owns_ the table (its
generator and the manifest-refresh workflow drive its content — see
`llm-local-inference/refresh-llm-local-inference-manifest.md`); `local-llm/` is a consumer. The move only
changes _where the bytes live_, not who edits them.

`active-b.json` stays in `llm-local-inference/` — it is an implementation detail
of that folder's model-id derivation (`docs/d003`), not shared.

## Consequences

- `generate-local-llm-models.yaml.mjs` reads it through the same `LIB_DIR`
  convention the other generators use for `log.mjs` / `peer-probe.mjs`.
- The `local-llm/` tools point at `../lib/llamacpp-model-data.json`.
- Adding a model to the catalog is still a single-file edit; consumers pick it
  up with no change.
