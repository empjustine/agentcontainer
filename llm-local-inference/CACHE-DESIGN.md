---
id: llm-local-inference-cache
type: submodule-design
status: draft
title: "llm-local-inference cache pipeline — HF cache provisioning & audit tooling"
parent: llm-local-inference
references:
  - llm-local-inference
tags:
  - cache
  - hf
  - tooling
---

> **Deprecated beyond the manifests (docs/d053, then d170).** The
> audit/table/estimator tooling here is retired outright: the
> footprint/order pass (`model-sizes.mjs`) and the VRAM-fit generator
> (`generate_vram_fit_tables.py` + `gguf-vram-fit-estimates.md`) are gone,
> and the committed HF manifests stay in `lib/hf-manifests/` — the
> param-count/quant-display source (d170). Only cache provisioning
> (`40-provision-models.py`) and upkeep (`upkeep.py`) remain load-bearing.
>
> **Folded flat (docs/d113).** This pipeline is the folded `local-llm/`
> sibling; it lives _in_ this
> folder, one level under the serving unit it feeds, and reads its `lib/` — the
> same `lib/` the generator and `run.py` use. Nothing about the workflow
> changed; the folder boundary that forced the shared model manifest into the old
> repo-level `lib/` is gone (docs/d025's problem, dissolved rather than
> solved).

## Responsibility

Charter: provision and audit the HuggingFace cache tree that local GGUF
inference serves from — download the served models, verify the `repo:quant`
manifests against what llama.cpp actually resolves, keep the cache healthy
(prune/verify), and regenerate the VRAM/fit estimate tables. The normative
requirement statement lives in the BRD
([../docs/requirements.md](../docs/requirements.md), FR-C1–FR-C3). It is
**cache tooling, not a base generator** — the generator reads the model manifest,
never anything produced by this pipeline.

## Shape

`run_all.py` walks the numbered steps in filename order (docs/d213, d254) —
repo manifests first, because curation resolves each entry's files from them:

0. `10-fetch-hf-manifests.py` — refresh the repo manifests of every repo
   `05-repos.json` lists (the inventory is closed: nothing else is refreshed),
   mirror each repo's README to `model-cards/`, then audit each entry's
   `:quant` label (docs/d230).
1. `30-curate.py` — curation: the display rules, the projector each entry
   resolves from its repo manifest, and the shard fan, written as
   `lib/curated/<org>--<repo>.json` — the download plan. Host-free.
2. `40-provision-models.py` — provision exactly the curated files, after
   refusing when the oid-deduplicated missing bytes exceed free space, then
   record `lib/gguf-facts.json` from those bytes (d254: one step, one
   precondition).
3. `80-generate-config.py` — render `config.d/` from the plan, the entries, the
   GGUF facts and the hub. Capability-gated, and the only step that wants the
   host (docs/d254).

`50-verify-cache.py` stays its own operator command rather than a common-path
step: `hf cache verify` checksums every cached byte, which on a multi-terabyte
cache takes far longer than the rest of the chain.

`upkeep.py` follows the chain as a side task: refreshing newer revisions and
pruning detached ones is not a numbered step (docs/d213).

Plus the audit/prune pair (`60-audit-snapshots.py` reports;
`70-prune-cache.py` erases the undeclared and the corrupt, docs/d218),
aid) and the GGUF helpers (`gguf_context_length.py`,
`scan_cache_coverage.py`, `scan_cache_for_manifest.py`). Every
tool is a PEP-723 Python script logging through `lib/log.py`; there is no
shell or Node tooling left in this unit (docs/d212, d294).

## Boundary

- The plan is the interface between the two halves: the generator owns what
  serves (pruning, projector resolution, file fan) and the downloader owns the
  Hub (refs, etags, retries). Neither re-derives the other's rules.
- `05-repos.json` lists every repo this unit keeps: its Hub facts are refreshed
  and its cached bytes survive a prune, whatever the entries say.
  `07-model-entries.json` states which of them serve — the only authority — so a
  listed repo with no entries is a candidate waiting on a promotion, and a repo in
  neither file is out of scope (docs/d212, d254).
- The canonical model list is `07-model-entries.json` — **this folder's
  own copy** (its manifest-refresh workflow is
  `llm-local-inference/refresh-llm-local-inference-manifest.md`). The pipeline
  never edits it — entries are hand-edited per the runbook (the one sanctioned
  write the retired `generate_vram_fit_tables.py` made is gone, d170).
- The folder boundary that separated this pipeline from its consumer is
  gone (docs/d113): it is a sub-spec of the unit, so the "consumed read-only
  here / owned there" split is an intra-folder rule about which script may
  write the model manifest, not a cross-unit contract.
- Everything is flat here — no `local-llm/` subfolder, and no import from a
  sibling unit; the only lib reads are this folder's own `lib/`
  (`log.py`, `hf-manifests/`, `curated/`); the hand-edited surfaces (03/05/07)
  sit at the folder root (docs/d254).
