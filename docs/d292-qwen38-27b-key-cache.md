---
id: d292
type: module-design
status: active
title: "d292 — the Qwen3.8-27B key cache: one family quantizes it, on a measurement"
parent: llm-local-inference
depends-on: [llm-local-inference]
references: [d206, d285, d197, refresh-llm-local-inference-manifest, gguf-model-tooling]
tags: ["gguf", "generator", "kv-cache", "quantization", "qwen38", "vram"]
---

# d292 — the Qwen3.8-27B key cache

d206 removed the `cache-type-k` knob: quantizing keys is the half of the KV trade
that moves KLD, and no row carried a measurement that paid for it. One family
does now. This record adds the key back for exactly that family, and states what
is still unmeasured.

## Problem

The `Qwen3.8-27B` rows — byteshape's IQ4_XS and unsloth's seven quants — serve the
fleet window of 128000 because their weights claim more than half of the 16 GiB
card (d285), so what their header allows is not what the card holds. Their KV
cache is the rest of the bill, and its key half is paid at `f16` while the value
half is already `q8_0`: at that window the keys are 3.91 GiB of `f16` against
the values' 2.08, and the whole cache is 5.99 GiB. At `q8_0` the keys are 2.08
GiB, the cache 4.16 — 49 KiB per token becomes 34, and 1.83 GiB comes back on a
card where nothing else is compressible.

Only 16 of the model's 65 blocks carry a KV cache at all: `qwen35` is hybrid, and
the other 49 write a linear-attention state no cache type touches. That is why
the arithmetic has to decide this rather than a rule of thumb — the same `q8_0`
buys in proportion to the attention blocks a family has:

| family               | arch       | attn/total blocks | K `f16`  | K `q8_0` | returned |
| -------------------- | ---------- | ----------------- | -------- | -------- | -------- |
| `Qwen3.8-27B`        | `qwen35`   | 16/65             | 3.91 GiB | 2.08 GiB | 1.83 GiB |
| `Qwen3.8-Flash-Next` | `qwen4exp` | 12/48             | 1.46 GiB | 0.78 GiB | 0.69 GiB |
| `Qwen4-35B-A3B`      | `qwen4exp` | 11/41             | 1.34 GiB | 0.71 GiB | 0.63 GiB |

The other two families are why this stays a per-row key: neither is KV-bound, so
what they would buy is 0.6–0.7 GiB at a window the card already holds — a
quality class bought for less than a gigabyte. The numbers are
`llm-local-inference/roofline/model-facts.json` at the served window, not a
measurement.

## Decision

- `cache-type-k` is an entry key with default `f16`, symmetric with
  `cache-type-v` (d206). The eight `Qwen3.8-27B` rows write `q8_0`; no other row
  does.
- The generator emits `--cache-type-k` on every row, and `--spec-draft-type-k`
  from the same key where it leaves `f16`: target and draft contexts stay one
  edit (d206).
- The drafter's key is not a separate decision. The sidecar is a `Q4_0` MTP head
  whose own cache is one block, so its share of the win is negligible and its
  agreement with the target is the whole reason the pair moves together.

## Consequences

- **The margin is free VRAM, not a bigger window.** The rule that picks 128000 is
  a weights rule (d285), so the 1.83 GiB goes to activations, to the second slot
  a `--parallel 2` row would want, or to the host-side `--cache-ram` spill
  shrinking with the same types — it does not raise the advertised context.
- **The roofline agrees only after a re-probe.** `llm-local-inference/roofline`
  reads `cache-type-k` from the entry and prices it, so an estimator run on a
  host holding the cache matches the served layer. The committed
  `model-facts.json` carries no `cacheTypeK` until then, the estimator falls back
  to `f16`, and its `Qwen3.8-27B` rows over-count KV by the 1.83 GiB above. That
  artifact is probe-written; this record does not hand-edit it.
- **Every other row states `--cache-type-k f16`.** The layer says what it
  allocates instead of inheriting a default, which is also what the value flag
  already did — a row that drops the key visibly falls back rather than silently
  changing meaning.

## Verification status

The VRAM arithmetic is a projection from committed GGUF facts, not a
measurement. Two checks are owed on a serving host before this is settled:

- **Load, not just math.** `q8_0` keys need the flash-attention kernels
  (`--flash-attn on` is in the macro) and the Vulkan backend has to accept the
  type for `qwen35`. At the macro's `--log-verbosity 5` llama.cpp says which
  cache it allocated: a silent fallback to `f16` would leave the rows serving
  what they served before behind a flag that lies.
- **Quality class.** Keys are the half of the KV trade that moves KLD, so these
  rows enter the quality-affecting class of `offload-and-moe-tuning.md`:
  `temperature 0`, fixed seed, identical weights, greedy output compared with the
  `f16`-key reference. A diff makes the cell its own class, and a KLD run decides
  whether the key stays.

Reverting is one key: a row that drops `cache-type-k` inherits `f16`.

## Alternatives rejected

- **A blanket `q8_0` key on every row that quantizes values.** The five
  value-quantized rows outside this family are all `Qwen4-35B-A3B`: a blanket
  flag moves them into a quality class for 0.63 GiB at a window the card already
  holds.
- **A family macro (`${qwen38}`) instead of a row key.** Two lines and no
  generator change, but the same macro spans `Qwen3.8-Flash-Next` — which the
  table says should not move — and a flag in `__argv` is invisible to the
  curation rules and to the roofline, so the row stops saying what it serves.
- **`q4_0` keys, or the `f8_e4m3` the build's help lists.** `q4_0` turns a
  1.83 GiB win into 2.4 GiB at a KLD cost nothing here has measured, and the
  extra 0.6 GiB changes nothing about what fits. `f8_e4m3` is 1 byte per element
  against `q8_0`'s 1.0625 — about 0.1 GiB at this size, which is not a decision.
- **Keeping d206's blanket ban.** It was written when no row had a card it could
  not fill. Its rule is narrowed rather than dropped: a row quantizes keys only
  against a measurement, so the "knob that must never move" becomes a knob with
  one measured home.
