---
id: d276
type: module-design
status: active
title: "d276 — a parameter count is a measurement first, a quant ladder second, and the Hub's parse one vote"
parent: llm-local-inference
depends-on: [llm-local-inference]
references: [d170, d197, d199, d202, d230, d238, d254]
tags: ["gguf", "vram", "curation", "parameters", "quantization", "hub"]
---

# d276 — the parameter count and its evidence

This record owns how `llm-local-inference` decides _how many parameters a repo's
model has_, the number the display rules classify a model by. It is not the
display rules themselves (d199, d200, d202 own the thresholds) and it is not the
serving footprint: the bytes that must be resident are an entry's own file bytes,
which the committed manifest states exactly.

## Problem

`totalParamsB` read one file: a repo's largest main GGUF, divided by the
bytes-per-parameter of the full-precision tag its name ends with. Three things
were wrong with that, and all three were measurable on the committed tables.

**The predictor covers just over half the catalog.** 21 of the 50 repos in
`05-repos.json` ship no full-precision file at all — every `gemma-4-*-qat`
release, every `byteshape`, `JetBrains` and `ISTA-DASLab` upload, the DeepSeek,
Laguna and GLM priority builds. For those the rule returned `null`,
`pruneQuantDisplay` logged `cheap-quant pruning skipped`, and the small-model rule
never ran: the estimate was absent exactly where a quant ladder was the only
evidence there is.

**The predictor is a class, not a footprint.** A full-precision size says "how
big a two-byte copy would be". The number a serving decision needs is a model's
class (small or large: `SMALL_MODEL_VRAM_SHARE`, the projector ceiling), which
does not move when the quant does. Mixing the two readings is what made the rule
look precise and behave arbitrarily: a 27B at IQ1_S is 6 GB and still a 27B.

**A name is not a rate.** The bare-upload fallback read `XHToken`'s
`Spark-X2.6-1.7B.gguf` (3.42 GB) as 2-byte weights and reported 1.71 B; that
file's own tensor table says 1.976 B, so the reading was 13% high on the one repo
that has no tag to read. A quant tag is not a rate either: `byteshape` publishes
`IQ4_XS` at 4.14 bpw and at 5.64 bpw in the same repo, and a `UD-*` recipe is
retuned per model (measured across the fleet: `Q8_0` lands within 2%, `UD-Q2_K_XL`
spans 54%).

## Decision

### The sources are ranked, and each answer states which one it came from

`repoParamsEstimate` returns the count with `source`, `spread` and the files it
rejected. Nothing downstream has to guess how firm a number is.

**A measured header count is the answer.** `lib/gguf_header.py` sums every
tensor's dims — the element count is the product of a tensor's shape, which needs
no `GGMLQuantizationType`, so the reader still opens an artifact carrying a quant
newer than the PyPI enum — and `40-provision-models.py` records it in
`lib/gguf-facts.json` summed over a split model's weight shards. This is exact,
it costs no network, and it describes the bytes that actually serve. A missing
shard leaves the count out and is reported: a short count must not read as a
smaller model. The bytes that serve but are not weights stay out of it — a
trailing shard a repo publishes as its Engram table, and a small-first-shard's
metadata-only shard, which holds no tensor at all. That table is read from
storage, and this count sizes VRAM and RAM, so its rows cost disk rather than
the card.

**Otherwise the repo's own quant ladder votes, outliers excluded.** Each main
GGUF contributes `bytes × 8 ÷ bpw`. Three rates, in descending weight:

- a bpw the filename spells (`-4.14bpw.gguf`) is that repo's own measurement of
  that file, weight 1;
- a tabulated rate from `QUANT_BITS_PER_WEIGHT` (`lib/model-entries.mjs`),
  calibrated from this fleet's own full-precision-plus-quant repos, weighted by
  `1 ÷ (1 + 10 × spread)` — the spread IS the weight, so a per-model-tuned recipe
  is a weak witness rather than a wrong one;
