---
license: apache-2.0
language:
  - en
  - zh
library_name: transformers
pipeline_tag: text-generation
tags:
  - llm
  - sparkx2_5
base_model:
  - XHToken/Spark-X2.6-4B
---

# Spark-X2.6-4B: Advancing the Frontier of On-Device Agents for Real-World Tasks

> [!IMPORTANT]
> **Empty final answer?** Thinking can use the whole output allowance. Turn thinking **Off** for direct extraction. For a short verification, start a fresh request with **Low + a separate 16–64 token reasoning cap** when supported. Give the visible answer room within `max_tokens`. Treat an empty final answer or a `length` stop as incomplete and validate the visible result.

> [!WARNING]
> **Transformers 5.0.0 can silently overwrite loaded Spark-X2.6-4B weights.** When loading the original BF16 checkpoint through the model's Transformers implementation, `_init_weights` can randomly reinitialize parameters after a successful load. The PR author found **25 of 34 checked tensors** overwritten. In our CPU reproduction on the pre-fix code, all four generation checks produced the same repeated token, with and without KV caching.
>
> Use **`transformers==4.57.1`** with the published Transformers quickstart. If you need Transformers 5.x, use **`transformers>=5.15.0` with the compatible model code in [anantshri's PR #69](https://huggingface.co/XHToken/Spark-X2.6-4B/discussions/69)**. The CPU matrix verified 5.15.0 and 5.24.1 on the PR branch. The PR also adds a guard against reinitializing loaded weights. This warning applies to the Transformers checkpoint loader. llama.cpp loads the GGUF directly and does not run `_init_weights`. [Tensor diagnosis](https://huggingface.co/XHToken/Spark-X2.6-4B/discussions/69#6b1ee5f53afa5f079918a04c) · [CPU reproduction](https://github.com/FenjuFu/Spark-X2.5/actions/runs/47824610452)

## Thinking-budget quick reference

| Preset        | Start here                                                     | llama-server settings                                                                                                                                                                           |
| ------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Off**       | Copy IDs, labels, or structured fields directly from a source. | `enable_thinking: false`. Try `max_tokens: 64` for a tiny answer and size it for the expected output.                                                                                           |
| **Low + cap** | Verify a few flagged fields against their source.              | `enable_thinking: true` and `reasoning_effort: "low"`. Start with `thinking_budget_tokens: 16–64` on a supported build. Raise `max_tokens` enough for the reasoning cap and the visible answer. |
| **High**      | Use for tasks that benefit from longer reasoning.              | `enable_thinking: true` and `reasoning_effort: "high"`. Try `max_tokens: 4096` as a starting total and measure completion before adjusting it.                                                  |

Set `enable_thinking` and `reasoning_effort` inside `chat_template_kwargs`. Put `thinking_budget_tokens` at the request root on llama.cpp b12556. Verify support in your runtime. [Full settings](./THINKING-BUDGET.md) · [Runnable Off and Low smoke checks](./THINKING-BUDGET.md#copy-and-run-the-subagent-smoke-checks) · [Empty-answer FAQ](./FAQ.md#why-did-extraction-return-an-empty-string)

### Subagent budget and evidence FAQ

- **Why is the final answer empty?** Reasoning can consume the full generation allowance. Start extraction Off, then use Low with an independent reasoning cap for a narrow verification if the runtime supports it. Check visible text and the actual stop reason. [Runnable Off and Low requests](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/blob/main/THINKING-BUDGET.md#copy-and-run-the-subagent-smoke-checks)
- **What if reasoning revisits the same decision?** The INT8/OpenCode report includes repeated decisions. Stop the repeated step and retry against the specific evidence and fields that still need checking. [Known subagent issues](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/blob/main/SUBAGENT-KNOWN-ISSUES.md)
- **What counts as verified?** Resolve the cited record, check the saved artifact and require exit code `0` from the actual validator. The countdown replay caught an unsupported citation and also exposed an incorrect extracted value. [Completion checks and evidence](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/blob/main/THINKING-BUDGET.md#require-evidence-before-accepting-subagent-completion)

### SkillHub documentation

[English README](https://github.com/iflytek/skillhub/blob/main/README.md) · [English quickstart](https://github.com/iflytek/skillhub/blob/main/docs/skillhub/en/quickstart.md)  
[日本語 README](https://github.com/iflytek/skillhub/blob/fc652c19d44c1ce9f6f515f895e7abda57f3afcf/README_ja.md) · [日本語クイックスタート](https://github.com/iflytek/skillhub/blob/fc652c19d44c1ce9f6f515f895e7abda57f3afcf/docs/skillhub/ja/quickstart.md) · [Japanese docs PR](https://github.com/iflytek/skillhub/pull/1257)  
[中文 README](https://github.com/iflytek/skillhub/blob/main/README_zh.md) · [中文快速开始](https://github.com/iflytek/skillhub/blob/main/docs/skillhub/quickstart.md)

[Run the CrossFoot example with Spark and SkillHub](./SKILLHUB-CROSSFOOT-QUICKSTART.md)

### Community Error Locator comparison

MadMike477 ran Spark-X2.6 1.7B and 4B Q8_0 locally in Unsloth with the same two synthetic Python fixtures, one response per model and fixture. The matched rerun used seed 42, temperature 0, thinking On, a 4,096-token reasoning cap, and a no-shell instruction. Both models found the initiating error in both cases. With the attached traceback, 4B traced the exception through lines 12 → 14 → 21 → 24 → 29 without requesting terminal execution. The 1.7B transcript includes terminal requests. Both final answers omitted the synthetic Bearer value and answered in Chinese despite the English prompt. [Author’s matched results and original transcripts](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/discussions/20#6b1c349d6e94f543205f2530)

The public regression scores the inferred verdict for missing evidence, exact traceback lines, redaction, analyzer status, and tool requests separately. In a separate condensed CPU replay, both checkpoints (1.7B Q8_0 and 4B Q4_K_M) marked the source-only diagnosis as inferred and both missed the exact initiating exception name. The 4B replay also used the caller line as the root line in the attached case. [Runnable checks and raw CPU results](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/blob/5a93ded38a6d1d1be7ee87761ca096131dd3a4b3/SUBAGENT-KNOWN-ISSUES.md#error-locator-evidence-and-tool-boundaries)

## Agentic and subagent workflows

- **Round 1 — bulk field extraction.** Turn thinking **Off** (`chat_template_kwargs.enable_thinking: false` in llama.cpp). Size the output limit for the expected JSON, then parse it and check the required fields.
- **Phase C — targeted verification.** Send only the flagged fields and their source evidence. Start with **Low** and a separate **16–64 token reasoning budget** on runtimes that support it (`thinking_budget_tokens` on llama.cpp b12556). Leave room for the final answer in `max_tokens`, which also counts reasoning. Treat empty or truncated output as incomplete.
- **Runner completion gate.** Require the validator’s actual exit code to be `0` and check the saved artifact against its source. The [two-stage smoke example](./THINKING-BUDGET.md#copy-and-run-the-subagent-smoke-checks) shows the Off request, a bounded Low request, and a validator that returns a failing exit code for empty or wrong output.

[Thinking budget guide](./THINKING-BUDGET.md) · [Known subagent issues and regression fixtures](./SUBAGENT-KNOWN-ISSUES.md) · [Subagent field report](https://huggingface.co/XHToken/Spark-X2.6-4B/discussions/29#6b173a88edbea5398d304d2c)

[Structured extraction and source evidence](./FAQ.md#structured-extraction-and-source-evidence) · [Transformers compatibility for the 4B Safetensors checkpoint](https://huggingface.co/XHToken/Spark-X2.6-4B#transformers-inference-compatibility)

> **Observed limits.** In [GGUF discussion #12](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/discussions/12#6b0fb88e96a51ae538d9afd7), the independent llama.cpp replay on AtomicChat Q5_K_M returned empty final content in 9 of 10 turns across five original-prompt configurations at 1,024 or 2,048 generated tokens per turn. In [4B discussion #70](https://huggingface.co/XHToken/Spark-X2.6-4B/discussions/70), the reporter's Q4_K_M / Ollama 0.40.19 test included a thinking-on turn that reached 6,000 tokens without a final answer. In a separate local Q4_K_M / llama.cpp extraction check using the same 64-token cap, High exhausted the cap with reasoning and empty final content. Off returned the expected JSON in 23 generated tokens. [The DSpark quick start](https://huggingface.co/XHToken/Spark-X2.6-4B-DSpark-GGUF#quick-start-on-cpu) uses the same extraction prompt. [Deployment and thinking FAQ](./FAQ.md) · [Thinking budget settings](./THINKING-BUDGET.md)

<div align="center">

[![Slack](https://img.shields.io/badge/Slack-Join-4A154B?logo=slack&logoColor=white)](https://join.slack.com/t/tokenspark/shared_invite/zt-432qf8l2f-5~dLyXv8uETr0P0UuC07nw)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/kTDE2Hg8aw)
[![YouTube](https://img.shields.io/badge/YouTube-Subscribe-FF0000?logo=youtube&logoColor=white)](https://www.youtube.com/@SparkLLM)
[![dev.to](https://img.shields.io/badge/dev.to-Follow-0A0A0A?logo=devdotto&logoColor=white)](https://dev.to/sparkllm)
[![Bluesky](https://img.shields.io/badge/Bluesky-Follow-0285FF?logo=bluesky&logoColor=white)](https://bsky.app/profile/sparkllm.bsky.social)
[![X](https://img.shields.io/badge/X-Follow-000000?logo=x&logoColor=white)](https://x.com/sparkllm)
[![Zhihu](https://img.shields.io/badge/Zhihu-Follow-0084FF?logo=zhihu&logoColor=white)](https://www.zhihu.com/people/zhiikz7qh7m)
[![WeChat](https://img.shields.io/badge/WeChat-Join-07C160?logo=wechat&logoColor=white)](images/xhtoken-wechat.jpg)

</div>

<p align="center">
  <img src="./images/benchmark.svg" alt="Spark-X2.6 benchmark comparison" width="1010">
</p>

## Introduction

A little over a month has passed since Spark-X2.5. In the rapidly evolving world of AI agents, that is enough time to rethink, refine, and move the frontier forward. Building on the Spark-X2.5-4B, we introduce **Spark-X2.6-4B**, the latest generation of our compact, general-purpose language models for on-device deployment.

Spark-X2.6-4B retains exactly the same architecture as Spark-X2.5-4B, achieving its capability gains through improved post-training. It delivers substantial improvements in coding, agent, long-context, multilingual, reasoning, etc. These advances enable more capable and practical on-device AI for developers and users tackling real-world tasks.

**Technical Highlights**:

- **Stronger Coding, Agentic, and Long-Context Capabilities**: The models deliver substantial improvements in agentic workflows involving complex tool use, multi-step planning, and software engineering. They achieve state-of-the-art performance among similarly sized open-source models, matching or even surpassing models with approximately 9B parameters.
- **Controllable Thinking Budget**: The models provide three configurable thinking levels—none, low, high—allowing applications to balance reasoning quality, latency, and inference cost dynamically.

## Benchmarks

We evaluate our models and compare them with leading on-device models of similar size across a broad range of tasks, including agent, code, math, general and knowledge.
Spark-X2.6-4B achieves best-in-class performance among models of comparable size, while matching or exceeding the performance of larger 9B models on several benchmarks.

<p align="center">
  <img src="./images/all_benchmark.svg" alt="all Spark-X2.6 benchmarks" width="1010">
</p>

## Edge Inference

Spark-X2.6-4B delivers inference efficiency on par with or better than comparable on-device models, including Qwen3.5-4B and Gemma-E4B. It combines this efficiency with stronger capabilities, making it a practical choice for responsive, resource-conscious on-device AI.

<p align="center">
  <img src="./images/inference.svg" alt="Spark-X2.6 inference" width="1010">
</p>

## Reasoning Effort Comparison

We compare high and low reasoning effort across agent, code, math, long-context, and general knowledge tasks. When switching from high to low, Spark-X2.6-1.7B average score decreases by `4.0` points, while its average output length drops by `37.3%`. For Spark-X2.6-4B, the average score decreases by `1.7` points, while average output length drops by `22.0%`. This flexibility allows developers to balance task performance and generation efficiency according to their application needs.
<p align="center">
  <img src="./images/reasoning_effort.svg" alt="Spark-X2.6 reasoning_effort" width="1010">
</p>

[Thinking and output budgets](./THINKING-BUDGET.md) · [Known subagent issues and runner checks](./SUBAGENT-KNOWN-ISSUES.md) · [GitHub troubleshooting](https://github.com/XHToken/Spark-X2.6/wiki/Thinking-Budget)

## Quickstart

### Transformers

Install the required version with `pip install transformers==4.57.1`.

```python
from transformers import AutoModelForCausalLM, AutoTokenizer
model_id = "XHToken/Spark-X2.6-4B"
tokenizer = AutoTokenizer.from_pretrained(model_id)
model = AutoModelForCausalLM.from_pretrained(
    model_id,
    trust_remote_code=True,
    torch_dtype="auto",
    device_map="auto",
)
messages = [{"role": "user", "content": "What is the capital of Anhui Province?"}]
inputs = tokenizer.apply_chat_template(
    messages,
    tokenize=True,
    add_generation_prompt=True,
    enable_thinking=True,
    return_dict=True,
    return_tensors="pt",
).to(model.device)
outputs = model.generate(
    **inputs,
    max_new_tokens=131072,
    do_sample=True,
    temperature=1.0,
    top_p=0.95,
    top_k=0,
)
print(tokenizer.decode(outputs[0][inputs["input_ids"].shape[-1]:], skip_special_tokens=True))
```

### SGLang

The examples below serve a local Spark-X2.6-4B checkpoint. Set `MODEL_PATH` to its absolute path before starting a container:

```bash
export MODEL_PATH=/absolute/path/to/Spark-X2.6-4B
```

#### Install SGLang

Use the pre-built image that tracks the Spark-X2.6 runtime:

##### For NVIDIA GPUs:

```bash
docker pull lmsysorg/sglang:nightly-dev-cu13-20260827-20621aa1
```

##### For Ascend NPUs:

```bash
# A3 daily build
export SGLANG_IMAGE=quay.io/ascend/sglang:main-cann9.0.0-a3

# A2 daily build (use this instead on A2 hardware)
export SGLANG_IMAGE=quay.io/ascend/sglang:main-cann9.0.0-910b

docker pull "$SGLANG_IMAGE"
```

#### Run Inference

The following commands start an OpenAI-compatible API server configured for a maximum context length of 1,048,576 tokens. This setting requires sufficient device memory; reduce `--context-length` when necessary.

#### Server

##### NVIDIA GPU:

```bash
docker run --rm -it \
  --gpus '"device=0"' \
  --ipc=host \
  -p 30000:30000 \
  -v "$MODEL_PATH:/root/Spark-X2.6-4B:ro" \
  lmsysorg/sglang:nightly-dev-cu13-20260827-20621aa1 \
  python -m sglang.launch_server \
    --model-path /root/Spark-X2.6-4B \
    --served-model-name spark2.6 \
    --tool-call-parser spark25 \
    --reasoning-parser qwen3 \
    --tp-size 1 \
    --mem-fraction-static 0.8 \
    --context-length 1048576 \
    --chat-template /root/Spark-X2.6-4B/chat_template.jinja \
    --host 0.0.0.0 \
    --port 30000
```

##### Ascend NPU:

```bash
docker run -it --rm -e ASCEND_USE_FIA=1 --network=host --ipc=host --shm-size=16g \
    --device=/dev/davinci0 --device=/dev/davinci1 --device=/dev/davinci2 --device=/dev/davinci3 \
    --device=/dev/davinci4 --device=/dev/davinci5 --device=/dev/davinci6 --device=/dev/davinci7 \
    --device=/dev/davinci8 --device=/dev/davinci9 --device=/dev/davinci10 --device=/dev/davinci11 \
    --device=/dev/davinci12 --device=/dev/davinci13 --device=/dev/davinci14 --device=/dev/davinci15 \
    --device=/dev/davinci_manager \
    --device=/dev/devmm_svm \
    --device=/dev/hisi_hdc \
    --volume /usr/local/sbin:/usr/local/sbin \
    --volume /usr/local/Ascend/driver:/usr/local/Ascend/driver \
    --volume /usr/local/Ascend/firmware:/usr/local/Ascend/firmware \
    --volume /etc/ascend_install.info:/etc/ascend_install.info \
    --volume /var/queue_schedule:/var/queue_schedule \
    --volume ~/.cache/:/root/.cache/ \
    --volume "$MODEL_PATH:/root/Spark-X2.6-4B:ro" \
    --entrypoint=python \
    "$SGLANG_IMAGE" \
    -m sglang.launch_server \
      --model-path /root/Spark-X2.6-4B \
      --served-model-name spark2.6 \
      --tool-call-parser spark25 \
      --reasoning-parser qwen3 \
      --tp-size 1 \
      --mem-fraction-static 0.8 \
      --context-length 1048576 \
      --chat-template /root/Spark-X2.6-4B/chat_template.jinja \
      --host 0.0.0.0 \
      --port 30000
```

#### Client

Thinking is enabled by default by both the chat template and the Qwen3 reasoning parser, default reasoning_effort set to "high". You can configure thinking behavior for each request through `chat_template_kwargs`: set `reasoning_effort` to "low" or "high", such as `"chat_template_kwargs": {"reasoning_effort": "low"}`, or set `"chat_template_kwargs": {"enable_thinking": false}` to disable thinking.

```bash
curl -s http://localhost:30000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "spark2.6",
    "messages": [
      {
        "role": "user",
        "content": "安徽的省会在哪里？"
      }
    ],
    "chat_template_kwargs": {"reasoning_effort": "low"},
    "max_tokens": 131072,
    "temperature": 1,
    "top_k": -1,
    "top_p": 0.95,
    "repetition_penalty": 1,
    "presence_penalty": 0,
    "frequency_penalty": 0
  }'
```

### vLLM

#### Deploy vLLM

vLLM provides an official Docker image for NVIDIA GPU deployment:

```bash
docker run --rm --gpus all \
  --ipc=host \
  -p 30000:30000 \
  -v "$MODEL_PATH:/models/Spark-X2.6-4B:ro" \
  vllm/vllm-openai:latest \
  --model /models/Spark-X2.6-4B \
  --port 30000 \
  --trust-remote-code \
  --served-model-name spark25 \
  --tensor-parallel-size 1 \
  --gpu-memory-utilization 0.7 \
  --enable-prefix-caching \
  --chat-template /models/Spark-X2.6-4B/chat_template.jinja
```

For Ascend NPUs, choose an official image for the fastest setup.

##### Ascend A2:

```bash
export IMAGE=quay.io/ascend/vllm-ascend:nightly-main
docker pull "$IMAGE"

export DEVICE=/dev/davinci0
export MODEL_CACHE="${HOME}/.cache"

mkdir -p "$MODEL_CACHE"

docker run --rm \
    --name vllm-ascend \
    --shm-size=1g \
    --device "$DEVICE" \
    --device /dev/davinci_manager \
    --device /dev/devmm_svm \
    --device /dev/hisi_hdc \
    -v /usr/local/dcmi:/usr/local/dcmi \
    -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi \
    -v /usr/local/Ascend/driver/lib64/:/usr/local/Ascend/driver/lib64/ \
    -v /usr/local/Ascend/driver/version.info:/usr/local/Ascend/driver/version.info \
    -v /etc/ascend_install.info:/etc/ascend_install.info \
    -v "$MODEL_CACHE:/root/.cache" \
    -p 8000:8000 \
    -it "$IMAGE" bash
```

##### Ascend A3:

```bash
export IMAGE=quay.io/ascend/vllm-ascend:nightly-main-a3
docker pull "$IMAGE"

export DEVICE0=/dev/davinci0
export DEVICE1=/dev/davinci1
export MODEL_CACHE="${HOME}/.cache"

mkdir -p "$MODEL_CACHE"

docker run --rm \
    --name vllm-ascend \
    --shm-size=1g \
    --device "$DEVICE0" \
    --device "$DEVICE1" \
    --device /dev/davinci_manager \
    --device /dev/devmm_svm \
    --device /dev/hisi_hdc \
    -v /usr/local/dcmi:/usr/local/dcmi \
    -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi \
    -v /usr/local/Ascend/driver/lib64/:/usr/local/Ascend/driver/lib64/ \
    -v /usr/local/Ascend/driver/version.info:/usr/local/Ascend/driver/version.info \
    -v /etc/ascend_install.info:/etc/ascend_install.info \
    -v "$MODEL_CACHE:/root/.cache" \
    -p 8000:8000 \
    -it "$IMAGE" bash
```

##### Ascend 950DT:

```bash
export IMAGE=quay.io/ascend/vllm-ascend:nightly-main-a5
docker pull "$IMAGE"

export MODEL_CACHE="${HOME}/.cache"

mkdir -p "$MODEL_CACHE"

docker run --rm \
    --name vllm-ascend \
    --net=host \
    --shm-size=1g \
    --device /dev/davinci0 \
    --device /dev/davinci_manager \
    --device /dev/devmm_svm \
    --device /dev/hisi_hdc \
    -v /usr/local/dcmi:/usr/local/dcmi \
    -v /usr/local/Ascend/driver/tools/hccn_tool:/usr/local/Ascend/driver/tools/hccn_tool \
    -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi \
    -v /usr/local/Ascend/driver/lib64/:/usr/local/Ascend/driver/lib64/ \
    -v /usr/local/Ascend/driver/version.info:/usr/local/Ascend/driver/version.info \
    -v /etc/ascend_install.info:/etc/ascend_install.info \
    -v "$MODEL_CACHE:/root/.cache" \
    -it "$IMAGE" bash
```

Install the Spark plugin inside the container:

```bash
pip install uv
uv venv ~/spark2_6
source ~/spark2_6/bin/activate
git clone https://github.com/XHToken/Spark-plugin.git
cd ./Spark-plugin
uv pip install .
```

#### Server

```bash
vllm serve "/models/Spark-X2.6-4B" \
 --port "30000" \
 --trust-remote-code \
 --served-model-name spark25 \
 --tensor-parallel-size 1 \
 --gpu-memory-utilization 0.7 \
 --enable-prefix-caching \
 --chat-template /models/Spark-X2.6-4B/chat_template.jinja
```

#### Client

```bash
curl -s http://127.0.0.1:30000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "spark25",
    "messages": [{"role": "user", "content": "What is the capital of Anhui Province?"}],
    "temperature": 1.0,
    "top_k": -1,
    "top_p": 0.95
  }'
```

### MLX

Spark-MLX-LLM runs the original Spark-X2.6 Hugging Face checkpoints locally. It supports Apple silicon GPU, Linux CPU, and NVIDIA CUDA on Linux. No GGUF conversion is required.

#### Installation

```bash
git clone https://github.com/XHToken/Spark-MLX-LLM.git
cd Spark-MLX-LLM

python3 -m venv .venv
source .venv/bin/activate

# Apple silicon
python -m pip install -e .
# Linux CPU
python -m pip install -e '.[cpu]'
# Linux with CUDA 12
python -m pip install -e '.[cuda12]'
# Linux with CUDA 13
python -m pip install -e '.[cuda13]'
```

#### Run Inference

```bash
spark-mlx-generate \
  --device gpu \
  --dtype bfloat16 \
  --model XHToken/Spark-X2.6-4B \
  --prompt "What is the capital of Anhui Province?" \
  --max-tokens 512 \
  --temp 0
```

### llama.cpp

> [!NOTE]
> Native `spark2_5` support requires [llama.cpp](https://github.com/ggml-org/llama.cpp/) `b10828` or later.

Run the model in the CLI:

```bash
llama cli -m /path/to/Spark-X2.6-4B-GGUF
```

Launch the OpenAI-compatible API server:

```bash
llama serve -m /path/to/Spark-X2.6-4B-GGUF
```

### Ollama

1. Download and install Ollama from [ollama.com](https://ollama.com/download) (v0.34.1 or later).

2. Run the model:

```bash
ollama run SparkLLM/Spark-X2.6-4B
```

### LM Studio

1. Download and install LM Studio from [lmstudio.ai](https://lmstudio.ai/download) (0.4.0 or later).

2. Search for "Spark-X2.6" in LM Studio and download the model.

3. Load the model and start chatting.

#### Spark-X2.6-4B reasoning controls

Install the [SparkLLM model definition](https://lmstudio.ai/sparkllm/spark-x2.6-4b-reasoning) to use the official 4B GGUF weights with selectable reasoning effort:

```bash
lms get sparkllm/spark-x2.6-4b-reasoning
```

In a new LM Studio chat, select **Spark X2.6 4B Reasoning**. Turn **Think** off for a direct answer. With **Think** on, click **High Reasoning** (the default) and select **Low** or **High**. In LM Studio 0.4.29 on Windows, the chat retained **Low** after switching to Library and reopening the same chat.

If you see only **Think**, check which model entry is selected. In that version, opening the base **Spark X2.6 4B** GGUF directly exposed only Off/On. [Direct-import issue](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/2693)

#### Run with the lms cli

```bash
# List available models
lms ls

# Run chat with Spark-X2.6
lms chat spark-x2.6
```

### Unsloth

[Download Unsloth Studio](https://unsloth.ai/)

> [!NOTE]
> The latest Unsloth Studio supports native Spark-X2.6 GGUF inference.

### Fine-Tuning

We recommend using [Llama-Factory](https://github.com/XHToken/LlamaFactory) to fine-tune the model.

## Community benchmarks

See the [community benchmark record](./COMMUNITY-BENCHMARKS.md) for the original author reports, prompts, hardware and runtime settings. Independent retests on the reported GPUs are pending.

## License

The Spark-X2.6 model series is licensed under the [Apache 2.0 License](https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/blob/main/LICENSE).

## Citation

If you find our work helpful, feel free to give us a cite.

```bibtex
@misc{sparkx2.6,
    title  = {Spark-X2.6-4B&1.7B: Advancing the Frontier of On-Device Agents for Real-World Tasks},
    author = {SparkLLM Team},
    year   = {2026}
}
```

## Follow for updates

[Follow SparkLLM](https://huggingface.co/XHToken) for new model releases, local runtime guides, and fixes. [Find updates and share feedback](https://huggingface.co/spaces/XHToken/README/discussions/2).
