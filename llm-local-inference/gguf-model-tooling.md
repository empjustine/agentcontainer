---
id: gguf-model-tooling
type: module-design
status: active
title: "GGUF model tooling — manifest tooling; the size-estimation pass retired"
parent: llm-local-inference-cache
tags: ["reference", "gguf", "tooling"]
---

# GGUF model tooling

> **Status:** the size-estimation pass is retired outright (docs/d053, then
> d170): `generate_layer_cards.py`, `estimate_active_params.py`,
> `fit_analysis.py`, `generate_vram_fit_tables.py` and the
> `gguf-vram-fit-estimates.md` tables they fed are gone, along with the
> `model-sizes.mjs` footprint/order pass. The committed HF manifests
> (`lib/hf-manifests/`, written by the one live tool below) are now also the
> generator's param-count and quant-display source: total params come
> from the manifest's BF16 (fallback F16) main-GGUF size ÷ 2, and the display
> rules (BF16/F16 hidden at ≥4B; the four cheapest quants dropped below 4B, top
> two kept) are evaluated there. The estimator behind the retired tables was
> [`gdevenyi/huggingface-estimate`](https://github.com/gdevenyi/huggingface-estimate).
> The archived-tool sections below are kept as reference history.

This repository contains tools for working with GGUF model files for local
llama.cpp inference. They share two design constraints:

1. **They read only the GGUF header (metadata scalars + tensor-info section)
   and never load tensor weights into memory**, so they run cheaply on any
   machine with a local Hugging Face cache.
2. **PyPI dependencies over hand-rolled code, consumed via PEP 723 inline script
   metadata + `uv run`** (the established `upkeep.py` pattern).
   The `gguf` package (ggml-org) supplies the authoritative `GGML_QUANT_SIZES`
   table and header reader — killing the stale-table bug class outright (e.g.
   the unknown UD-Q8_K_XL quant type of earlier hand-copied tables) — and
   `huggingface_hub` supplies pagination/token-auth/retries for anything that
   talks to the Hub. Tested versions are recorded in each tool's PEP 723
   header; a `gguf` bump can change quant-type coverage, so the archived
   tools' unknown-type warning (its drift canary) has no replacement yet —
   `gguf_context_length.py` reads only the header scalars it reports (its
   `ScalarsOnlyReader` skips tensor materialization and the array payloads,
   walking their byte spans instead), so neither a quant type nor a tokenizer
   size newer than the pinned enum assumes can fail it; a metadata field type or
   a GGUF version it cannot parse still does. The one thing it does read from the
   tensor table is each tensor's DIMS: their product is the parameter count the
   size estimate needs, and a shape needs no dtype enum (d276).

| Tool                        | Purpose                                                                                                                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate_layer_cards.py`   | Extract per-tensor (layer) names/sizes and render markdown "layer cards"                                                                                                                                                                                 |
| `fit_analysis.py`           | Compute how many layers must be evicted to CPU to fit a GPU budget                                                                                                                                                                                       |
| `estimate_active_params.py` | Measure total and per-token ACTIVE parameter counts / bytes from the GGUF header                                                                                                                                                                         |
| `10-fetch-hf-manifests.py`  | Persist HF repo file listings (to `llm-local-inference/lib/hf-manifests/`), mirror each repo's README to `model-cards/`, and audit each configured `--hf-file` against llama.cpp's implicit `repo:quant` → file heuristic                                |
| `scan_cache_coverage.py`    | **PoC/MVP** — diff the HF cache against `07-model-entries.json`: repos with zero coverage, listed repos with extra cached quants, ambiguous `bpw`/multi-quant filenames (header-free; see `llm-local-inference/refresh-llm-local-inference-manifest.md`) |
| `gguf_context_length.py`    | read `general.architecture` / `context_length` / `general.name` from a GGUF header via the PyPI `gguf` package (no weights loaded); the read-only preview — the artifact `lib/gguf-facts.json` is recorded by `40-provision-models.py` (d254)            |

All consume the same canonical model list in
`llm-local-inference/` (generator owner; file in `lib/`) that drives
`config.d/10-local-llm-inference.yaml` (via `30-curate.mjs` + `80-generate-config.mjs`).

### Header bytes and the hub cache

The hub cache holds **whole artifacts**. `blobs/<etag>` is content-addressed and
the snapshot symlink resolves to it by name, so a truncated file under that name
is indistinguishable from a complete one to every reader — llama.cpp mmaps it,
and `50-verify-cache.py` sees the revision it asked for. A partial download lives
in the cache only as `<etag>.incomplete`, which means "resume from this offset"
to the downloader and is reported as a defect by `upkeep.py`.

So header bytes that come off the network — the `Range` read of a `resolve/` URL,
see docs/d277 — go to scratch keyed by repo and revision, never into the cache.
Seeding `.incomplete` with a header prefix would work mechanically (the next real
download resumes from it) and is still wrong: the row stays unservable, and every
cache sweep then reports a broken artifact. A file's byte count needs no body at
all — the manifest listing carries `size` / `x-linked-size`
(`10-fetch-hf-manifests.py`).

### Shared code policy

There is deliberately **no shared Python library**. The remaining shared
surface between the GGUF-header tools (`read_gguf_header`, `tensor_bytes`,
`bare_repo`/`revision`, cache resolution, `BLK_RE`) lived in
`generate_layer_cards.py`, which the others imported directly (`import
generate_layer_cards as glc`); with that tool retired, the helpers are owned
by the remaining consumers' own copies. A dedicated `gguflib.py` was evaluated
and rejected: extraction would be churn without a third independent consumer.
The guardrail stands: single-purpose CLIs over shared code — not a mega-tool
with subcommands (that consolidation pattern already failed once).

`upkeep.py` (HF cache maintenance) stays standalone by design: a
different concern, no GGUF parsing.

### `07-model-entries.json` — cross-language contract

The flat, llama.cpp-shaped schema is consumed by the JS rules module
(`llm-local-inference/lib/curation.mjs`, read by 30-curate and 80-generate-config)
and, until they retire, the Python tools
(this directory). Keys:

| Key                                     | Meaning                                                                                                                                                                                                                                                                                                                                        | Generator flag                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `hf-repo`                               | `org/repo:revision` (revision = quant tag)                                                                                                                                                                                                                                                                                                     | `--hf-repo`                             |
| `hf-file`                               | exact GGUF filename (load-bearing: see `10-fetch-hf-manifests.py`)                                                                                                                                                                                                                                                                             | `--hf-file`                             |
| `mmproj`                                | **override only** — the generator takes the repo's BF16 projector from the hf-manifest (F16/Q8_0 accepted with a warning, d197)                                                                                                                                                                                                                | `--mmproj`                              |
| `image-min-tokens` / `image-max-tokens` | vision-only token budget for a row whose repo ships a projector; optional — an absent pair means the generator default (1024), set only when the family deviates (gemma-4: 1120)                                                                                                                                                               | `--image-min-tokens/--image-max-tokens` |
| `model-draft`                           | optional drafter sidecar GGUF (same snapshot as `model`); the generator emits `--model-draft` plus the row's `spec-type` (`draft-mtp` by default) — auto-inference of the spec type only happens on the `--hf-repo` path (d206)                                                                                                                | `--model-draft`                         |
| `speculation`                           | `false` switches the launch off while the drafter stays declared: `model-draft`/`spec-type` remain the artifact record (provisioned, unprunable), and no spec flag is emitted. Any other value fails generation (d206)                                                                                                                         | none                                    |
| `cache-type-k`                          | key-cache quant, same value set as `cache-type-v`; optional, default `f16`, and the one key a record has to justify: quantizing keys is the half of the KV trade that moves KLD, so only the family a measurement names writes it — the eight `Qwen3.8-27B` rows, whose KV cache is what fills a 16 GiB card at the served window (d292, d206) | `--cache-type-k`                        |
| `cache-type-v`                          | value-cache quant (`f32 f16 bf16 q8_0 q4_0 q4_1 iq4_nl q5_0 q5_1`); optional, default `f16`; the drafter's cache follows either type (`--spec-draft-type-k` / `--spec-draft-type-v`)                                                                                                                                                           | `--cache-type-v`                        |
| `ctx-size`                              | optional ceiling: the window served is the GGUF header's `context_length` from `lib/gguf-facts.json`, capped at 262144; a written value can only lower it                                                                                                                                                                                      | `--ctx-size`                            |
| `parallel`                              | 1 or 2; optional, default `1`                                                                                                                                                                                                                                                                                                                  | `--parallel`                            |
| `__argv`                                | family macro reference (`${qwen36}` …) + literal extra flags; llama-swap expands `${…}` at load; omit when empty                                                                                                                                                                                                                               | verbatim                                |

`lib/gguf-facts.json` (not a table column) is the second committed input: the
per-repo GGUF header facts — `arch`, `ctx-native` and `params`, the last summed
over a split model's shard group — pruned to the files the table serves, written
only by `40-provision-models.py`, normalized (sorted, integers, no timestamp) so
a refresh diffs only moved facts. A repo whose served files disagree drops to a
per-file map under `files` (d197). Only a split's FIRST shard states
`general.architecture` and the context — llama.cpp writes the model's KV block
there and leaves the rest with the `split.no`/`split.count`/`split.tensors.count`
keys — so a later shard is data-only: it contributes its own tensor table to
`params` and is not a missing file. A split whose trailing shard the repo
publishes under another name is served from that file and the count skips it
(the DeepSeek Coder's Engram table is shard 6 of 6, and not a resident weight;
the Qwen4 GSQ-RCO cards publish it as `ngram/<model>-ngram-<TAG>.gguf`). An
upload that publishes the table in more than one build serves the highest
precision `TABLE_QUANT_PRIORITY` names — the lookup costs the same one row per
token at either size, so more precision is strictly more model — and the shard
never rides the manifest's file order. A small-first-shard's metadata-only
shard holds no tensor and adds zero. A shard
the cache does not carry leaves `params` out and is reported, so a short count
never reads as a smaller model.
`params` appears for a repo once its bytes have been provisioned — the artifact
is a measurement, never a hand estimate — and until then the size estimate
answers from the quant ladder and the Hub's parse (d276).

The `size-gb`/`size-parts` footprint fields and the `active-b.json` slug
companion are retired (docs/d053's fields were stripped by d170; model ids are
`[<mmprojMode>-]<hf-repo>` (ctx and active-b slugs both retired, d170), and total params are computed from the
committed hf-manifests instead of a table column).

---

## generate_layer_cards.py

For every model entry with a locally cached GGUF file it resolves the file in
the local HF cache (`HF_HUB_CACHE` / `~/.cache/huggingface/hub`, in the
`models--org--repo` layout), extracts each tensor's name/shape/quant type/size
from the header, and writes one **layer card** per repo at
`llm-local-inference/model-cards/<org>/<repo>.layers.md`.

- Tensor names are **architecture-level and identical across quants**, so quants
  of the same repo are grouped into one card; per-tensor sizes are listed per
  quant.
- If an entry carries `extraArgs` containing `--override-tensor '<pattern>=DEVICE'`,
  the pattern is audited against the real tensor names using llama.cpp's exact
  semantics — `std::regex_search` on the full tensor name, first match wins
  (`src/llama-model-loader.cpp`) — and a match report (matched layers, bytes
  moved, accidental non-`ffn_*` matches) is appended to the card.

Exit code 0 if at least one card was written, 1 otherwise.

Headers are read via `gguf.GGUFReader` from the PyPI `gguf` package
(memory-mapped). A small subclass skips ARRAY field _contents_ (tokenizer
vocab/merges — seconds per element-wise view otherwise); scalar fields and
tensor infos use the base reader untouched. Per-tensor byte sizes come from
`gguf.constants.GGML_QUANT_SIZES` (`type_size/blck_size` per element), the
table that tracks llama.cpp releases.

## fit_analysis.py

Computes, for the **dense** models in `07-model-entries.json`, how many
layers must be evicted from GPU to CPU so that weights + KV cache +
activation/batch workspace + runtime overhead fit inside a GPU budget
(default 15 GiB).

Method, per dense model/quant with a local GGUF file:

1. Read the GGUF header (metadata + tensor infos) — no weights loaded.
2. Compute weight bytes per block and per block's ffn-only subset, plus the
   fixed non-block weights (token_embd/output/norms) that a layer override
   cannot touch.
3. **KV cache**: llama.cpp allocates KV per layer with per-layer
   `n_head_kv(il)` (0 for SSM layers in hybrids → zero-size tensors, see
   `src/llama-kv-cache.cpp`), so KV = n_attn_layers × 2 × kv_dim × 2B × ctx.
   K and V are always **f16** — KV quantization (`--cache-type-k/-v`) is no
   longer attempted; the tested dimension is context size alone:
4. **Activation workspace**: llama.cpp processes tokens in batches (`n_batch`),
   so the single-layer peak workspace is
   (2 up+gate + 1 down + ~5 attention/residual copies of `n_embd`) × `n_batch` × 2B,
   **not** ctx-sized.
5. **Solve**: evict the largest blocks (whole-block, or ffn-only like the
   `--override-tensor` pattern) until
   fixed + KV + act + overhead + remaining_blocks ≤ GPU budget.

Contexts (tool default): **32768 vs 65536 vs 131072**, KV fixed at f16/f16.

MoE models are skipped (architecture string contains `moe` or any `_exps`
tensor).

## estimate_active_params.py

Measures **total** and **per-token active** parameter counts straight from the
tensor shapes in the GGUF header, for every model entry in
`07-model-entries.json` (or a single `--gguf` file). This replaces the
hand-maintained marketing-style table in
`openai-completions-gfx1030/active-b.json`, whose values were copied from model
cards and drifted from reality.

### Active-weight semantics

A tensor counts toward the per-token active weight iff the decoder graph reads
it on every generated token. Classification mirrors llama.cpp's expert naming
(and `gdevenyi/huggingface-estimate` `calculations.js` `buildMoe` predicates):

| Tensor class    | Match                                                                                                                                                                                       | Active contribution                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Routed experts  | name contains `_exps.`                                                                                                                                                                      | elements × `expert_used_count / expert_count` (from GGUF metadata, not model-card claims) |
| Everything else | attention, norms, router (`ffn_gate_inp*`), shared experts (`*_shexp.*`/`*_chexp.*`), dense-layer FFN of leading-dense MoE archs, `token_embd`, output head, routing biases (`exp_probs_b`) | 100%                                                                                      |
| MTP tail blocks | `blk.N` with `N ≥ block_count − nextn_predict_layers`                                                                                                                                       | 0% — resident in memory but only executed by speculative decoding; reported separately    |

Leading dense layers need no special-casing: their plain `ffn_{gate,up,down}.weight`
tensors simply contain no `_exps.` and are counted fully. The same applies to
fused expert tensors (`ffn_gate_up_exps`) and grouped-routing metadata —
whatever the file declares is what gets measured.

Alongside element counts the tool reports **active GiB at the stored
quantization** (using the same GGML type table as `generate_layer_cards.py`).
For decode-speed purposes that byte figure is the more honest number: MoE
quants mix per-tensor types, so "3B active" and the bytes actually streamed per
token can disagree across quants.

The table compares the measured slug against the old `active-b.json` value;
divergences are flagged `<-- differs`. `--emit-slugs` prints a JSON object with
keys derived the same way the generator's `indexOf(slice)` matching expects
(repo basename minus `-GGUF`), ready to overwrite `active-b.json` after review.

### Known results (2026-06 cache)

- `GLM-4.7-Flash` (deepseek2 arch): 29.94B total, **3.90B active** → `04b`, not
  the tabulated `03b`. MLA + shared expert push the always-on weight up.
- `Muse-Glimmer-30B`: marketed "30B", header says **27.85B total** → slug `28b`.
- `Qwen3.8-27B`: carries a `nextn` MTP tail (0.42B) excluded from active →
  26.90B, same as its non-MTP sibling `Qwen3.6-27B`.
- `Ling-3.0-tiny`: 7.89B total, 1.38B active (8/128 experts) → `01b`.
  (Its UD-Q8_K_XL quant type was once outside the hand-copied type table,
  leaving the active-GiB column partial; the PyPI `gguf` table resolves it.)

## 10-fetch-hf-manifests.py

llama.cpp has **no quantization-to-file manifest**: given
`--hf-repo <org>/<repo>:<quant>` without `--hf-file`, it resolves the repo's
default branch to a commit (`GET /api/models/{repo}/refs`, prefers `main`),
lists the tree (`GET /api/models/{repo}/tree/{commit}?recursive=true`), then
picks a GGUF by a pure filename heuristic (`find_best_model`,
`common/download.cpp`): the quant tag must START at a token boundary (`^`, `-`,
`.` or `/`) and be followed by `.` or `-`, case-insensitively — `:F16` cannot
select a `BF16` file, `:Q4_XS` cannot select `IQ4_XS` (#31620). An underscore
is not a boundary: upstream added it and reverted it (#31639). Sidecars
(`mmproj`/`imatrix`/`mtp-`/`eagle3-`/`dflash-`/`dspark-`, plus the
n-gram/`engram` lookup table a Coder release publishes as `<model>-Engram-IQ4_NL.gguf`)
are excluded, sharded models resolve to shard `-00001-of-`, and the **first
match in tree order wins**. No tag defaults to trying `Q4_K_M` then `Q8_0`. The
table is excluded on purpose: it carries a quant tag it never selects, so it is
not an alternative quantization of the release it belongs to (docs/d238).

Because that is fragile (duplicate quants at different bpw, tag strings that
don't appear verbatim in filenames), this tool downloads the tree listing once
per repo and persists it as `llm-local-inference/lib/hf-manifests/<org>--<repo>.json`
(including the resolved commit), then re-implements the heuristic offline.

The audit checks the LABEL, not the served file. `80-generate-config.mjs` bakes each
entry's `--model` from the HF cache and `40-provision-models.py` fetches the
filename in `model`, so llama.cpp never runs `find_best_model` for these
entries: the `:quant` tells a reader which file the row serves, and the
committed manifests are still the generator's input for the parameter-count and
quant-display rules (d170). The audit fails on a tag whose pick is a different
file and on a configured file absent from the tree; a repo whose only
full-precision upload carries no tag (`XHToken`'s `Spark-X2.6-1.7B.gguf`) prints
`label-only` and passes, since no tag can select it.

The serving image's llama.cpp carries the boundary as well: `llama-server
--version` reports the build (`0.9.0-dev (build 1, commit 5d4c8ee)` on the pull
measured 2026-11-14, 216 commits past #31620), so a revived `-hf` path resolves
`:F16` to the F16 file there too. What remains unproven by this tool is an
image older than the fix — on such a build the tag really does select `BF16`,
and the version string, not the replica, is what settles it per host.

Network access goes through `huggingface_hub.HfApi` (`repo_info` for the
resolved `main` commit, `list_repo_tree(recursive=True)` for the tree) —
pagination, `HF_TOKEN` auth and retries included; `HF_ENDPOINT` overrides apply
as usual. Exit code 1 on any mismatch or missing file. Known findings (2026-06):
for `byteshape/Qwen3.6-35B-A3B-GGUF:Q4_K_S` the repo ships two Q4_K_S quants
(3.80bpw / 4.22bpw) and the heuristic picks the other one, so the `model` pin
is load-bearing. (A third bogus entry, `unsloth/Qwen3.8-27B-GGUF:Q3_K_S`
pinning `UD-Q3_K_XL` — a name that never contains `Q3_K_S` — was removed after
this audit caught it. The `LiquidAI/LFM3-1.7B-GGUF:F16` row, by contrast, was a
replica lag: the config was right and the audit's missing token boundary was
the bug.)

## gguf-metadata-parser.js

> Archived with the scrapped "huggingface environment"; no live consumers.
>
> A standalone Node script that fetches the header of a remote GGUF file via an
> HTTP Range request (first 100KB, redirects followed, 60s timeout) and extracts
> architecture metadata relevant for model selection: architecture, block count,
> embedding length, head_dim, attention head counts, expert counts, context
> length, feed-forward length, rope.* settings, plus estimated parameter counts
> (active/total) and KV-cache bytes-per-token (including MLA and hybrid-attention
> special cases).

Output is JSON with a `params` block and a `kvCache` block (with memory at
quarter/half/full context).

### Parameter estimation

`estimateParams` first checks a small table of canonical model names (Qwen,
GLM, Gemma, Devstral, Laguna); otherwise it falls back to an estimate from the
architecture fields (embedding + per-layer attention/FFN, with MoE handling
via expert counts).

### KV-cache estimation

`estimateKVCache` computes raw fp16-equivalent KV bytes per token:

- **MLA (DeepSeek2)**: KV is a compressed latent; only K is stored (no separate
  V), dimension = `kv_lora_rank + rope.dimension_count`.
- **Hybrid attention (Qwen3.5 style)**: some layers are recurrent with no KV
  cache; `full_attention_interval=N` or an explicit `attention.recurrent_layers`
  array determines the effective attention layer count.
- **Standard transformer**: separate K and V caches per layer.
