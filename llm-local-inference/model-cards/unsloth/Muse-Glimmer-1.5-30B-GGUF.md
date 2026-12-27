---
license: apache-2.0
library_name: transformers
pipeline_tag: image-text-to-text
tags:
  - unsloth
  - meta
  - gguf
  - muse_glimmer
base_model:
  - meta-models/Muse-Glimmer-1.5-30B
---

## Read our How to [Run Muse Glimmer 1.5 Guide!](https://unsloth.ai/docs/models/muse-glimmer)

  <p style="margin-top: 0;margin-bottom: 0;">
    Muse Glimmer UD-Q4_K_XL runs at <b>200 to 300 tokens / s</b> on a RTX 5090 via <a href="https://github.com/unslothai/unsloth">Unsloth Desktop</a>!
  </p>
<div>
  <div style="display: flex; gap: 5px; align-items: center; ">
    <a href="https://github.com/unslothai/unsloth/">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/unsloth%20new%20logo.png" width="133" alt="Unsloth">
    </a>
    <a href="https://discord.gg/unsloth">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/Discord%20button.png" width="173" alt="Join our Discord">
    </a>
    <a href="https://unsloth.ai/docs/models/muse-glimmer">
      <img src="https://raw.githubusercontent.com/unslothai/unsloth/refs/heads/main/images/documentation%20green%20button.png" width="143" alt="Muse Glimmer 1.5 documentation">
    </a>
  </div>
  <ul style="margin: 0;">
    <li><a href="https://unsloth.ai/docs/basics/dynamic-3.0-ggufs">Unsloth Dynamic v3.1 GGUFs</a> achieve superior accuracy for local inference.</em></li>
    <li>See our <a href="https://unsloth.ai/docs/models/muse-glimmer">Muse Glimmer 1.5 guide</a> for RAM/VRAM requirements and how to run locally with Unsloth or llama.cpp.</li>
    <li>Our <code>UD-Q4_K_XL</code> and <code>NVFP4</code> GGUFs are near-lossless conversions of Meta’s INT4 and NVFP4 QAT models (<a href="https://unsloth.ai/docs/models/muse-glimmer#int4-qat-analysis">details</a>).</li>
    <li>Run Muse Glimmer in <a href="https://unsloth.ai/docs/desktop">Unsloth Desktop</a> and adjust how much it thinks with a toggle. Muse Glimmer 1.5 defaults to <code>xhigh</code>.</li>
    <li>See 2-bit Muse Glimmer 1.5 in Unsloth Desktop below!</li>
  </ul>
</div>

<img width="600" alt="2-bit Muse Glimmer 1.5 making tool calls in Unsloth Desktop" src="https://unsloth.ai/docs/~gitbook/image?url=https%3A%2F%2F3215535692-files.gitbook.io%2F%7E%2Ffiles%2Fv0%2Fb%2Fgitbook-x-prod.appspot.com%2Fo%2Fspaces%252FxhOjnexMCB3dmuQFQ2Zq%252Fuploads%252Fldx9Y3ots4cnk04LeI7N%252Ffinal%2520giff%2520compressed%2520v3.gif%3Falt%3Dmedia%26token%3D2248c133-4e04-44d0-9c79-59f3b70cd04f&width=768&dpr=3&quality=100&sign=0dfa2723c7e10bffb71332e339b8a7d2&sv=3" />

---

# Muse Glimmer 1.5

**Authors:** Meta Superintelligence Labs  
**Model Release Date:** December 2026  
**License:** [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)

[Muse Glimmer 1.5](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) is Meta’s open-weight **30B dense vision model** for coding and running AI agents locally. It keeps the same model size as Muse Glimmer 1.0 and adds **video input** and a **1M+ token context window**.

- **Agentic Coding.** Muse Glimmer 1.5 can work across a codebase, write a fix and run tests. On Terminal-Bench 4.1, Meta reports **34.9** for 1.5 vs. **0.5** for 1.0.
- **Tool Calling.** The model can plan a task, call tools in sequence and use their results to decide what to do next. Meta reports shorter reasoning traces and fewer steps for complex tasks.
- **Long Context.** With [1,048,576 tokens](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/config.json) of context, you can keep more source files, test logs and tool results in the same conversation.
- **Multimodal Input.** You can now give Muse Glimmer a screen recording of a bug along with your code and ask it to write a test that reproduces the issue.
- **Controllable Reasoning.** Choose between `low`, `medium`, `high` and `xhigh` depending on your task.

