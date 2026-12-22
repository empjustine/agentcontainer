---
license: mit
pipeline_tag: image-text-to-text
base_model:
  - deepseek-ai/DeepSeek-V4.1-Flash-1214
tags:
  - unsloth
  - deepseek
---

# Read our How to [Run DeepSeek-V4.1 Flash 12-14 Guide!](https://unsloth.ai/docs/models/deepseek-v4.1-flash)

<div>
<p style="margin-top: 0;margin-bottom: 0;">
   <em>See <a href="https://unsloth.ai/docs/basics/unsloth-dynamic-v3.0-gguf">Unsloth Dynamic 3.0 GGUFs</a> for our quantization benchmarks.</em>
  </p>
  <div style="display: flex; gap: 5px; align-items: center; ">
    <a href="https://github.com/unslothai/unsloth/">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/unsloth%20new%20logo.png" width="133">
    </a>
    <a href="https://discord.gg/unsloth">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/Discord%20button.png" width="173">
    </a>
    <a href="https://unsloth.ai/docs/models/deepseek-v4.1-flash">
      <img src="https://raw.githubusercontent.com/unslothai/unsloth/refs/heads/main/images/documentation%20green%20button.png" width="143">
    </a>
  </div>
    <ul style="margin: 0;">
    <li>Run on a 64GB+ RAM device for the smallest 1-bit, 3-bit on 128GB or full precision on 192GB. <a href="https://unsloth.ai/docs/models/deepseek-v4.1-flash">Read Guide</a></li>
    <li>To run, use <a href="https://unsloth.ai/docs/desktop">Unsloth Desktop</a> for <b>automatic MoE and engram offloading and faster inference</b></li>
    <li>Get up to 3x faster inference with Unsloth vs other ngram/CPU/VRAM repos.</li>
    <li>Q8_0 loads in mainline llama.cpp - UD-Q8_K_XL uses MXFP8 which only loads in Unsloth</li>
</div>
</div>

<img width="600" alt="deepseek-v4.1-flash unsloth desktop" src="https://unsloth.ai/docs/~gitbook/image?url=https%3A%2F%2F3215535692-files.gitbook.io%2F%7E%2Ffiles%2Fv0%2Fb%2Fgitbook-x-prod.appspot.com%2Fo%2Fspaces%252FxhOjnexMCB3dmuQFQ2Zq%252Fuploads%252FKbeUCkLtEvHxQ9rGoPWj%252Fdsv41_1214_size_vs_top1_grid_exc_engram.png%3Falt%3Dmedia&width=768&dpr=3&quality=100&sign=66814d8146ff913d1c89176aa7822d74&sv=3" />

---

# DeepSeek-V4.1-Flash-1214

<!-- markdownlint-disable first-line-h1 -->
<!-- markdownlint-disable html -->
<!-- markdownlint-disable no-duplicate-header -->

<div align="center">
  <img src="https://github.com/deepseek-ai/DeepSeek-V2/blob/main/figures/logo.svg?raw=true" width="60%" alt="DeepSeek-V4.1" />
</div>
<hr>
<div align="center" style="line-height: 1;">
  <a href="https://www.deepseek.com/" target="_blank" style="margin: 2px;">
    <img alt="Homepage" src="https://github.com/deepseek-ai/DeepSeek-V2/blob/main/figures/badge.svg?raw=true" style="display: inline-block; vertical-align: middle;"/>
  </a>
  <a href="https://chat.deepseek.com/" target="_blank" style="margin: 2px;">
    <img alt="Chat" src="https://img.shields.io/badge/🤖%20Chat-DeepSeek%20V4.1-536af5?color=536af5&logoColor=white" style="display: inline-block; vertical-align: middle;"/>
  </a>
</div>
<div align="center" style="line-height: 1;">
  <a href="https://huggingface.co/deepseek-ai" target="_blank" style="margin: 2px;">
    <img alt="Hugging Face" src="https://img.shields.io/badge/%F0%9F%A4%97%20Hugging%20Face-DeepSeek%20AI-ffc107?color=ffc107&logoColor=white" style="display: inline-block; vertical-align: middle;"/>
  </a>
  <a href="https://twitter.com/deepseek_ai" target="_blank" style="margin: 2px;">
    <img alt="Twitter Follow" src="https://img.shields.io/badge/Twitter-deepseek_ai-white?logo=x&logoColor=white" style="display: inline-block; vertical-align: middle;"/>
  </a>
