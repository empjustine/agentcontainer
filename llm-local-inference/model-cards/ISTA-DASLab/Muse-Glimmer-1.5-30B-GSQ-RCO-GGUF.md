---
base_model: meta-models/Muse-Glimmer-1.5-30B
base_model_relation: quantized
pipeline_tag: image-text-to-text
library_name: gguf
license: apache-2.0
tags:
  - gguf
  - gsq
  - rco
  - quantization
  - mixed-precision
  - ist-daslab
  - dense
  - muse-glimmer
---

<div align="center">

<a href="https://github.com/IST-DASLab"><img src="assets/banner.webp" alt="Muse-Glimmer-1.5-30B, GSQ-RCO dynamic non-uniform GGUF" width="100%"/></a>

<br/>

# Muse-Glimmer-1.5-30B &middot; GSQ-RCO GGUFs

**Non-uniform GGUF quantizations** of a 30B-parameter dense multimodal transformer, produced with **GSQ** and **RCO**.

[![arXiv: GSQ](https://img.shields.io/badge/arXiv-GSQ_2604.18556-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2604.18556)
[![arXiv: RCO](https://img.shields.io/badge/arXiv-RCO_2605.00649-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2605.00649)
[![GSQ code](https://img.shields.io/badge/code-GSQ-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/GSQ)
[![RCO code](https://img.shields.io/badge/code-RCO-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/RCO)
[![DASLab](https://img.shields.io/badge/DASLab-GitHub-101048?logo=github&logoColor=white)](https://github.com/IST-DASLab)
[![license](https://img.shields.io/badge/license-Apache_2.0-19a34a)](#license)

</div>

![Base model vs GSQ-RCO quants on AIME25, GPQA-Diamond and LiveCodeBench v6](assets/plots/Muse-Glimmer-1.5-30B-benchmarks_bars.png)

---

## Overview

This repository provides GGUF quantizations of **[Muse-Glimmer-1.5-30B](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)** in four builds: **IQ2_XS (2.50 bits per weight), IQ2_S (2.75), IQ3_XXS (3.00) and IQ3_S (3.24)**. In contrast to uniform quantization, which applies a single quantization type to all weight tensors, each model here assigns a separate quantization type to every tensor. The assignment is obtained by a gradient-based search that allocates precision according to per-tensor sensitivity, subject to a total size budget. The resulting files are standard GGUF.

Muse Glimmer 1.5 is a **dense causal transformer of 29.6B parameters** with a perception encoder of about 1.8B parameters for image and video input. Its 52 layers repeat a pattern of three sliding-window layers (window 2048, RoPE) followed by one global attention layer without positional encoding; every layer uses gated attention with 32 query and 2 key-value heads, and a SwiGLU feed-forward network of width 19,968. The context window exceeds 1M tokens. The search assigns a quantization type to each of the 313 projection matrices of the language model: the query, gate and output projections of the attention and the three feed-forward projections of every layer, and the output head.

The token embedding is kept at BF16 in every build. llama.cpp keeps it in system memory, so it takes no VRAM. See [Token embedding](#token-embedding).

> **Method summary.** GSQ provides accurate low-bit scalar quantization of each tensor at a given quantization type; RCO assigns the per-tensor quantization types under a size budget. Together they yield a non-uniform GGUF at the requested size.

| Method                                                                                                                          | Description                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GSQ (Gumbel-Softmax Quantization, [paper](https://arxiv.org/abs/2604.18556), [code](https://github.com/IST-DASLab/GSQ))         | Post-training scalar quantization that jointly learns the per-coordinate grid assignments and the per-group scales via a Gumbel-Softmax relaxation. GSQ closes most of the gap between scalar and vector quantization at 2 to 3 bits while remaining deployable in standard scalar formats such as GGUF.                             |
| RCO (Riemannian Constrained Optimization, [paper](https://arxiv.org/abs/2605.00649), [code](https://github.com/IST-DASLab/RCO)) | Assigns one of K quantization types to each of N tensors under a total size budget. The budget constraint is reformulated as a smooth Riemannian manifold in logit space, which permits gradient-based optimization directly on the task loss while enforcing the budget exactly, without constraint-specific hyperparameter tuning. |

Both methods were developed at the [Deep Algorithms and Systems Lab (DASLab)](https://github.com/IST-DASLab), Institute of Science and Technology Austria.

---

## Available files

Each build is one GGUF file named after its quantization identifier, `Muse-Glimmer-1.5-30B-GSQ-RCO-<ID>.gguf`. The bpw is the average bit-width over every tensor of the language model except the token embedding, **26.51B weights**; the vision projector and the speculative-decoding draft are separate files and not counted.

| File                                        | bpw  | On GPU   | Embedding | Size     | Notes                                   |
| ------------------------------------------- | ---- | -------- | --------- | -------- | --------------------------------------- |
| `Muse-Glimmer-1.5-30B-GSQ-RCO-IQ2_XS.gguf`  | 2.50 | 8.30 GB  | 2.69 GB   | 10.99 GB | Smallest                                |
| `Muse-Glimmer-1.5-30B-GSQ-RCO-IQ2_S.gguf`   | 2.75 | 9.12 GB  | 2.69 GB   | 11.81 GB |                                         |
| `Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf` | 3.00 | 9.94 GB  | 2.69 GB   | 12.63 GB |                                         |
| `Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_S.gguf`   | 3.24 | 10.75 GB | 2.69 GB   | 13.44 GB | Largest                                 |
| `mmproj-Muse-Glimmer-1.5-30B-BF16.gguf`     | n/a  | 3.85 GB  | n/a       | 3.85 GB  | Vision projector for every build        |
| `mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf`     | n/a  | 2.06 GB  | n/a       | 2.06 GB  | Vision projector at Q8_0                |
| `dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf`     | n/a  | 1.88 GB  | n/a       | 1.88 GB  | DFlash-2 draft for speculative decoding |

On GPU is what llama.cpp places in VRAM with `-ngl 99`: the model file without the token embedding. The Embedding column is the same tensor in every row. GB is 10<sup>9</sup> bytes.

The vision projector serves all builds; see [Images](#images). The draft model serves all builds; see [Speculative decoding](#speculative-decoding).

IQ3_XXS reaches **99.7%** of the base model's task average (93.66 against 93.93) and IQ3_S 98.8%; the difference between the two is noise: one AIME25 answer is worth 0.21 points over 16 samples, and the per-sample standard deviations are 1.3 to 2.9 points on AIME25 and 0.5 to 1.5 points on GPQA-Diamond. IQ2_S keeps 98.1% with 0.82 GB less on the GPU than IQ3_XXS, and IQ2_XS 95.9%.

### Token embedding

The token embedding is a lookup table: one row is read per input token, and it is never the operand of a matrix product, so its type has no effect on speed. llama.cpp assigns it to the CPU as an input layer, whatever `-ngl` is set to, and keeps it in system memory.

- **Token embedding.** `token_embd.weight` (202,048 x 6,656 weights, 2.69 GB) is stored at BF16 in every build, the precision it has in the released checkpoint. A quantized embedding would make the download smaller and free no VRAM, so we keep it exact, and the first layer receives the same input as in the base model.

The token embedding is not part of the search, and the bpw does not count it. The output head (`output.weight`) is a separate tensor of the same shape. It runs as a matrix product on the GPU and is quantized by the search like the other projections.

---

## Results

All models are evaluated against the base model **meta-models/Muse-Glimmer-1.5-30B** as released (BF16). We report three reasoning and generation benchmarks: **AIME25**, **GPQA-Diamond** and **LiveCodeBench v6**. AIME25 is averaged over 16 runs, GPQA-Diamond and LiveCodeBench v6 over 3 runs each. Task average is the mean of the three; recovery is the task average relative to the base model.

All numbers in this card were measured at **reasoning effort `xhigh`** with the base model's recommended sampling (temperature 1.0, top-p 0.95, top-k 64).

| Variant         | bpw  | On GPU   | AIME25↑ | GPQA-D↑ | LCB v6↑ | Task avg↑ | Recovery |
| --------------- | ---- | -------- | ------- | ------- | ------- | --------- | -------- |
| Base (BF16)     | 16   | 53.02 GB | 100.00  | 90.74   | 91.05   | 93.93     | 100.0%   |
| GSQ-RCO IQ2_XS  | 2.50 | 8.30 GB  | 97.50   | 86.87   | 85.90   | 90.09     | 95.9%    |
| GSQ-RCO IQ2_S   | 2.75 | 9.12 GB  | 98.96   | 87.21   | 90.29   | 92.15     | 98.1%    |
| GSQ-RCO IQ3_XXS | 3.00 | 9.94 GB  | 98.96   | 90.40   | 91.62   | 93.66     | 99.7%    |
| GSQ-RCO IQ3_S   | 3.24 | 10.75 GB | 99.38   | 88.72   | 90.29   | 92.80     | 98.8%    |

On GPU is the size of the weights without the token embedding, which llama.cpp keeps in system memory (see [Token embedding](#token-embedding)); for the base model, the same 26.51B weights at BF16.

IQ3_XXS (3.00 bpw) reaches **99.7%** of the base model's task average (93.66 against 93.93). IQ3_S (3.24 bpw) reaches 98.8%; the gap to IQ3_XXS is within the noise of these benchmarks. IQ2_S (2.75 bpw) keeps 98.1%, and the smallest build, IQ2_XS (2.50 bpw), retains 95.9% overall.

### DeepSWE 1.1

We also ran the agentic coding benchmark DeepSWE 1.1 (113 tasks) once per model, with the same settings:

| Variant                | Base (BF16) | IQ2_XS | IQ2_S | IQ3_XXS | IQ3_S |
| ---------------------- | ----------- | ------ | ----- | ------- | ----- |
| DeepSWE 1.1↑ (one run) | 67.26       | 65.48  | 61.95 | 69.03   | 72.57 |

These single runs vary by several points: one task is worth 0.88 points, two builds score above the base model, and the order of the builds does not follow their bit-width. A reliable comparison on this benchmark requires several runs per model, so these numbers are not part of the task average or the chart above.

For the commands and settings we use to evaluate these checkpoints on GPQA-Diamond, AIME25, and LiveCodeBench v6, see the [GSQ-RCO evaluation guide](https://github.com/IST-DASLab/GSQ-RCO-eval).

---

## Usage

> **Runtime support.** These files need llama.cpp with Muse Glimmer 1.5 support; image input also needs its Muse Glimmer 1.5 vision support.

### llama.cpp

```bash
# download one build (requires: pip install -U "huggingface_hub[cli]")
hf download ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF \
  --include "*IQ3_XXS.gguf" --local-dir .

llama-cli -m Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf \
  -p "Explain mixed-precision quantization." -ngl 99
```

With any `-ngl` setting, the token embedding stays in system memory, so it needs no VRAM. See [Token embedding](#token-embedding).

### Images

Download the vision projector and pass it with `--mmproj`:

```bash
hf download ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF \
  --include "mmproj-*BF16*" --local-dir .

llama-server -m Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf \
  --mmproj mmproj-Muse-Glimmer-1.5-30B-BF16.gguf --image-max-tokens 4096 -ngl 99
```

The BF16 projector has the precision of the checkpoint's perception encoder; the Q8_0 projector is smaller. Both were converted from the BF16 checkpoint with llama.cpp; we checked each with an image prompt on the IQ3_XXS build. With `llama-mtmd-cli`, also pass `--jinja` so that the chat template embedded in the GGUF is used.

### Speculative decoding

The DFlash-2 draft model, `dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf`, is the base model's assistant ([meta-models/Muse-Glimmer-1.5-30B-assistant](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-assistant), BF16) converted with llama.cpp and quantized to Q4_K, with the 13 tensors specific to DFlash (the token selector and the convolution projections) kept at BF16; it is not part of the GSQ-RCO search and serves every build:

```bash
hf download ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF --include "dflash-*" --local-dir .

llama-server -m Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf -ngl 99 \
  --model-draft dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf -ngld 99 \
  --spec-type draft-dflash --spec-draft-n-max 15
```

Without these options the draft model is not loaded. The gain depends strongly on the text. In a short test with the IQ3_XXS build (two prompts per row, 160 tokens each):

| Text                       | Accepted, greedy | Accepted, temperature 1.0 |
| -------------------------- | ---------------- | ------------------------- |
| Mathematics                | 44%              | 38%                       |
| Code                       | 17%              | 17%                       |
| Prose (English and French) | 14%              | 12%                       |

The test ran on the CPU and measured acceptance only; the speed-up on a GPU depends on the hardware and the prompt, and may be small on prose.

The draft file was replaced on December 23, 2026. The earlier version (1.65 GB) also had the 13 DFlash tensors at Q4_K; in the same test, the new one needs 11% fewer passes of the main model with greedy decoding and 4% fewer at temperature 1.0.

### Chat template and reasoning effort

The GGUFs embed the base model's chat template and its recommended sampling defaults (temperature 1.0, top-p 0.95, top-k 64). Reasoning effort accepts `low`, `medium`, `high` or `xhigh`; the default is `xhigh`.

```bash
llama-server -m Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf -ngl 99 --reasoning-effort xhigh
```

Effort `xhigh` is the setting all results in this card were measured with. Per request, set `"reasoning_effort": "xhigh"` in the chat completion body.

---

## Quantization procedure

1. **Per-tensor database.** Each weight tensor is quantized at every candidate GGUF quantization type with GSQ, yielding a searchable database of quantized tensor variants.
2. **RCO search.** The budget-constrained Riemannian search assigns one quantization type per tensor such that the average bit-width meets the target.
3. **Assembly.** The selected per-tensor variants are stitched into a standard GGUF file.

Every searched tensor chooses among 14 quantization types: IQ1_S, IQ1_M, IQ2_XXS, Q2_0, IQ2_XS, IQ2_S, Q2_K, IQ3_XXS, IQ3_S, Q3_K, IQ4_XS, Q4_K, Q5_K and Q6_K. The search makes 313 choices per build: the query (`attn_q`), gate (`attn_gate`) and output (`attn_output`) projections of the attention and the gate (`ffn_gate`), up (`ffn_up`) and down (`ffn_down`) projections of the feed-forward network in each of the 52 layers, and the output head. The key and value projections stay at Q8_0 in every build and are counted in the bit-width; the norms stay at F32. The search's teacher is the BF16 checkpoint, and its calibration data was generated by the model, including agentic trajectories.

| Build     | attention q, gate, output (156)                                                                                     | ffn gate and up (104)                                                                                   | ffn down (52)                                                                        | `output.weight` |
| --------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------- |
| `IQ2_XS`  | 10 IQ1_S, 23 IQ1_M, 36 IQ2_XXS, 14 Q2_0, 19 IQ2_XS, 17 IQ2_S, 11 Q2_K, 15 IQ3_XXS, 6 IQ3_S, 5 Q3_K                  | 4 IQ1_S, 8 IQ1_M, 15 IQ2_XXS, 5 Q2_0, 24 IQ2_XS, 34 IQ2_S, 6 Q2_K, 8 IQ3_XXS                            | 2 IQ1_S, 7 IQ2_XXS, 2 Q2_0, 12 IQ2_XS, 12 IQ2_S, 3 Q2_K, 10 IQ3_XXS, 3 IQ3_S, 1 Q3_K | Q3_K            |
| `IQ2_S`   | 2 IQ1_S, 4 IQ1_M, 20 IQ2_XXS, 6 Q2_0, 32 IQ2_XS, 20 IQ2_S, 10 Q2_K, 24 IQ3_XXS, 19 IQ3_S, 15 Q3_K, 3 IQ4_XS, 1 Q4_K | 1 IQ1_S, 1 IQ1_M, 5 IQ2_XXS, 6 Q2_0, 23 IQ2_XS, 34 IQ2_S, 10 Q2_K, 16 IQ3_XXS, 3 IQ3_S, 5 Q3_K          | 4 Q2_0, 7 IQ2_XS, 12 IQ2_S, 7 Q2_K, 15 IQ3_XXS, 3 IQ3_S, 4 Q3_K                      | IQ3_S           |
| `IQ3_XXS` | 7 IQ1_S, 10 IQ1_M, 15 IQ2_XXS, 4 Q2_0, 15 IQ2_XS, 14 IQ2_S, 9 Q2_K, 24 IQ3_XXS, 29 IQ3_S, 18 Q3_K, 7 IQ4_XS, 4 Q4_K | 3 IQ1_S, 3 IQ1_M, 4 IQ2_XXS, 3 Q2_0, 5 IQ2_XS, 28 IQ2_S, 10 Q2_K, 25 IQ3_XXS, 18 IQ3_S, 5 Q3_K          | 1 IQ1_S, 1 Q2_0, 2 IQ2_XS, 6 IQ2_S, 4 Q2_K, 12 IQ3_XXS, 18 IQ3_S, 7 Q3_K, 1 IQ4_XS   | IQ4_XS          |
| `IQ3_S`   | 1 IQ1_S, 1 IQ1_M, 4 IQ2_XXS, 1 Q2_0, 12 IQ2_XS, 24 IQ2_S, 13 Q2_K, 36 IQ3_XXS, 25 IQ3_S, 21 Q3_K, 13 IQ4_XS, 5 Q4_K | 1 IQ1_S, 1 IQ1_M, 4 IQ2_XXS, 2 IQ2_XS, 6 IQ2_S, 8 Q2_K, 33 IQ3_XXS, 34 IQ3_S, 13 Q3_K, 1 IQ4_XS, 1 Q4_K | 3 IQ2_XS, 2 IQ2_S, 2 Q2_K, 11 IQ3_XXS, 22 IQ3_S, 11 Q3_K, 1 IQ4_XS                   | IQ4_XS          |

The down projections get more bits than the gate and up projections at every size.

Reference implementations: **GSQ** at [IST-DASLab/GSQ](https://github.com/IST-DASLab/GSQ) and **RCO** at [IST-DASLab/RCO](https://github.com/IST-DASLab/RCO).

### Reproducibility artifacts

Each released build ships the file needed to audit how it was built:

| File                                                                     | Contents                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tensor-allocation/Muse-Glimmer-1.5-30B-GSQ-RCO-<ID>.rco-allocation.txt` | The quantization type assigned to every tensor of that build (731 tensors), with a quant-type histogram and the target bit-width. This is the RCO search result, so the allocation can be inspected without opening the model. |

---

## Citation

If you use these models or methods, please cite both papers:

```bibtex
@article{gsq2026,
  title  = {GSQ: Highly-Accurate Low-Precision Scalar Quantization for LLMs via Gumbel-Softmax Sampling},
  author = {Dadgarnia, Alireza and Tabesh, Soroush and Nikdan, Mahdi and Helcig, Michael and Kurtic, Eldar and Kleinegger, Maximilian and Alistarh, Dan},
  journal= {arXiv preprint arXiv:2604.18556},
  year   = {2026}
}
@article{rco2026,
  title  = {Model Compression with Exact Budget Constraints via Riemannian Manifolds},
  author = {Helcig, Michael and Alistarh, Dan},
  journal= {arXiv preprint arXiv:2605.00649},
  year   = {2026}
}
```

---

## Acknowledgements

We thank [Verda](https://verda.com/) and Scientific Computing at the Institute of Science and Technology Austria for providing the compute resources used to produce these models.

---

## License

These quantized weights inherit the license of the base model (**Muse-Glimmer-1.5-30B**, Apache 2.0) and its [usage policy](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/USAGE_POLICY.md). The GSQ-RCO tooling is released by the Deep Algorithms and Systems Lab under its repository license.

<div align="center">
<sub>Built with <b>GSQ</b> and <b>RCO</b> at the <a href="https://github.com/IST-DASLab">Deep Algorithms and Systems Lab</a> &middot; Institute of Science and Technology Austria</sub>
</div>

---

## More from DASLab

<a href="https://panza-pilot.com/"><img src="assets/panza-hf-banner.png" alt="Panza: a Mac app that fine-tunes a local model on your own writing" width="100%"/></a>
