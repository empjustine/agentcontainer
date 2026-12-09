---
id: d285
type: module-design
status: active
title: "d285 — llama-server launch: reserve VRAM, and decide the window at generation time"
parent: llm-local-inference
depends-on: [llm-local-inference]
references:
  [d197, d199, d210, d220, llm-local-inference-offload, refresh-llm-local-inference-manifest]
tags: ["serving", "llama.cpp", "vram", "context", "llama-swap"]
---

# d285 — llama-server launch: reserve VRAM, and decide the window at generation time

This record corrects the launch halves that d197, d210 and d220 left to
`--fit on`, replaces the fleet's context policy with one the launch can actually
enforce, withdraws d220's physical-batch workaround, and sets the two span
shapes the model cards argue about. The sampling macros, the KV-cache decision
and the per-row projector/buffer placement are untouched.

## Status

Active. The macro, the generator and the committed fleet layer carry it. It also
withdraws d220's `--ubatch-size 2048`, whose reason was a llama.cpp misbehaviour
rather than the throughput trade that record describes, and moves the two span
shapes the model cards argue about to seven.

## Problem

Three settings were read as if llama.cpp reconciled them at launch, and it does
not reconcile any of them.

**A pinned window is never reconciled.** `--fit` reduces memory in three steps,
and its context step runs only when the user left `--ctx-size` at 0
(`common/fit.cpp`: `n_ctx_auto = cparams->n_ctx == 0`; with a number it logs
`context size set by user to N -> no change`). This generator always emits a
number — the model's header context, capped at 262144 — so on a card too small
for it the only lever left is spilling layers to the CPU. `-c 0` is not the
escape hatch either: `arg.cpp` turns it into `fit_params_min_ctx = UINT32_MAX`,
i.e. the full native window, pinned. And a fit that cannot meet its target is a
**warning**: `common_fit_params` catches its own exception and returns
`COMMON_PARAMS_FIT_STATUS_FAILURE`, and `common_init_result` loads the model with
the unfitted parameters anyway.

The cost of the old policy on the fleet's own 16 GiB card, from each family's
card-declared head layout:

| row                                              | KV per token | KV at 262144 | weights  | total   |
| ------------------------------------------------ | ------------ | ------------ | -------- | ------- |
| `byteshape/Qwen3.8-27B` (IQ4_XS, K f16 + V q8_0) | 48 KiB       | 12.0 GiB     | 12.2 GiB | ≈24 GiB |
| `byteshape/Qwen3.6-35B-A3B` (Q4_K_S, f16)        | 20 KiB       | 5.0 GiB      | 17.0 GiB | ≈22 GiB |

Both rows advertised `context: 262144` to callers at the same time (d197 made
the served window the widest honest one, and the advertisement followed the flag
rather than the card).

**The reservation was upstream's default, and was described as something else.**
`--fit-target 1024` is "target margin per device" — free device memory the fit
leaves behind — and 1024 MiB is its `common.h` default. `offload-and-moe-tuning.md`
read it as "activation headroom", which the fit already models as its `compute`
row. What the margin actually covers is what the measurement cannot: the
`unaccounted` row of driver and other-process memory, the backend's own
allocations outside the ggml buffers, and anything that grows after load (a
compositor, a browser, a second workload). `free` is sampled once, at load.

**Warmup was off.** `--no-warmup` removed the one real decode before clients
arrive — the step where a Vulkan allocation that looked fine at planning time
fails. Without it a mis-fit surfaces as a death on the first request (llama-swap
answers 502 and swaps) instead of a failed health check llama-swap reports as a
load error.

## Decision

- **Reserve 2048 MiB per device** (`--fit-target 2048`): double upstream's
  default, chosen as the smallest margin that leaves a second consumer room to
  grow. The fleet's card is shared, and the margin is the only place that is
  accounted for.
- **Floor the window** (`--fit-ctx 65536`): a row that ever leaves `--ctx-size`
  out cannot be silently served a window below the size local agentic work
  needs — the same number the heavy rows serve, so no row can land under it.
- **Warm up** (drop `--no-warmup`): a mis-fit fails the load, which llama-swap
  reports, instead of failing a request.
