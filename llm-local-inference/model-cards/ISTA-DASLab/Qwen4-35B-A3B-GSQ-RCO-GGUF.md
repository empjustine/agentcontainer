---
base_model: Qwen/Qwen4-35B-A3B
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
  - moe
  - qwen4
---

<div align="center">

<a href="https://github.com/IST-DASLab"><img src="assets/banner.webp" alt="Qwen4-35B-A3B, GSQ-RCO dynamic non-uniform GGUF" width="100%"/></a>

<br/>

# Qwen4-35B-A3B &middot; GSQ-RCO GGUFs

**Non-uniform GGUF quantizations** of a 35B-parameter, 256-expert hybrid-attention MoE, produced with **GSQ** and **RCO**.

[![arXiv: GSQ](https://img.shields.io/badge/arXiv-GSQ_2604.18556-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2604.18556)
[![arXiv: RCO](https://img.shields.io/badge/arXiv-RCO_2605.00649-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2605.00649)
[![GSQ code](https://img.shields.io/badge/code-GSQ-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/GSQ)
[![RCO code](https://img.shields.io/badge/code-RCO-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/RCO)
[![DASLab](https://img.shields.io/badge/DASLab-GitHub-101048?logo=github&logoColor=white)](https://github.com/IST-DASLab)
[![license](https://img.shields.io/badge/license-Apache_2.0-19a34a)](#license)

</div>

> **Recommended:** We mainly recommend **Q3_K** for a good balance between speed and quality. Our benchmarks show no meaningful difference between it and the larger Q3_K_XL and Q4_K_S builds. If you prefer a higher-precision quant, you can try those and see whether they make a difference on your workload. For workloads with high concurrency, we recommend the scalar builds together with [Strata](#strata-engine). If memory is tight, the IQ builds are smaller, down to IQ2_S as the smallest.

![Base model vs GSQ-RCO quants: IQ builds on AIME25, GPQA-Diamond, LiveCodeBench v6, Terminal-Bench 2.1 and DeepSWE 1.1; scalar builds on AIME25, GPQA-Diamond, LiveCodeBench v6 and DeepSWE 1.1](assets/plots/Qwen4-35B-A3B-benchmarks_split_bars.png)

---

## Overview

This repository provides GGUF quantizations of **[Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B)** in eight builds of two families. The IQ builds, **IQ2_S (2.75 bits per weight), Q2_K_XL (3.00), IQ3_XXS (3.25) and IQ3_S (3.50)**, quantize the routed experts with the IQ types. The K builds, **Q3_K_XXS (3.00), Q3_K (3.50), Q3_K_XL (4.00) and Q4_K_S (4.50)**, use only scalar types (Q2_0, Q2_K, Q3_K, IQ4_XS, Q4_K, Q5_K, Q6_K and Q8_0). In contrast to uniform quantization, which applies a single quantization type to all weight tensors, each model here assigns a separate quantization type to every tensor. The assignment is obtained by a gradient-based search that allocates precision according to per-tensor sensitivity, subject to a total size budget. The resulting files are standard GGUF.

Qwen4-35B-A3B is a sparse mixture-of-experts model with **35B parameters, 3B of them active per token**, plus a 20B-parameter n-gram embedding. Its 40 layers combine two kinds of attention: 30 use Gated DeltaNet linear attention and 10 use Qwen Sparse Attention, in a repeating pattern of three linear-attention layers followed by one sparse-attention layer. Every layer has **256 routed experts**, of which 8 are active per token, plus one shared expert, and the context window is 1M tokens. The routed experts hold 32.2B of the 34.5B weights the bit-width is measured over, so they also dominate the size budget, and the search spends most of its freedom there, assigning a quantization type **per layer** (not per expert, which GGUF cannot express), separately for the gate and up projections and for the down projection.

The token embedding is kept at BF16 in every build, and the n-gram embedding ships as one separate file shared by all builds, at BF16 (its precision in the checkpoint) or, smaller, at Q8_0. llama.cpp keeps the token embedding in system memory and reads the n-gram table from the SSD, so neither takes VRAM. See [Token embedding and n-gram table](#token-embedding-and-n-gram-table).

> **Method summary.** GSQ provides accurate low-bit scalar quantization of each tensor at a given quantization type; RCO assigns the per-tensor quantization types under a size budget. Together they yield a non-uniform GGUF at the requested size.

| Method                                                                                                                          | Description                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GSQ (Gumbel-Softmax Quantization, [paper](https://arxiv.org/abs/2604.18556), [code](https://github.com/IST-DASLab/GSQ))         | Post-training scalar quantization that jointly learns the per-coordinate grid assignments and the per-group scales via a Gumbel-Softmax relaxation. GSQ closes most of the gap between scalar and vector quantization at 2 to 3 bits while remaining deployable in standard scalar formats such as GGUF.                             |
| RCO (Riemannian Constrained Optimization, [paper](https://arxiv.org/abs/2605.00649), [code](https://github.com/IST-DASLab/RCO)) | Assigns one of K quantization types to each of N tensors under a total size budget. The budget constraint is reformulated as a smooth Riemannian manifold in logit space, which permits gradient-based optimization directly on the task loss while enforcing the budget exactly, without constraint-specific hyperparameter tuning. |

Both methods were developed at the [Deep Algorithms and Systems Lab (DASLab)](https://github.com/IST-DASLab), Institute of Science and Technology Austria.

---

## Available files

Each build is one GGUF file named after its quantization identifier, `Qwen4-35B-A3B-GSQ-RCO-<ID>-00001-of-00002.gguf`. Its second file, in the layout of llama.cpp's Qwen4 support, is the n-gram table, which is the same for every build and therefore stored once in `ngram/`: at BF16 (recommended) or at Q8_0. Place one of the two next to the model as `Qwen4-35B-A3B-GSQ-RCO-<ID>-00002-of-00002.gguf`; see [Usage](#llamacpp). The bpw is the average bit-width over every tensor of the model except the token embedding, **34.53B weights**; the n-gram table and the MTP layer are not counted either.

| File                                                 | bpw  | On GPU   | Embedding | Size     | Notes                                                    |
| ---------------------------------------------------- | ---- | -------- | --------- | -------- | -------------------------------------------------------- |
| `Qwen4-35B-A3B-GSQ-RCO-IQ2_S-00001-of-00002.gguf`    | 2.75 | 11.88 GB | 1.02 GB   | 13.39 GB | Smallest                                                 |
| `Qwen4-35B-A3B-GSQ-RCO-Q2_K_XL-00001-of-00002.gguf`  | 3.00 | 12.96 GB | 1.02 GB   | 14.46 GB |                                                          |
| `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf`  | 3.25 | 14.03 GB | 1.02 GB   | 15.54 GB | Same quality as IQ3_S within noise, 1.1 GB smaller       |
| `Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00001-of-00002.gguf`    | 3.50 | 15.11 GB | 1.02 GB   | 16.61 GB |                                                          |
| `Qwen4-35B-A3B-GSQ-RCO-Q3_K_XXS-00001-of-00002.gguf` | 3.00 | 12.96 GB | 1.02 GB   | 14.46 GB | K build                                                  |
| `Qwen4-35B-A3B-GSQ-RCO-Q3_K-00001-of-00002.gguf`     | 3.50 | 15.11 GB | 1.02 GB   | 16.61 GB | K build                                                  |
| `Qwen4-35B-A3B-GSQ-RCO-Q3_K_XL-00001-of-00002.gguf`  | 4.00 | 17.27 GB | 1.02 GB   | 18.77 GB | K build                                                  |
| `Qwen4-35B-A3B-GSQ-RCO-Q4_K_S-00001-of-00002.gguf`   | 4.50 | 19.42 GB | 1.02 GB   | 20.92 GB | K build, largest                                         |
| `ngram/Qwen4-35B-A3B-ngram-BF16.gguf`                | n/a  | none     | n/a       | 40.96 GB | N-gram table for every build; recommended                |
| `ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf`                | n/a  | none     | n/a       | 21.76 GB | N-gram table at Q8_0, for limited download or disk space |

On GPU is what llama.cpp places in VRAM with `-ngl 99`: the model file without the token embedding and without the MTP layer (0.49 GB), which is loaded only for [speculative decoding](#speculative-decoding). The Embedding column is the same tensor in every row. GB is 10<sup>9</sup> bytes.

The K builds rely on scalar quantization formats only; Q2_K_XL belongs to the IQ builds.

The vision projector for image input, `mmproj-Qwen4-35B-A3B-BF16.gguf` (0.90 GB), serves all builds; see [Images](#images).

Model files downloaded before December 7, 2026 have the earlier MTP layer and can be updated without a new download; see [Speculative decoding](#speculative-decoding).

IQ3_XXS and IQ3_S reach **100.2%** and **98.4%** of the base model's task average over the five benchmarks (75.91). The difference between the two is noise: one AIME25 answer is worth 0.33 points, the standard errors are about 2 points on AIME25 and GPQA-Diamond, and Terminal-Bench 2.1 and DeepSWE 1.1 ran with one seed, where a single task is worth about one point. The Q2_K_XL build trades 3.2 points of task average against IQ3_XXS for another 1.1 GB less. The K builds keep 96.9% (Q3_K_XXS) to 100.6% (Q4_K_S) of the base model's average over AIME25, GPQA-Diamond, LiveCodeBench v6 and DeepSWE 1.1; see [K builds](#k-builds).

### Token embedding and n-gram table

Both are lookup tables: one row is read per input token, and neither is ever the operand of a matrix product, so their type has no effect on speed. llama.cpp assigns both to the CPU as input layers, whatever `-ngl` is set to. The token embedding sits in system memory; the n-gram table stays on the SSD, memory-mapped from its file, and only the rows a token needs are read. Neither is ever in VRAM.

- **Token embedding.** `token_embd.weight` (248,320 x 2048 weights, 1.02 GB) is stored at BF16 in every build, the precision it has in the released checkpoint. A quantized embedding would make the download about 0.7 GB smaller and free no VRAM, so we keep it exact, and the first layer receives the same input as in the base model.
- **N-gram table.** The n-gram embedding of the second layer (160,003,584 x 128 weights, 20.5B parameters) is stored at BF16 in `ngram/Qwen4-35B-A3B-ngram-BF16.gguf`, 40.96 GB, copied from the checkpoint without any change; all results in this card were measured with it. `ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf` holds the same table at Q8_0 (21.76 GB). Either one serves every build.

Neither table is part of the search, and the bpw counts neither. The output head (`output.weight`) is a separate tensor of the same shape as the token embedding. It runs as a matrix product on the GPU and is quantized by the search like the attention tensors.

---

## Results

All models are evaluated against the base model **Qwen/Qwen4-35B-A3B** as released (BF16). We report five benchmarks: three reasoning and generation benchmarks, **AIME25**, **GPQA-Diamond** and **LiveCodeBench v6**, and two agentic coding benchmarks, **Terminal-Bench 2.1** and **DeepSWE 1.1**. AIME25 is averaged over 10 runs, GPQA-Diamond and LiveCodeBench v6 over 3 runs each; Terminal-Bench 2.1 (89 tasks, Terminus-2 agent with the official timeouts) and DeepSWE 1.1 (113 tasks) ran with one seed. Task average is the mean of the five; recovery is the task average relative to the base model.

All numbers in this card were measured at **reasoning effort `xhigh`**.

### IQ builds

| Variant         | bpw  | On GPU   | AIME25↑ | GPQA-D↑ | LCB v6↑ | TB 2.1↑ | DeepSWE 1.1↑ | Task avg↑ | Recovery |
| --------------- | ---- | -------- | ------- | ------- | ------- | ------- | ------------ | --------- | -------- |
| Base (BF16)     | 16   | 69.06 GB | 95.33   | 88.72   | 70.86   | 61.8    | 62.8         | 75.91     | 100.0%   |
| GSQ-RCO IQ2_S   | 2.75 | 11.88 GB | 92.33   | 86.03   | 68.38   | 57.3    | 57.5         | 72.31     | 95.3%    |
| GSQ-RCO Q2_K_XL | 3.00 | 12.96 GB | 92.67   | 87.54   | 68.95   | 55.1    | 60.2         | 72.88     | 96.0%    |
| GSQ-RCO IQ3_XXS | 3.25 | 14.03 GB | 95.00   | 87.54   | 71.24   | 62.9    | 63.7         | 76.08     | 100.2%   |
| GSQ-RCO IQ3_S   | 3.50 | 15.11 GB | 94.33   | 86.20   | 72.19   | 59.6    | 61.1         | 74.67     | 98.4%    |

On GPU is the size of the weights without the token embedding, which llama.cpp keeps in system memory (see [Token embedding and n-gram table](#token-embedding-and-n-gram-table)); for the base model, the same 34.53B weights at BF16.

IQ3_XXS (3.25 bpw) reaches **100.2%** of the base model's task average (76.08 against 75.91). IQ3_S (3.50 bpw) reaches 98.4%; the gap to IQ3_XXS is within the noise of these benchmarks (one task is worth 1.1 points on Terminal-Bench 2.1 and 0.9 on DeepSWE 1.1, which ran with one seed). Q2_K_XL (3.00 bpw) keeps 96.0%, and the smallest build, IQ2_S (2.75 bpw), retains 95.3% overall.

### K builds

The K builds were evaluated with the same settings on AIME25, GPQA-Diamond, LiveCodeBench v6 and DeepSWE 1.1, and the average and the recovery here are taken over these four benchmarks. Terminal-Bench 2.1 is not yet reported for the K builds.

| Variant          | bpw  | On GPU   | AIME25↑ | GPQA-D↑ | LCB v6↑ | DeepSWE 1.1↑ | Avg (4)↑ | Recovery |
| ---------------- | ---- | -------- | ------- | ------- | ------- | ------------ | -------- | -------- |
| Base (BF16)      | 16   | 69.06 GB | 95.33   | 88.72   | 70.86   | 62.8         | 79.44    | 100.0%   |
| GSQ-RCO Q3_K_XXS | 3.00 | 12.96 GB | 94.00   | 84.18   | 69.52   | 60.2         | 76.97    | 96.9%    |
| GSQ-RCO Q3_K     | 3.50 | 15.11 GB | 94.33   | 87.37   | 71.62   | 63.7         | 79.26    | 99.8%    |
| GSQ-RCO Q3_K_XL  | 4.00 | 17.27 GB | 96.00   | 87.21   | 69.71   | 63.7         | 79.16    | 99.6%    |
| GSQ-RCO Q4_K_S   | 4.50 | 19.42 GB | 95.67   | 87.54   | 71.81   | 64.6         | 79.91    | 100.6%   |

Q4_K_S (4.50 bpw) reaches **100.6%** of the base model's four-benchmark average (79.91 against 79.44), Q3_K (3.50 bpw) 99.8% and Q3_K_XL (4.00 bpw) 99.6%; the differences among these three are within the noise of these benchmarks. Q3_K_XXS (3.00 bpw) keeps 96.9%.

For the commands and settings we use to evaluate these checkpoints on GPQA-Diamond, AIME25, and LiveCodeBench v6, see the [GSQ-RCO evaluation guide](https://github.com/IST-DASLab/GSQ-RCO-eval).

---

## Usage

> **Runtime support.** These files need llama.cpp with Qwen4 support ([ggml-org/llama.cpp#33626](https://github.com/ggml-org/llama.cpp/pull/33626)).

### Strata Engine

[Strata](https://github.com/Niko1221/Strata) supports these GGUFs. It runs them on a single NVIDIA GPU, with a one-click installer and an OpenAI-compatible endpoint on localhost.

### llama.cpp

```bash
# download one build and the n-gram table (requires: pip install -U "huggingface_hub[cli]")
hf download ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF \
  --include "*IQ3_XXS*.gguf" "ngram/*BF16*" --local-dir .

# the n-gram table is the build's second file: link (or copy) it under that name
ln -s ngram/Qwen4-35B-A3B-ngram-BF16.gguf Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf

llama-cli -m Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf \
  -p "Explain mixed-precision quantization." -ngl 99
```

Both n-gram files are stored as file 2 of 2 and fit every build, so one downloaded table serves every build: to try another build, download its file (`--include "*IQ2_S*.gguf"`) and link the same table as `Qwen4-35B-A3B-GSQ-RCO-IQ2_S-00002-of-00002.gguf`. llama.cpp builds with the `--ple` option can also load the table directly: `--ple ngram/Qwen4-35B-A3B-ngram-BF16.gguf`.

With any `-ngl` setting, the token embedding stays in system memory and the n-gram table on the SSD, so neither needs VRAM. See [Token embedding and n-gram table](#token-embedding-and-n-gram-table).

### LM Studio

LM Studio downloads only the model file. Download one n-gram table from `ngram/` (`Qwen4-35B-A3B-ngram-BF16.gguf`, or `Qwen4-35B-A3B-ngram-Q8_0.gguf` with less disk space), put it into the same folder as the model (by default `~/.lmstudio/models/ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF/`), and rename it to the build's second file, for example `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf`. Then load the model as usual. One table serves every build: copy it once per build under that build's name.

### Smaller n-gram table

We recommend the BF16 table, the precision of the checkpoint: all results in this card were measured with it. If the 41 GB download or the disk space is a problem, download the Q8_0 table (21.76 GB) instead and link it the same way:

```bash
hf download ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF --include "*IQ3_XXS*.gguf" "ngram/*Q8_0*" --local-dir .
ln -s ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf
```

The table is read with one lookup per token from the SSD, so its type changes neither VRAM nor speed. We have not benchmarked the Q8_0 table.

### Images

Download the vision projector and pass it with `--mmproj`:

```bash
hf download ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF \
  --include "mmproj-*" --local-dir .

llama-server -m Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf \
  --mmproj mmproj-Qwen4-35B-A3B-BF16.gguf -ngl 99
```

With `llama-mtmd-cli`, also pass `--jinja` so that the chat template embedded in the GGUF is used.

### Speculative decoding

Every build includes the base model's multi-token-prediction (MTP) layer, from the updated MTP weights Qwen released on December 7, 2026, quantized with llama.cpp to Q4_K (its indexer projections stay BF16), 0.49 GB in the model file; it is not part of the GSQ-RCO search. llama.cpp uses it as the draft for speculative decoding:

```bash
llama-server -m Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf --ple Qwen4-35B-A3B-ngram-BF16.gguf -ngl 99 \
  --spec-type draft-mtp --spec-draft-n-max 3
```

Without these options the MTP layer is not loaded. In a short test with the IQ3_XXS build on one H200 (three prompts, greedy decoding), 42% to 76% of the drafted tokens were accepted, and generation ran at 0.9 to 1.5 times the speed without speculative decoding.

Model files downloaded before December 7, 2026 have the earlier MTP layer. Only that layer changed (0.49 GB), so you can update a file in place instead of downloading it again:

```bash
hf download ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF --include "mtp-patch/*" --local-dir .
python mtp-patch/patch_mtp.py Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf
```

The script checks the file's SHA-256 before and after; the result is identical to the current file on the Hub. It does not change files inside the Hugging Face cache; copy such a file out first (`cp -L`).

### Chat template and reasoning effort

The GGUFs embed the base model's chat template and its recommended sampling defaults for thinking mode (temperature 1.0, top-p 0.95, top-k 20). Reasoning effort accepts `xhigh`, `high`, `low` or `off`; the default is `high`.

```bash
llama-server -m Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf --ple Qwen4-35B-A3B-ngram-BF16.gguf -ngl 99 \
  --reasoning-effort xhigh
```

Effort `xhigh` is the setting all results in this card were measured with. Per request, set `"reasoning_effort": "xhigh"` in the chat completion body. According to the base model's card, the model may answer without thinking at any effort other than `off` when it judges a task simple enough.

---

## Quantization procedure

1. **Per-tensor database.** Each weight tensor is quantized at every candidate GGUF quantization type with GSQ, yielding a searchable database of quantized tensor variants.
2. **RCO search.** The budget-constrained Riemannian search assigns one quantization type per tensor such that the average bit-width meets the target.
3. **Assembly.** The selected per-tensor variants are stitched into a standard GGUF file.

In the IQ builds, the dense tensors (attention, output head) and the routed-expert matrices draw on separate quantization ladders, because the routed experts sit at a much lower bit-width than the dense path at any given budget: the dense tensors choose among IQ4_XS, Q4_K, Q5_K, Q6_K and Q8_0, the routed experts among Q1_0, IQ1_S, IQ1_M, IQ2_XXS, IQ2_XS, IQ2_S, IQ3_XXS and IQ3_S. The search makes 161 choices per build: one for the gate and up projections (`ffn_gate_exps`, `ffn_up_exps`) and one for the down projection (`ffn_down_exps`) of each of the 40 layers, the input (`attn_qkv_gate`) and output (`ssm_out`) projections of the 30 linear-attention layers, the query (`attn_q`) and output (`attn_output`) projections of the 10 sparse-attention layers, and the output head. The shared experts and the hyper-connection projections stay at Q8_0 in every build; the key and value projections of the sparse attention, its indexer, the n-gram projections and the remaining small tensors stay at BF16 or F32. The search's teacher is the BF16 checkpoint, and its calibration data was generated by the model.

| Build     | gate and up (40)                                            | down (40)                                                  | attention, `output.weight` (81)              |
| --------- | ----------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------- |
| `IQ2_S`   | 3 IQ1_S, 3 IQ1_M, 15 IQ2_XXS, 9 IQ2_XS, 3 IQ2_S, 7 IQ3_S    | 3 IQ2_XXS, 10 IQ2_XS, 9 IQ2_S, 2 IQ3_XXS, 16 IQ3_S         | 36 IQ4_XS, 19 Q4_K, 24 Q5_K, 2 Q6_K          |
| `Q2_K_XL` | 1 IQ1_S, 9 IQ2_XXS, 8 IQ2_XS, 11 IQ2_S, 1 IQ3_XXS, 10 IQ3_S | 1 IQ1_S, 3 IQ2_XXS, 3 IQ2_XS, 6 IQ2_S, 3 IQ3_XXS, 24 IQ3_S | 34 IQ4_XS, 15 Q4_K, 29 Q5_K, 3 Q6_K          |
| `IQ3_XXS` | 1 IQ1_M, 5 IQ2_XXS, 4 IQ2_XS, 9 IQ2_S, 3 IQ3_XXS, 18 IQ3_S  | 1 IQ2_XXS, 1 IQ2_XS, 4 IQ2_S, 4 IQ3_XXS, 30 IQ3_S          | 20 IQ4_XS, 14 Q4_K, 37 Q5_K, 10 Q6_K         |
| `IQ3_S`   | 1 IQ1_M, 2 IQ2_XXS, 1 IQ2_XS, 2 IQ2_S, 7 IQ3_XXS, 27 IQ3_S  | 1 IQ2_S, 2 IQ3_XXS, 37 IQ3_S                               | 10 IQ4_XS, 12 Q4_K, 39 Q5_K, 14 Q6_K, 6 Q8_0 |

The K builds use scalar types only. The routed experts choose among Q2_0, Q2_K, Q3_K, IQ4_XS, Q4_K and Q5_K (Q4_K_S also among Q6_K), the output head among IQ4_XS, Q4_K, Q5_K, Q6_K and Q8_0, and the 80 attention projections are fixed at Q8_0 and counted in the bit-width, so the search makes 81 choices per build.

| Build      | gate and up (40)                  | down (40)                       | attention (80) | `output.weight` |
| ---------- | --------------------------------- | ------------------------------- | -------------- | --------------- |
| `Q3_K_XXS` | 11 Q2_0, 28 Q2_K, 1 Q3_K          | 2 Q2_0, 31 Q2_K, 6 Q3_K, 1 Q4_K | 80 Q8_0        | Q5_K            |
| `Q3_K`     | 2 Q2_0, 17 Q2_K, 20 Q3_K, 1 Q5_K  | 1 Q2_0, 8 Q2_K, 31 Q3_K         | 80 Q8_0        | Q6_K            |
| `Q3_K_XL`  | 4 Q2_K, 29 Q3_K, 7 IQ4_XS         | 12 Q3_K, 25 IQ4_XS, 3 Q4_K      | 80 Q8_0        | Q6_K            |
| `Q4_K_S`   | 1 Q2_K, 4 Q3_K, 32 IQ4_XS, 3 Q4_K | 27 IQ4_XS, 13 Q4_K              | 80 Q8_0        | Q6_K            |

In both families, the down projections get more bits than the gate and up projections at every size.

Reference implementations: **GSQ** at [IST-DASLab/GSQ](https://github.com/IST-DASLab/GSQ) and **RCO** at [IST-DASLab/RCO](https://github.com/IST-DASLab/RCO).

### Reproducibility artifacts

Each released build ships the file needed to audit how it was built:

| File                                                              | Contents                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tensor-allocation/Qwen4-35B-A3B-GSQ-RCO-<ID>.rco-allocation.txt` | The quantization type assigned to every tensor of that build (911 tensors, the MTP layer included; the n-gram table is in `ngram/`), with a quant-type histogram and the target bit-width. This is the RCO search result, so the allocation can be inspected without opening the model. |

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

These quantized weights inherit the license of the base model (**Qwen4-35B-A3B**, Apache 2.0). The GSQ-RCO tooling is released by the Deep Algorithms and Systems Lab under its repository license.

<div align="center">
<sub>Built with <b>GSQ</b> and <b>RCO</b> at the <a href="https://github.com/IST-DASLab">Deep Algorithms and Systems Lab</a> &middot; Institute of Science and Technology Austria</sub>
</div>

---

## More from DASLab

<a href="https://panza-pilot.com/"><img src="assets/panza-hf-banner.png" alt="Panza: a Mac app that fine-tunes a local model on your own writing" width="100%"/></a>
