---
base_model: mistralai/NemoChonk-Nano-95B-A7B-Preview
base_model_relation: quantized
pipeline_tag: image-text-to-text
library_name: gguf
license: other
license_name: mistral-5-ecosystem-open-weight-license
license_link: LICENSE.md
tags:
  - gguf
  - gsq
  - rco
  - quantization
  - mixed-precision
  - ist-daslab
  - moe
  - nemochonk
  - mistral
---

<div align="center">

<a href="https://github.com/IST-DASLab"><img src="assets/banner.webp" alt="NemoChonk-Nano-95B-A7B-Preview, GSQ-RCO dynamic non-uniform GGUF" width="100%"/></a>

<br/>

# NemoChonk-Nano-95B-A7B-Preview &middot; GSQ-RCO GGUFs

**Non-uniform GGUF quantizations** of a 95B-parameter mixture-of-experts model with image input, produced with **GSQ** and **RCO**.

[![arXiv: GSQ](https://img.shields.io/badge/arXiv-GSQ_2604.18556-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2604.18556)
[![arXiv: RCO](https://img.shields.io/badge/arXiv-RCO_2605.00649-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2605.00649)
[![GSQ code](https://img.shields.io/badge/code-GSQ-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/GSQ)
[![RCO code](https://img.shields.io/badge/code-RCO-181717?logo=github&logoColor=white)](https://github.com/IST-DASLab/RCO)
[![DASLab](https://img.shields.io/badge/DASLab-GitHub-101048?logo=github&logoColor=white)](https://github.com/IST-DASLab)
[![license](https://img.shields.io/badge/license-Mistral_5_Ecosystem-FA500F)](#license)

</div>

![Base model vs GSQ-RCO quants on AIME25, GPQA-Diamond, LiveCodeBench v6, Terminal-Bench 2.1 and DeepSWE 1.1](assets/plots/NemoChonk-Nano-95B-A7B-benchmarks_bars.png)

---

## Overview

This repository provides GGUF quantizations of **[NemoChonk-Nano-95B-A7B-Preview](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview)** (Mistral 5 Nano Preview) in five builds: **IQ3_S (3.25 bits per weight), IQ3_XXS (3.00), IQ2_S (2.75), IQ2_XS (2.50) and IQ2_XXS (2.25)**. In contrast to uniform quantization, which applies a single quantization type to all weight tensors, each model here assigns a separate quantization type to every tensor. The assignment is obtained by a gradient-based search that allocates precision according to per-tensor sensitivity, subject to a total size budget. The resulting files are standard GGUF.

NemoChonk Nano is a **hybrid mixture-of-experts model with 95.2B parameters, 6.7B of them active per token**, image input and a 1M-token context window. In its GGUF layout, 32 of the 40 blocks mix tokens with a gated recurrent layer and 8 with sparse multi-query attention. 28 blocks have a mixture-of-experts feed-forward network with 512 routed experts, of which 10 are used per token, and one shared expert. Mistral releases the model with FP8 dense weights and MXFP4 routed experts.

The search assigns a quantization type to 273 tensors: the 56 routed-expert tensors, the 56 shared-expert projections, the 160 projections of the recurrent layers and the output head. The token embedding is kept at BF16 in every build. llama.cpp keeps it in system memory, so it takes no VRAM. See [Token embedding](#token-embedding).

> **Method summary.** GSQ provides accurate low-bit scalar quantization of each tensor at a given quantization type; RCO assigns the per-tensor quantization types under a size budget. Together they yield a non-uniform GGUF at the requested size.

| Method                                                                                                                          | Description                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GSQ (Gumbel-Softmax Quantization, [paper](https://arxiv.org/abs/2604.18556), [code](https://github.com/IST-DASLab/GSQ))         | Post-training scalar quantization that jointly learns the per-coordinate grid assignments and the per-group scales via a Gumbel-Softmax relaxation. GSQ closes most of the gap between scalar and vector quantization at 2 to 3 bits while remaining deployable in standard scalar formats such as GGUF.                             |
| RCO (Riemannian Constrained Optimization, [paper](https://arxiv.org/abs/2605.00649), [code](https://github.com/IST-DASLab/RCO)) | Assigns one of K quantization types to each of N tensors under a total size budget. The budget constraint is reformulated as a smooth Riemannian manifold in logit space, which permits gradient-based optimization directly on the task loss while enforcing the budget exactly, without constraint-specific hyperparameter tuning. |

Both methods were developed at the [Deep Algorithms and Systems Lab (DASLab)](https://github.com/IST-DASLab), Institute of Science and Technology Austria.

---

## Available files

Each build is one GGUF file named after its quantization identifier, `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-<ID>.gguf`. The bpw is the average bit-width over every tensor of the language model except the token embedding, **94.39B weights**; the vision projector and the draft for speculative decoding are separate files and not counted.

| File                                                  | bpw  | On GPU   | Embedding | Size     | Notes                              |
| ----------------------------------------------------- | ---- | -------- | --------- | -------- | ---------------------------------- |
| `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ3_S.gguf`   | 3.25 | 38.34 GB | 1.61 GB   | 39.97 GB | Largest                            |
| `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ3_XXS.gguf` | 3.00 | 35.38 GB | 1.61 GB   | 37.01 GB |                                    |
| `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_S.gguf`   | 2.75 | 32.42 GB | 1.61 GB   | 34.05 GB |                                    |
| `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XS.gguf`  | 2.50 | 29.46 GB | 1.61 GB   | 31.09 GB |                                    |
| `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf` | 2.25 | 26.51 GB | 1.61 GB   | 28.14 GB | Smallest                           |
| `mmproj-NemoChonk-Nano-95B-A7B-Preview-BF16.gguf`     | n/a  | 3.38 GB  | n/a       | 3.38 GB  | Vision projector for every build   |
| `mmproj-NemoChonk-Nano-95B-A7B-Preview-Q8_0.gguf`     | n/a  | 1.83 GB  | n/a       | 1.83 GB  | Vision projector at Q8_0           |
| `mtp-NemoChonk-Nano-95B-A7B-Preview-MXFP4.gguf`       | n/a  | 3.53 GB  | n/a       | 3.53 GB  | MTP draft for speculative decoding |

On GPU is the size of the weights that llama.cpp places in VRAM with `-ngl 99`: the model file without the token embedding. The context needs additional memory. The Embedding column is the same tensor in every row. GB is 10<sup>9</sup> bytes.

The vision projector serves all builds; see [Images](#images). The draft serves all builds; see [Speculative decoding](#speculative-decoding).

### Token embedding

The token embedding is a lookup table: one row is read per input token, and it is never the operand of a matrix product, so its type has no effect on speed. llama.cpp assigns it to the CPU as an input layer, whatever `-ngl` is set to, and keeps it in system memory.

- **Token embedding.** `token_embd.weight` (262,144 x 3,072 weights, 1.61 GB) is stored at BF16 in every build, the precision it has in the released checkpoint. A quantized embedding would make the download smaller and free no VRAM, so we keep it exact, and the first layer receives the same input as in the base model.

The token embedding is not part of the search, and the bpw does not count it. The output head (`output.weight`) is a separate tensor of the same shape. It runs as a matrix product on the GPU and is quantized by the search like the other projections.

---

## Results

All models are evaluated against the base model **mistralai/NemoChonk-Nano-95B-A7B-Preview** as released. We report five benchmarks: three reasoning and generation benchmarks, **AIME25**, **GPQA-Diamond** and **LiveCodeBench v6**, and two agentic coding benchmarks, **Terminal-Bench 2.1** (89 tasks) and **DeepSWE 1.1** (113 tasks). AIME25 is averaged over 16 runs, GPQA-Diamond and LiveCodeBench v6 over 3 runs each; Terminal-Bench 2.1 and DeepSWE 1.1 ran once per model. Task average is the mean of the five; recovery is the task average relative to the base model.

All numbers in this card were measured at **reasoning effort `high`**, the model's default. AIME25, GPQA-Diamond and LiveCodeBench v6 used Mistral's recommended sampling (temperature 1.0, top-p 1.0, min-p 0.005); for these three benchmarks, the base model and the dequantized weights of each build ran in Mistral's vLLM fork.

| Variant            | bpw  | On GPU   | AIME25↑ | GPQA-D↑ | LCB v6↑ | TB 2.1↑ | DeepSWE 1.1↑ | Task avg↑ | Recovery |
| ------------------ | ---- | -------- | ------- | ------- | ------- | ------- | ------------ | --------- | -------- |
| Base (as released) | 4.79 | 56.46 GB | 93.96   | 89.56   | 88.57   | 86.52   | 70.80        | 85.88     | 100.0%   |
| GSQ-RCO IQ3_S      | 3.25 | 38.34 GB | 92.71   | 89.39   | 89.14   | 87.64   | 69.91        | 85.76     | 99.9%    |
| GSQ-RCO IQ3_XXS    | 3.00 | 35.38 GB | 92.08   | 90.91   | 89.90   | 86.52   | 69.03        | 85.69     | 99.8%    |
| GSQ-RCO IQ2_S      | 2.75 | 32.42 GB | 90.21   | 90.07   | 87.81   | 87.64   | 68.14        | 84.77     | 98.7%    |
| GSQ-RCO IQ2_XS     | 2.50 | 29.46 GB | 91.67   | 90.74   | 88.00   | 77.53   | 60.18        | 81.62     | 95.0%    |
| GSQ-RCO IQ2_XXS    | 2.25 | 26.51 GB | 93.33   | 88.89   | 89.71   | 82.02   | 57.52        | 82.29     | 95.8%    |

On GPU is the size of the weights without the token embedding, which llama.cpp keeps in system memory (see [Token embedding](#token-embedding)); for the base model, the same 94.39B weights as stored in the released checkpoint.

IQ3_S (3.25 bpw) and IQ3_XXS (3.00 bpw) keep **99.9%** and **99.8%** of the base model's task average, and IQ2_S (2.75 bpw) keeps 98.7%. The two smallest builds, IQ2_XS (2.50 bpw) and IQ2_XXS (2.25 bpw), keep 95.0% and 95.8%. Their loss is on the agentic benchmarks: they score 4.5 to 9.0 points below the base model on Terminal-Bench 2.1 and 10.6 to 13.3 points below it on DeepSWE 1.1, and stay within 2.3 points of it on the other three.

One task is worth 1.1 points on Terminal-Bench 2.1 and 0.9 points on DeepSWE 1.1, so small differences on these single runs are noise. The per-sample standard deviations are 3.5 to 5.4 points on AIME25, 0.3 to 1.5 points on GPQA-Diamond and 0.6 to 2.3 points on LiveCodeBench v6.

### Tokens per agentic task

![Average input and output tokens per task on DeepSWE 1.1 and Terminal-Bench 2.1, base model and GSQ-RCO builds](assets/plots/NemoChonk-Nano-95B-A7B-agentic_tokens.png)

Averages per task, from the same runs as the scores above. Reasoning is the share of the output tokens spent on reasoning.

**DeepSWE 1.1**

| Variant            | Input tokens | Output tokens | Reasoning | Tool calls |
| ------------------ | ------------ | ------------- | --------- | ---------- |
| Base (as released) | 10.66M       | 77.1K         | 63.5%     | 90.3       |
| GSQ-RCO IQ3_S      | 9.50M        | 75.2K         | 65.2%     | 82.9       |
| GSQ-RCO IQ3_XXS    | 8.30M        | 70.0K         | 65.7%     | 75.7       |
| GSQ-RCO IQ2_S      | 8.26M        | 70.4K         | 65.9%     | 75.6       |
| GSQ-RCO IQ2_XS     | 7.00M        | 65.3K         | 65.0%     | 69.4       |
| GSQ-RCO IQ2_XXS    | 6.80M        | 65.1K         | 66.5%     | 68.7       |

**Terminal-Bench 2.1**

| Variant            | Input tokens | Output tokens | Reasoning | Tool calls |
| ------------------ | ------------ | ------------- | --------- | ---------- |
| Base (as released) | 1.36M        | 19.5K         | 59.9%     | 24.9       |
| GSQ-RCO IQ3_S      | 1.47M        | 19.2K         | 60.5%     | 26.2       |
| GSQ-RCO IQ3_XXS    | 1.25M        | 19.4K         | 62.5%     | 24.7       |
| GSQ-RCO IQ2_S      | 1.02M        | 19.0K         | 62.8%     | 23.6       |
| GSQ-RCO IQ2_XS     | 1.36M        | 20.3K         | 62.9%     | 27.2       |
| GSQ-RCO IQ2_XXS    | 1.53M        | 21.2K         | 65.7%     | 26.6       |

On DeepSWE 1.1, every build uses fewer tokens than the base model: 11% (IQ3_S) to 36% (IQ2_XXS) fewer input tokens and 2% to 16% fewer output tokens, with fewer tool calls. On Terminal-Bench 2.1, the input ranges from 25% below the base model (IQ2_S) to 13% above it (IQ2_XXS). The output of the three larger builds is within 3% of the base model's, while IQ2_XS and IQ2_XXS generate 4% and 9% more.

For the commands and settings we use to evaluate these checkpoints on GPQA-Diamond, AIME25, and LiveCodeBench v6, see the [GSQ-RCO evaluation guide](https://github.com/IST-DASLab/GSQ-RCO-eval).

---

## Usage

> **Runtime support.** These files need a llama.cpp version with NemoChonk support.

### llama.cpp

```bash
# download one build (requires: pip install -U "huggingface_hub[cli]")
hf download ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF \
  --include "*IQ2_XXS.gguf" --local-dir .

llama-cli -m NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf \
  -p "Explain mixed-precision quantization." -ngl 99
```

With any `-ngl` setting, the token embedding stays in system memory, so it needs no VRAM. See [Token embedding](#token-embedding).

### Images

Download the vision projector and pass it with `--mmproj`:

```bash
hf download ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF \
  --include "mmproj-*BF16*" --local-dir .

llama-server -m NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf \
  --mmproj mmproj-NemoChonk-Nano-95B-A7B-Preview-BF16.gguf -ngl 99
```

The Q8_0 projector is smaller and is passed the same way. Both were converted from the released checkpoint with llama.cpp, and we checked each with an image prompt. With `llama-mtmd-cli`, also pass `--jinja` so that the chat template embedded in the GGUF is used.

### Speculative decoding

The base model ships a multi-token-prediction (MTP) layer that proposes several tokens per step for the main model to verify. `mtp-NemoChonk-Nano-95B-A7B-Preview-MXFP4.gguf` is that layer, converted with llama.cpp: its routed experts are the checkpoint's MXFP4 weights, its other matrices are Q8_0. It is not part of the GSQ-RCO search and serves every build:

```bash
hf download ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF --include "mtp-*" --local-dir .

llama-server -m NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf -ngl 99 \
  --model-draft mtp-NemoChonk-Nano-95B-A7B-Preview-MXFP4.gguf -ngld 99 \
  --spec-type draft-mtp --spec-draft-n-max 3
```

Without these options the draft is not loaded. The gain depends on the text. In a short test with the IQ2_XXS build (two prompts for mathematics and code, four for prose, 160 tokens each):

| Text                       | Accepted, greedy | Accepted, temperature 1.0 |
| -------------------------- | ---------------- | ------------------------- |
| Mathematics                | 61%              | 58%                       |
| Code                       | 44%              | 43%                       |
| Prose (English and French) | 37%              | 32%                       |

The test ran on the CPU and measured acceptance only; the speed-up on a GPU depends on the hardware and the prompt.

### Chat template and reasoning effort

The GGUFs embed llama.cpp's chat template for NemoChonk; in our tests it renders the same prompts as Mistral's own tokenizer library. They also carry Mistral's recommended sampling as defaults (temperature 1.0, top-p 1.0, min-p 0.005, top-k off), which llama.cpp applies unless other values are given. Reasoning effort accepts `low`, `high` or `max`; the default is `high`.

```bash
llama-server -m NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf -ngl 99 --reasoning-effort high
```

Effort `high` is the setting all results in this card were measured with. Per request, set `"reasoning_effort": "high"` in the chat completion body.

---

## Quantization procedure

1. **Per-tensor database.** Each weight tensor is quantized at every candidate GGUF quantization type with GSQ, yielding a searchable database of quantized tensor variants.
2. **RCO search.** The budget-constrained Riemannian search assigns one quantization type per tensor such that the average bit-width meets the target.
3. **Assembly.** The selected per-tensor variants are stitched into a standard GGUF file.

The routed experts of each of the 28 mixture-of-experts blocks form two tensors (`ffn_up_exps`, `ffn_down_exps`), 90.2B of the 94.4B weights. Each chooses among eight quantization types from Q1_0 to IQ3_S. The 217 searched dense tensors choose among 13 types from Q1_0 to Q8_0: the query, key, value, gate and output projections of the 32 recurrent blocks, the shared-expert projections and the output head. The projections of the 8 attention blocks, the 4 dense feed-forward blocks and the latent projections around the experts stay at Q8_0 or BF16 in every build and are counted in the bit-width; norms, routers and other small tensors stay at F32 or BF16. The search's teacher is the released checkpoint, with the routed experts in their native MXFP4, and its calibration data was generated by the model.

| Build     | `ffn_up_exps` (28)                                         | `ffn_down_exps` (28)                              | `output.weight` |
| --------- | ---------------------------------------------------------- | ------------------------------------------------- | --------------- |
| `IQ3_S`   | 1 IQ2_XXS, 6 IQ3_XXS, 21 IQ3_S                             | 6 IQ2_S, 18 IQ3_XXS, 4 IQ3_S                      | Q4_K            |
| `IQ3_XXS` | 1 IQ2_XS, 5 IQ2_S, 10 IQ3_XXS, 12 IQ3_S                    | 2 IQ2_XXS, 6 IQ2_XS, 8 IQ2_S, 11 IQ3_XXS, 1 IQ3_S | IQ4_XS          |
| `IQ2_S`   | 1 IQ1_M, 1 IQ2_XXS, 2 IQ2_XS, 9 IQ2_S, 11 IQ3_XXS, 4 IQ3_S | 6 IQ2_XXS, 8 IQ2_XS, 9 IQ2_S, 4 IQ3_XXS, 1 IQ3_S  | IQ4_XS          |
| `IQ2_XS`  | 3 IQ2_XXS, 3 IQ2_XS, 15 IQ2_S, 6 IQ3_XXS, 1 IQ3_S          | 3 IQ1_M, 8 IQ2_XXS, 16 IQ2_XS, 1 IQ2_S            | IQ3_S           |
| `IQ2_XXS` | 3 IQ1_M, 4 IQ2_XXS, 13 IQ2_XS, 7 IQ2_S, 1 IQ3_XXS          | 3 IQ1_S, 6 IQ1_M, 14 IQ2_XXS, 5 IQ2_XS            | IQ3_S           |

The up projections of the experts get more bits than the down projections at every size.

Reference implementations: **GSQ** at [IST-DASLab/GSQ](https://github.com/IST-DASLab/GSQ) and **RCO** at [IST-DASLab/RCO](https://github.com/IST-DASLab/RCO).

### Reproducibility artifacts

Each released build ships the file needed to audit how it was built:

| File                                                                               | Contents                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tensor-allocation/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-<ID>.rco-allocation.txt` | The quantization type assigned to every tensor of that build (1048 tensors), with a quant-type histogram and the target bit-width. This is the RCO search result, so the allocation can be inspected without opening the model. |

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

These quantized weights are a derivative of **NemoChonk-Nano-95B-A7B-Preview** (Copyright notice: 2026 - Mistral) and are distributed under the same [Mistral 5 Ecosystem Open-Weight License](./LICENSE.md), a modified MIT license. It requires a separate commercial license from Mistral for Model-as-a-Service businesses and for companies whose revenue, together with their affiliates, exceeds 1 billion US dollars over any 12 consecutive months; see the license text for the exact conditions. The GSQ-RCO tooling is released by the Deep Algorithms and Systems Lab under its repository license.

<div align="center">
<sub>Built with <b>GSQ</b> and <b>RCO</b> at the <a href="https://github.com/IST-DASLab">Deep Algorithms and Systems Lab</a> &middot; Institute of Science and Technology Austria</sub>
</div>

---

## More from DASLab

<a href="https://panza-pilot.com/"><img src="assets/panza-hf-banner.png" alt="Panza: a Mac app that fine-tunes a local model on your own writing" width="100%"/></a>