- **Write the defaults down** (d210's rule): `--jinja` and `--metrics` are now in
  the macro — tool use dies silently on a build without the first, and the
  offload procedure already reads `/metrics` — and `--log-verbosity 5` replaces
  `4`, which is `LOG_LEVEL_TRACE`; the fit's own reasoning is logged at DEBUG.
- **The window is decided at generation time.** A row whose served weights claim
  more than half of `FLEET_VRAM_GIB` (`KV_BOUND_WEIGHT_SHARE`) serves
  `KV_BOUND_CTX = 65536`; a row that leaves the card mostly free keeps the window
  its header states, capped at `CTX_CAP`. The emitted `--ctx-size` and the
  advertised `capabilities.context`/`metadata.contextWindow`/`maxTokens` are the
  same number, so a caller reads what the card was budgeted for.
- **The batch pair goes back to upstream's values, written down**
  (`--batch-size 2048 --ubatch-size 512`). The physical batch is what sizes the
  compute buffer, and the fleet's 2048 was a WORKAROUND, not a tuning choice: at
  a lower physical batch a request carrying images through `--mmproj`
  misbehaved, which made every multimodal projector row unusable. d220 recorded
  the change as "precision over speed" because that is what the diff looked like;
  the reason was a bug. The pair is emitted rather than dropped so the same two
  numbers cannot change under the fleet unnoticed (d210).
- **The two span shapes the cards disagree on run at seven** (`--spec-draft-n-max
  7` for `${SPEC_MTP}` and `${SPEC_DFLASH}`). The byteshape and JetBrains cards
  put MTP at 3 and dflash at 7; the fleet takes one number for both because the
  two types differ in how a drafter emits tokens, not in how far ahead it is
  worth looking, and the `p-min 0.8` gate — not the ceiling — is what stops a
  span early. `SPEC_MTP2` (Qwen4's head) and the two DSpark spans keep the
  vendor-measured depths they encode, which is a different fact: a measurement of
  one head, not a policy for a shape.
- **`--n-predict` leaves the argv**: llama.cpp's default `-1` already means
  "until the window is full", and a second copy of the context number can drift
  from the one beside it.

## Consequences

- The catalog's windows shrink to the row's budget: 35 of the 40 served rows drop
  from 128K–256K to 65536, and the four rows that leave the card mostly free
  (`gemma-4-12B-it-qat`, `gemma-4-E4B-it-qat`, `LFM2.5-VL-3B`, and the already
  64K `Inkling-2-Mini` rows) keep their header window. A caller pinning a context
  above 65536 on a heavy row now reads the smaller number from `/v1/models`
  instead of getting a slower model.
- The rule is coarse on purpose: it reads weights only, so a row whose weights
  fit but whose KV is large still lands on the fleet window rather than on the
  window it could hold. Refining it needs per-arch KV facts (attention layers, KV
  heads, head dim) in `lib/gguf-facts.json` — a header read, not an estimate —
  and the same budget arithmetic; that is the follow-up, not this record.
- One knob moves the policy: `FLEET_VRAM_GIB` plus the two window constants.
  A wider card re-derives every row from the committed manifests, offline.
- The reservation is paid for with layers: on a card that cannot hold the window
  plus the weights, `--fit` now spills fewer layers because the window it must
  fit is smaller.

## Verification status

`tests/prune-quant-display.test.mjs` pins the macro's new flags (and the absence
of `--no-warmup`), and walks the committed layer asserting that every row's
advertised context equals its emitted `--ctx-size`, that the heavy rows serve
`KV_BOUND_CTX`, and that a small row keeps its header window. The committed layer
is rendered on the serving host (the refresh procedure's last step); the recovery
here reproduced the generator's own output for every row the committed table
carries.

Not measured: this host's real `unaccounted` term. The reserve is a constant, and
the measurement that would move it is `llama-server`'s own
`memory breakdown [MiB]` table at load, sampled against the card between loads.

Not verified on this host: that the projector misbehaviour the 2048 batch was
working around is gone in the pinned build. One image request against any
`--mmproj` row is the check; if vision regresses, `--ubatch-size 2048` returns as
a macro edit and this record gains the reason back.

## Alternatives rejected

- **Raise the margin and keep the pinned native window.** The row spills every
  layer it can to the CPU and still cannot hold the KV cache; the catalog keeps
  advertising a window the card never had. Slower and no more honest.
- **Emit no `--ctx-size` and let `--fit` choose per host.** It is the mechanism
  upstream built, but the layer is a committed artifact: the served window would
  then differ per host while the file says one thing, and the advertised number
  could only be the `--fit-ctx` floor.
- **Keep the margin at upstream's 1024 and fix the rest.** The reservation is the
  half that answers an out-of-memory failure, and a shared card is exactly where
  upstream's dedicated-card default is wrong.
- **Amend d220's `--ubatch-size 2048` in the other direction.** d220 raised the
  physical batch to 2048 and accepted the compute buffer it costs. That trade
  priced a workaround as if it were tuning, and the workaround's premise — a
  projector failure below some physical batch — is what a fix removes; keeping it
  would have locked the fleet into the bug's shape.

## Amendment: the fleet window is 128000

The window constant moved from 65536 to 128000, and the fit floor moved with
it. 128000 is LFM2.5-8B-A1B's stated limit and sits just under the 131072 of the
other common 128K-class windows (LFM2.5-24B-A2B, gemma-4-E4B). The KV cache at
the new window is twice what this record budgeted (about 6 GiB on the 27B
families), so a host that cannot hold it pays in CPU-spilled layers exactly as
the Decision describes; every row whose weights cross KV_BOUND_WEIGHT_SHARE now
advertises 128000, and a row whose header is smaller keeps its header window.
