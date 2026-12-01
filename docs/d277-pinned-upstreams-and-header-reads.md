---
id: d277
type: architecture-design
status: active
title: "d277 — the estimators cite pinned upstreams, and a header read never enters the hub cache"
parent: architecture
depends-on: [llm-local-bench-roofline, gguf-model-tooling]
references: [d053, d113, d170, d206, d254]
tags: ["roofline", "estimation", "provenance", "hf-cache", "gguf", "measurement"]
---

# d277 — the estimators cite pinned upstreams, and a header read never enters the hub cache

The roofline and the size-estimation tools derive their arithmetic from two
outside calculators, and until this record neither citation named a version, a
commit or a date. This record fixes the identity of both references, records what
each still supplies and what the newer of the two has stopped supplying, and
states the measured agreement between our grid and theirs. It also rules on a
question that had no owner: where the bytes of a header read belong when they
come off the network rather than out of the model cache. It decides nothing about
the constants themselves — they stay, and one of them is replaced only by a
measured coefficient.

## Status

Active. `llm-local-bench/roofline/README.md` carries the pinned table under
`## Upstreams`, and `llm-local-inference/gguf-model-tooling.md` carries the
cache rule under _Header bytes and the hub cache_.

## Problem

**A citation nobody can check.** `roofline/estimate.mjs` attributed its
utilization factors, its prefill MFU, its flash boost and `FLOPS_PER_PARAM = 2`
to "ai-leaderboard's HW Roofline", and its KV sizing and `--fit` placement to
"huggingface-estimate". Two prose attributions, no commit, no release, no date —
so a drifted upstream and a misread constant look identical from inside the
tree. The archived comparison (`docs/archive/comparison-with-huggingface-estimate.md`,
2026-07-25) is worse: it cites a path, `/reference/github/gdevenyi/…`, that no
longer exists on any host this repository is checked out on.

**The app it cites was rewritten.** The live ai-leaderboard calculator no longer
contains the numbers attributed to it. Whatever else that means, it means the
citation as written was already unfalsifiable when it landed.

**Nothing is verified against a run.** The constants have never been compared to
a measured `predicted_per_second`. `roofline/tests/` pins shape and monotonicity;
the measurement protocol in `llm-local-inference/offload-and-moe-tuning.md` reads
the server's own timings per cell, and is still a protocol with no probe and no
committed numbers.

**A header read had no home.** The retired parser fetched a GGUF header with an
HTTP range request; the retirement (d053, d170) left `extract.mjs` reading the
local cache only. Whether a remote header read may be cached, and where, was
never written down — and the answer is not "in the hub cache", which holds whole
artifacts.

## What each reference supplies, and its identity

| reference            | identity at this record                                                                  | supplies                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| huggingface-estimate | `bcc7f68`, 2026-07-19 (last upstream change; fetched again on 2026-11-27, nothing newer) | KV geometry — SWA pattern and lengths, recurrent layers, MTP tail exclusion — the quant byte table, mmproj exclusion, and the `--fit` placement the two split functions mirror       |
| ai-leaderboard.dev   | app 19.2.8, bundle `assets/index-VUsnU1Pn.js`, built 2026-11-25…30                       | decode utilization 0.85 / compute 0.50, prefill MFU 0.15 with the flash boost 1.08+log₂(ctx)/14 capped at 2.45, `FLOPS_PER_PARAM = 2`, the arithmetic-intensity check, the MTP shape |

Our roofline commit (`8491b99`, 2026-11-22) postdates the last
huggingface-estimate change, and the KV corrections in huggingface-estimate's
`8b8ed93` — MTP tail blocks excluded from the KV sum,
`attention.recurrent_layers` honoured over the `full_attention_interval` rule,
the exaone4/mellum SWA defaults — are present in `extract.mjs`. That side is
current, not stale.

The app has moved on. Its calculator scores a run through **per-engine
efficiency presets** and carries neither `flashAttention` nor any MFU:

| engine            | decode eff (min / nominal / max) | prefill eff (min / nominal / max) | `mtpEff` |
| ----------------- | -------------------------------- | --------------------------------- | -------- |
| physical roofline | 1 / 1 / 1                        | 1 / 1 / 1                         | 1        |
| vLLM              | .58 / .64 / .72                  | .85 / .92 / .98                   | .9       |
| SGLang            | .62 / .68 / .76                  | .88 / .94 / .99                   | .92      |
| llama.cpp (GGUF)  | .75 / .82 / .88                  | .70 / .78 / .85                   | .85      |

Three consequences, and they point in different directions:

- **decode agrees.** Our 0.85 sits inside llama.cpp's band, a hair above its
  nominal: two independent references, one number.
- **prefill does not.** Our 0.15 x flashBoost is 0.15–0.37 of peak against a
  nominal .78 — we are the conservative side, and nothing in the tree says which
  reference wins here.
- **`mtpEff` has no counterpart.** We model a prefix-acceptance gain
  (alpha 0.8, depth 3); the app derates the whole engine by .85. These are not
  the same quantity and are not comparable.

## What the two calculators say about one served row

Both run on tlalocayotl's hardware (RX 6900 XT 16 GB, Ryzen 7 5800X3D, 80 GB
RAM), on tlalocayotl's own memory bandwidth (38.4 GB/s) rather than the
reference's DDR4-3200 preset, at batch 512 rather than the reference's default
2048, and with the reference's layer split pinned to ours:

| row                                  | phase                  | roofline           | huggingface-estimate | delta |
| ------------------------------------ | ---------------------- | ------------------ | -------------------- | ----- |
| Qwen3.8-27B Q8_0, 32k, 31 GPU layers | decode, no speculation | 2.14 t/s           | 2.10 t/s             | 2 %   |
|                                      | cold prefill           | 60.4 min           | 124.5 min            | 2.06× |
| Qwen3.6-35B-A3B Q8_0, 32k            | decode                 | 34.9 t/s           | 36.9 t/s             | 6 %   |
|                                      | cold prefill           | 3.4 min            | 5.0 min              | 1.5×  |
|                                      | placement              | 14 GPU + 26 hybrid | 16 GPU + 24 hybrid   | —     |

Decode is the number the fleet buys on, and it agrees. Prefill's factor of two
has two named causes, both visible in source rather than argued: we always apply
the flash-attention boost while the reference's run had it off, and the reference
charges attention FLOPs at 12288·T² for **every** trunk layer where we charge
2·attnElems·T² on the KV layers only.

The earlier 5-versus-31-layer gap on the dense row is not a disagreement about
the roofline: it is the reference's activation workspace against a placement
budget that reserves none. Its `calcActivations` is `batch x (n_embd x n_layer +
the summed FFN widths) x 4` bytes plus the shared expert, so the term scales with
the batch the row is served at:

| row                        | batch 512 | batch 2048 |
| -------------------------- | --------- | ---------- |
| Qwen3.6-35B-A3B, 3B active | 0.51 GiB  | 2.03 GiB   |
| Qwen3.8-27B, dense         | 2.75 GiB  | 11.81 GiB  |

Ours is the optimistic side there, and 31 versus 28 layers on one row is a real
difference in whether a row loads.

## The hub cache is for whole artifacts

`blobs/<etag>` is content-addressed and `snapshots/<rev>/<file>` resolves to it
by name, so a truncated file under that name is indistinguishable from a
complete one to every reader — llama.cpp mmaps it, `50-verify-cache.py` sees the
revision it asked for, and `huggingface_hub`'s `scan_cache_dir` reports nothing.
A partial download
exists in the cache only as `<etag>.incomplete`, which means "resume from this
offset" to the downloader and is reported as a defect by `upkeep.py`.

**A header read off the network writes its bytes to scratch, keyed by repo and
revision, and never into the cache.** A file's byte count — the one exact number
the estimators want — needs no body at all, because the manifest listing carries
`size` and `x-linked-size`.

## A header read costs seconds, not gigabytes