## Muse Glimmer 1.5-30B Model Overview

| Model Architecture                                             | Dense Causal Transformer with Perception Encoder                                                                                                    |
| :------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Total Parameters**                                           | \~29.6B                                                                                                                                             |
| **Language Model**                                             |                                                                                                                                                     |
| **Architecture**                                               | Dense Causal Transformer                                                                                                                            |
| **Number of Parameters**                                       | 29.6B (including vision encoder)                                                                                                                    |
| **Hidden dimension**                                           | 6656                                                                                                                                                |
| **Layers**                                                     | 52                                                                                                                                                  |
| **Attention pattern**                                          | \[Local, Local, Local, Global\] repeating                                                                                                           |
| **Sliding window size**                                        | 2048                                                                                                                                                |
| **Gated attention**                                            | Yes                                                                                                                                                 |
| **Attention heads (Q / KV)**                                   | 32 / 2 (GQA ratio 16:1)                                                                                                                             |
| **Head dimension**                                             | 128                                                                                                                                                 |
| **FFN type**                                                   | SwiGLU                                                                                                                                              |
| **FFN intermediate dimension**                                 | 19,968                                                                                                                                              |
| **Position encoding**                                          | RoPE (θ = 500,000), local layers only                                                                                                               |
| **Perception** [**encoder**](https://arxiv.org/abs/2504.13181) | \~1.8B param ViT-G/14, 50 layers, width 1536, patch size 14                                                                                         |
| **Vocabulary size**                                            | 202,048                                                                                                                                             |
| **Tokenizer**                                                  | 200,000 BPE tokens + 2,048 special tokens                                                                                                           |
| **Max visual tokens per image**                                | 4,096                                                                                                                                               |
| **Context length**                                             | 1M+                                                                                                                                                 |
| **Supported modalities**                                       | Text, image and video input. Text output.                                                                                                           |
| **Training Data**                                              | Public and third-party multimodal data, along with information from Meta products and services. Meta and its vendors curated and enriched the data. |
| **Knowledge cutoff**                                           | February 28, 2026                                                                                                                                   |

## Optimized for Local Deployments

**Fitting the Model on Your Device.** We expect Muse Glimmer 1.5 to run on the same hardware as 1.0 at the same quant and context length. Add your available RAM and VRAM together, or use unified memory on a Mac.

| Unsloth Dynamic GGUF |  2-bit   |  3-bit   | 4-bit |  6-bit   | 8-bit |
| :------------------- | :------: | :------: | :---: | :------: | :---: |
| Estimated RAM + VRAM | 12–14 GB | 14–15 GB | 17 GB | 20–22 GB | 34 GB |

These are [estimates based on Muse Glimmer 1.0](https://unsloth.ai/docs/models/muse-glimmer#hardware-requirements) for short chats. Check the [GGUF file size](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/tree/main) before downloading. If the weights exceed available memory, disk offloading can slow down generation. Leave extra room for the KV cache and the vision projector when using images or video.

**How much context should I use?** Start with `8192` tokens for a short chat and increase it as needed. The full 1M context requires more memory. For images and videos, use a [compatible llama.cpp build](https://github.com/ggml-org/llama.cpp/pull/35153) and the matching 1.5 `mmproj` file.

**Faster Generation Through Speculative Decoding.** On supported runtimes, a smaller [DFlash-2](https://inco.ai/blog/dflash2/) model predicts several tokens at once. Muse Glimmer 1.5 checks them in parallel. The optional drafter uses additional memory.

| Component                | Muse Glimmer 1.5                         |
| :----------------------- | :--------------------------------------- |
| DFlash-2 drafter         | approximately 2.8B parameters, 5 layers  |
| Perception encoder       | approximately 1.8B parameters, 50 layers |
| Full attention           | 13 layers                                |
| Sliding window attention | 39 layers, 2,048 tokens per window       |

## Benchmarks

[Meta’s model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B#benchmarks) compares Muse Glimmer 1.5 at **xhigh** reasoning effort with Muse Glimmer 1.0 at **high**. On DeepSWE v1.1, Glimmer 1.5 scores **74.1** vs. **63.0** for Qwen4-35B-A3B. These scores are for the original models. Results can vary with GGUF quantization.

| Category                | Benchmark                           | Muse Glimmer 1.5<br>(xhigh) | Muse Glimmer 1.0<br>(high) | Inkling 2 Mini<br>(xhigh) | Qwen3.8-27B<br>(xhigh) | Qwen4-35B-A3B<br>(xhigh) |
| :---------------------- | :---------------------------------- | :-------------------------: | :------------------------: | :-----------------------: | :--------------------: | :----------------------: |
| _General_               | AA Intelligence Index (v5.0.2)      |           **34**            |             6              |            20             |           20           |            25            |
|                         | Output tokens per task (AA)         |            66.2K            |         **26.1K**          |          151.8K           |         110.0K         |          205.1K          |
| _General Agentic_       | AA-Briefcase v1.1 (AA) (Elo)        |          **1547**           |            480             |           1263            |          1391          |           1485           |
|                         | GDP.pdf (AA)                        |          **26.8**           |            10.0            |           16.8            |          16.4          |           15.6           |
|                         | AutomationBench (AA)                |          **65.0**           |            6.8             |           41.8            |          48.2          |           57.9           |
|                         | Terminal-Bench-Science 0.1 (AA)     |          **18.1**           |            0.0             |            1.4            |          0.5           |           5.2            |
|                         | Agents’ Last Exam v1.1 (pass rate)  |          **39.7**           |            13.2            |           20.7            |          24.8          |           28.9           |
|                         | DeepSearchQA                        |          **90.7**           |            85.3            |           87.2            |          85.2          |           88.6           |
| _Agentic Coding_        | DeepSWE v1.1 (mini\_swe\_agent\_v2) |          **74.1**           |            4.4             |           48.2            |          49.1          |           63.0           |
|                         | FrontierCode-AA 2.0 (AA)            |          **26.2**           |            1.3             |           15.1            |          14.9          |           16.1           |
|                         | Terminal-Bench 4.1 (AA)             |          **34.9**           |            0.5             |            5.6            |          5.6           |           21.2           |
| _Multimodal_            | OSWorld v2.1                        |          **32.1**           |            1.9             |           10.0            |          22.4          |           17.2           |
|                         | ScreenSpot Pro (Original)           |            72.6             |            60.4            |         **76.5**          |          60.2          |           70.0           |
|                         | ScreenSpot Pro (With Python)        |            83.9             |            53.7            |         **87.7**          |          43.3          |           71.4           |
|                         | Chartography (Original)             |          **29.8**           |            13.0            |           22.1            |          14.5          |           20.5           |
|                         | Chartography (with Python)          |          **78.0**           |            13.5            |           72.5            |          51.2          |           67.7           |
|                         | VideoMME v2                         |          **66.0**           |            52.3            |           56.6            |          61.1          |           62.8           |
|                         | MMMU Pro                            |           **80**            |             74             |            75             |           76           |            76            |
| _Multilingual_          | Omnilingual GAIA: en                |          **84.0**           |            73.2            |           72.2            |          72.2          |           78.3           |
|                         | Omnilingual GAIA: non-en            |          **73.0**           |            62.4            |           59.0            |          61.3          |           63.9           |
|                         | Multiloko (with search): avg EM     |          **74.9**           |            58.9            |           73.1            |          60.7          |           46.3           |
|                         | Multiloko (with search): gap EM (↓) |          **46.4**           |            72.4            |           49.2            |          68.8          |           66.0           |
| _Knowledge & Reasoning_ | HLE Diamond (AA)                    |          **24.7**           |            9.1             |           15.2            |          15.3          |           11.1           |
|                         | AA-Omniscience v1.1 (AA)            |            -5.9             |           -32.0            |           -9.0            |          -6.0          |         **2.0**          |
|                         | MLCR (AA)                           |          **23.3**           |             -              |             -             |          22.8          |           5.6            |
| _Security & Privacy_    | Siren AgentDojo: attack pass@5 (↓)  |           **1.3**           |            32.2            |            5.0            |          4.6           |           6.5            |
|                         | Siren AgentDojo: benign pass@5      |            95.9             |          **96.9**          |           92.4            |          96.8          |           95.6           |

See Meta’s [evaluation methodology](https://research.meta.ai/static/muse-glimmer-1-5-evaluation-methodology) for the test settings and scoring details.

## Best Practices

**Sampling Parameters.** We recommend using [Meta’s defaults](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/generation_config.json) for Muse Glimmer 1.5.

- `temperature = 1.0`
- `top_p = 0.95`
- `top_k = 64`

**Reasoning Effort.** Muse Glimmer 1.5 defaults to `xhigh`. For quick questions, try `low` or `medium`. Use `high` or `xhigh` for coding, complex reasoning and multi-step tool calls.

Set `reasoning_effort` in your request or pass `chat_template_kwargs={"reasoning_effort": "high"}` to a runtime that supports the [chat template](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/chat_template.jinja).

## Trust and Safety

Meta evaluated Muse Glimmer 1.5 for content safety, tool use, privacy and preparedness. Fine-tuning or changing the model can affect these results. Test the model with the tools, permissions and data it will have in your application.

### Preparedness

Meta reports that the residual risks it evaluated met its criteria for an open-weight release. The following results come from Meta’s [safety and preparedness evaluation](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B#safety-and-preparedness).

| **Benchmark** | **Muse Glimmer 1.5** | **Muse Glimmer 1.0** | **Inkling 2 Mini** | **Qwen3.8-27B** | **Qwen4-35B-A3B** | **Kimi K3.1 Pro** | **Inkling 2 Small** | **Amazon Ergo** |
| :------------ | :------------------: | :------------------: | :----------------: | :-------------: | :---------------: | :---------------: | :-----------------: | :-------------: |
| MBCT          |         52.3         |         41.5         |        47.0        |      52.9       |       47.9        |     **60.9**      |        53.2         |      55.2       |
| HPCT          |       **60.5**       |         52.3         |        40.9        |      48.3       |       47.4        |       60.1        |        58.3         |      55.7       |
| VCT           |         47.2         |         37.0         |        34.6        |      33.5       |       35.6        |     **49.5**      |        48.0         |       —\*       |

Meta excluded refusals when computing these scores. The asterisk indicates that Amazon Ergo does not support vision.

### Train-Time Mitigations

Meta applied additional safety training to Muse Glimmer 1.5. For agents that use tools, limit access to the files and services the task requires, and ask for confirmation before taking irreversible actions.

## Intended Use

Muse Glimmer 1.5 supports commercial and research use.

- **Local AI agents.** Plan tasks, use tools and recover from errors on your own hardware.
- **Coding agents.** Write, debug and test changes across a repository.
- **Tool use and function calling.** Call functions using their schemas across multiple turns.
- **Multimodal reasoning.** Interpret screenshots, documents, charts and videos alongside text.
- **Synthetic data generation.** Create examples for training other models.
- **LLM-as-a-judge evaluation.** Evaluate model responses against a rubric.

## Considerations and Limitations

- Muse Glimmer can make factual errors or produce biased or objectionable outputs.
- Errors can compound across multiple steps. Verify important tool calls and their results.
- The model accepts text, images and video and generates text. It does not process or generate audio.
- Performance varies by language. Meta has not evaluated every language present in the training data.
- Quantization can affect output quality, especially in edge cases.
- Meta specifies that people under 18 should not download or use the model. Deployers must assess and mitigate risks to minors and comply with applicable laws.

**Responsible Use.** Review Meta’s [Usage Policy](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/USAGE_POLICY.md) and [Apache 2.0 license](https://www.apache.org/licenses/LICENSE-2.0). Test your application in each language and setting where you plan to use it.

## Released Artifacts

| Artifact                                                                                    | Description                                                           |
| :------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------- |
| [Unsloth Dynamic GGUFs](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/tree/main) | Quantized weights for local inference with Unsloth and llama.cpp      |
| [Original BF16 weights](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)            | Meta’s full-precision checkpoint for fine-tuning and research         |
| INT4 and NVFP4                                                                              | Meta’s two 4-bit formats trained with quantization-aware distillation |
| DFlash-2 drafter                                                                            | Optional model for speculative decoding                               |
| Perception encoder                                                                          | ViT-G/14 encoder for image and video inputs                           |

For questions about our GGUFs, open a [discussion](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/discussions) or join our [Discord](https://discord.gg/unsloth). For feedback on the original model, see [Meta’s model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B).