- the full-precision reading (d202's rule, unchanged) contributes weight 1 by tag;
  the name-less bare upload contributes 0.15, because it is a name-less guess.

The pooled answer is the weighted mean over the witnesses that survive the gate.
The gate is `PARAMS_OUTLIER_TOLERANCE` (20%) **plus the witness's own measured
noise**: a `UD-*` rate is not an outlier for moving by half its own value, a
`Q8_0` is. An excluded file is named in the log, never silently dropped — the
cases names cannot cover (a shard group with an n-gram table appended, a pruned
"effective-bpw" release, a projector whose name dodged `isSidecarFile`) are
exactly the ones arithmetic can.

**The Hub's parse is one vote.** `10-fetch-hf-manifests.py` records the `gguf`
block (`total`, `totalFileSize`, `architecture`) on the refresh that already owns
repo metadata (d230), and the pair is only counted when `totalFileSize` resolves
to a main weights group. The Hub — like a repo owner — can pick the wrong GGUF:
for `ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder` it parsed the Engram
table (110.6 GB, 196.6 B parameters), and only the size match catches it. Its
weight is 0.6: one verified witness, never an oracle.

**Nothing to size on stays unsized.** A repo whose only rate nothing measured and
whose Hub block is absent keeps every row, exactly as d170 states (unsized keeps,
never guesses).

### What does not change

The row rules stay measured on their own bytes (`bytesVramShare`), because a
GGUF's size IS the bytes that must be resident. The floors stay: never hide the
last full-precision row of a repo, never cut below `CHEAP_QUANT_KEEP_MIN`. A
parameter count decides a class, never a footprint — d199 and d202's rejection of
a per-quant "fits the card" rule stands.

## Consequences

On the committed tables the catalog is unchanged: 34 curated entries, no curated
file and no `config.d` layer moves, because every repo the new estimate sizes is
either large or has too short a ladder to cut. What changes is the log: 32
candidate repos carry a count where 21 of them had `null`, each with its source
and band.

**The measured counts land on the next provisioned run.** `lib/gguf-facts.json`
carries `params` only for files that have been provisioned — it is written from
the bytes by `40-provision-models.py`, and a hand value there would be a second
home for a header fact (d197). Until that run, the ladder and the Hub's parse
answer for every repo, and the offer's `source` says so; after it, the same
repos report `measured` and the estimates only ever disagree in the log.

Accuracy that may honestly be claimed:

- a measured header count is exact;
- a ladder median lands within 10% of the Hub's count on 13 of the 21 previously
  unsized repos, within 20% on 19 of 21, and is 2× off exactly where a release's
  name misdescribes its tensors (the pruned `GSQ-RCO` coders, where the measured
  count is exact and the ladder is the wrong instrument);
- a repo whose n-gram table lives INSIDE each quant's shard group
  (`unsloth/DeepSeek-V4.1-Flash-1017`) reads high or low by whatever that table
  contributes, because its bytes are counted at the quant's rate. The band
  reports the disagreement, the Hub's count and the measured header settle it;
  nothing in the ladder can know it on its own.

## Alternatives rejected

**Fit `bytes = params × bpw/8 + overhead` across the ladder.** A regression
recovers a fixed-precision table's contribution as the intercept, which would
address the `SOLVE*` limitation above. It was rejected as the first move: with
the fleet's UD ladders the table's own rate is the larger unknown, so the fit
sharpens a number whose input is wrong, and a reader can check a median and a
gate by hand but not a least-squares fit.

**Trust the Hub's count alone.** Exact whenever the Hub parsed a weights file,
and therefore tempting — but the Engram case proves the failure is silent, and
its `totalFileSize` is only interpretable against the manifest the ladder already
reads.

**Keep the full-precision rule and accept the nulls.** d170's floor would then
apply to 42% of the catalog: no small-model cut, no projector ceiling, on repos
whose quants are their whole evidence.

**Copy llama.cpp's published bpw table.** Rejected in favour of the measured one:
the fleet's own files give 4.96 for `Q4_K_M` where the publisher's table says
4.85, and the fleet's figure is the one its repos actually came out at. The table
is re-derived by taking, for every repo publishing both a quant and a
full-precision build, `quant bytes ÷ full-precision bytes × 16`, then the median
and the max/min spread per tag.

## Files touched

- `llm-local-inference/lib/gguf_header.py` — the tensor-dims sum, `params` in
  `header_facts`, `shard_group`.
- `llm-local-inference/40-provision-models.py` — the shard-group sum into
  `lib/gguf-facts.json`.
- `llm-local-inference/lib/model-entries.mjs` — `QUANT_TOKEN_RE` (moved from
  `20-propose-entries.mjs`), `QUANT_BITS_PER_WEIGHT`, `quantBitsPerWeight`.
- `llm-local-inference/lib/curation.mjs` — `repoParamsEstimate`,
  `PARAMS_OUTLIER_TOLERANCE`, `loadGgufFacts`, and the display rules reading them.
- `llm-local-inference/10-fetch-hf-manifests.py` — the `gguf` block in each
  committed manifest.
- `llm-local-inference/20-propose-entries.mjs`, `30-curate.mjs` — the offer's
  `params estimate` line and the prune notes' provenance.
- `llm-local-inference/lib/hf-manifests/*.json` — refreshed, `gguf` added.
- `llm-local-inference/tests/params-estimate.test.mjs`,
  `llm-local-inference/tests/gguf-facts.test.sh` — the new cases.

## Verification

`./node-run.sh --test llm-local-inference/tests/params-estimate.test.mjs` and
`sh llm-local-inference/tests/gguf-facts.test.sh` pin the ladder, the gate, the
sidecar rejection, the header sum and the shard sum. `./lint.sh` and `./test.sh`
are the repo gates; a synthetic 1565-parameter GGUF proves the measurement
without a download.