</div>
<div align="center" style="line-height: 1;">
  <a href="LICENSE" style="margin: 2px;">
    <img alt="License" src="https://img.shields.io/badge/License-MIT-f5de53?&color=f5de53" style="display: inline-block; vertical-align: middle;"/>
  </a>
</div>

## Introduction

**DeepSeek-V4.1-Flash-1214** is an upgraded release building on [**DeepSeek-V4.1-Flash**](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash) and [**DeepSeek-V4.1-Flash-1017**](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017), systematically addressing key limitations from earlier versions. Across our benchmarks, DeepSeek-V4.1-Flash-1214 achieves overall performance on par with open-source models several times its size, though it still trails leading proprietary models.

<div align="center">

| Benchmark                  | DS-V4.1-Flash-1214 | DS-V4.1-Flash-1017 | Minimax M4 | Kimi K3.1 Pro | GPT 6.2 Sol | Claude Opus 5.5 |
| :------------------------- | :----------------: | :----------------: | :--------: | :-----------: | :---------: | :-------------: |
| Terminal-Bench 4.1         |        61.1        |        39.2        |    56.6    |     68.2      |    61.5     |      66.4       |
| Terminal-Bench Science 0.1 |        46.5        |        11.3        |    42.9    |     38.1      |    67.1     |      63.3       |
| SWE-sweep                  |        13.1        |        4.9         |    3.9     |      2.9      |    11.6     |      10.1       |
| OSWorld V2.1               |        83.3        |        74.9        |    80.0    |     79.6      |    75.5     |      87.2       |
| THU-ResearchMath           |        65.7        |        42.7        |    44.3    |     53.9      |    86.2     |      81.3       |

</div>

_Coding-agent benchmarks for DeepSeek-V4.1-Flash-1214 are evaluated using the Claude Code harness. THU-ResearchMath is a private benchmark from Tsinghua University comprising 65 research-level mathematics problems._

Compared with DeepSeek-V4.1-Flash-1017, DeepSeek-V4.1-Flash-1214 keeps total output length comparable while using parallel tool calling to substantially reduce tool-call round trips and wait time, dramatically shortening end-to-end task completion time.

<div align="center">
  <img src="assets/dsv41_pareto.png" width="90%" alt="Performance vs. wall-clock time Pareto frontier on DeepSWE v1.1 and Terminal-Bench 4.1" />
</div>

_Substantial improvement in the performance–wall-clock time Pareto frontier on coding (DeepSWE v1.1) and long-horizon (Terminal-Bench 4.1) tasks._

## Prompt Encoding

The [`encoding`](encoding/README.md) folder contains a self-contained Python reference implementation (`encoding.py`) with test cases for multi-turn conversations, tool calling, thinking mode, numeric reasoning effort, mid-conversation system messages, and interleaved image content. We also include a Jinja-format chat template ([`chat_template.jinja`](chat_template.jinja)) for reference only; in case of any discrepancy, the `encoding` implementation is authoritative.

For production use, we additionally release [deepseek-recipe](https://github.com/deepseek-ai/deepseek-recipe), a set of Rust libraries with Python bindings that provides the same prompt format as a maintained, protocol-aware toolkit. It converts Messages, Chat Completions, and Responses API requests into the Conversation format, encodes them into DeepSeek V4 and V4.1 prompts or token IDs, and parses model output back into complete or streamed responses — covering thinking, tool calls, images, and generation settings. Model inference, tool execution, and HTTP transport are left to the caller.

## Minimal Inference

Please refer to the [`inference`](inference/README.md) folder for instructions on weight conversion and running inference locally.

**Recommended sampling parameters:**

| Parameter        | Value     |
| :--------------- | :-------- |
| `temperature`    | 1.0       |
| `top_p`          | 1.0       |
| `context_window` | 1M tokens |
| `max_tokens`     | ≥ 256K    |

## License

This repository and the model weights are licensed under the [MIT License](LICENSE).

## Citation

```bibtex
@misc{deepseekai2026deepseekv41flash,
      title={DeepSeek-V4.1-Flash: Pushing the Limits of KV Cache Compression},
      author={DeepSeek-AI},
      year={2026},
}
```

## Contact

If you have any questions, please raise an issue or contact us at [service@deepseek.com](mailto:service@deepseek.com).