Measured on the rows that have no facts, through `@huggingface/gguf`'s range
reader against the Hub's `resolve/` URL:

| read                                   | what came back                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Inkling 2 Mini IQ3_S, whole header     | 5.7 s, 704 tensor infos, `general.architecture = inkling2_loop`                                 |
| DeepSeek-V4.1-Flash shard 2 and 3      | 1.9 s each, 307 / 294 tensor infos, **6 metadata keys** (the split shards carry only their own) |
| the same shard URL via `ggufAllShards` | fails — "not starting with GGUF magic number" — on a file inside a subdirectory                 |

So a shard merge is ours to write: metadata from shard 1, tensor tables from
every shard, the same "one file per row" limit `extract.mjs` has today, now
paying for it in bytes fetched instead of bytes cached. Locally the header walk
is cheaper still — `lib/gguf_header.py`'s `ScalarsOnlyReader` opens a multi-GB
header in about 0.1 s against 5.4 s for the full reader — which is the shape a
remote reader wants: walk the field table by offset, fetch only the ranges the
next field starts in.

## Three served rows have no facts

`07-model-entries.json` serves 34 rows; `model-facts.json` holds 31. Missing:
`Inkling-2-Mini-GSQ-RCO-GGUF` (IQ3_S, single file, `inkling2_loop`),
`Qwen3.8-Flash-Next-GSQ-RCO-Coder-GGUF` (IQ1_M, 2 shards) and
`DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF` (IQ2_XXS, 6 shards under a
subdirectory). The extractor prints the rows it skipped on the run that writes
the artifact; the artifact keeps no record of them, so the count is the only
check that the grid still covers what the config serves.

Two of the three land where the reader is thinnest. `extract.mjs` sizes KV as
`head_count_kv x key_length` per cached layer and has no MLA branch, so a
`deepseek41` row's latent is unread — the formula was fixed once, in the retired
parser, and did not travel. And a looped row needs its `passes` array written by
hand: `passesOf` falls back to the identity list, so forgetting it estimates a
24-block model read once where the hardware reads 48 passes, with no error.

## Consequences

- A constant changes only against a measured cell, and the measurement is
  `timings.predicted_per_second` / `prompt_per_second` from an instrumented run —
  the protocol in `llm-local-inference/offload-and-moe-tuning.md`. Prefill is the
  constant a single run would settle, since the two references disagree there by
  a factor of two and decode does not.
- The roofline stays a cache-only reader until a range reader exists. When it
  lands it takes the scratch directory above; the extractor's "skipped and
  printed, not recorded" behaviour becomes a row it can always fill.
- `model-facts.json` is outside `lint.sh`, `test.sh` and `freshness.sh` alike, so
  the three missing rows pass review silently. That gap wants a `--check` that
  re-reads headers and diffs, plus a stamp in the artifact — the shape every
  other committed cache in the tree already has.

## Alternatives rejected

**Seeding `blobs/<etag>.incomplete` with a header prefix.** It works: the next
real download resumes from the offset, so the prefix is never re-fetched. It is
still wrong — the row is unservable from the cache, and every sweep that scans
for incomplete artifacts now reports a 2 MB defect that is meant to be there.

**Vendoring the reference's `calculations.js`.** A pinned copy would settle the
provenance argument permanently and cost an eight-thousand-line registry, its
own quant tables and its own tests, for six constants we can restate in a table.

**Leaving the attribution as prose.** That was the state, and the drift it
allowed is exactly what this record had to measure from scratch.

**Downloading a GGUF to read its header.** It works, it is what the prober does
for bytes it is going to keep, and it turns a five-second question into a
thirty-gigabyte one for every row not yet provisioned.

## Verification status

Ran for this record: both calculators against two served rows on tlalocayotl's
hardware parameters; the range reads and their timings against the Hub; the
mirror's history and the deployed bundle's contents. Not run: any instrumented
inference run, so every number here is calculator against calculator, not
calculator against hardware. The three fact-less rows were not extracted — the
cache this worktree has access to does not hold them.
