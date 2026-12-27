---
license: other
license_name: mistral-5-ecosystem-open-weight-license
license_link: LICENSE.md
language:
  - en
  - fr
  - de
  - es
  - pt
  - it
  - ja
  - ko
  - ru
  - zh
  - ar
  - fa
  - id
  - ms
  - ne
  - pl
  - ro
  - sr
  - sv
  - tr
  - uk
  - vi
  - hi
  - bn
  - bg
  - hr
  - cs
  - da
  - nl
  - et
  - fi
  - el
  - hu
  - ga
  - lv
  - lt
  - mt
  - sk
  - sl
  - th
  - he
  - ta
  - te
  - kn
  - ml
  - mr
  - gu
  - ur
  - or
tags:
  - unsloth
  - mistral
base_model:
  - mistralai/NemoChonk-Nano-95B-A7B-Preview
---

## Read our How to [Run Mistral 5 Nano (NemoChonk 95B) Guide!](https://unsloth.ai/docs/models/mistral-5-nemochonk)

<div>
  <p style="margin: 0 0 8px;">
    <em><a href="https://unsloth.ai/docs/basics/dynamic-3.0-ggufs">Unsloth Dynamic v3.1 GGUFs</a> achieve superior accuracy for local inference.</em>
  </p>
  <div style="display: flex; gap: 5px; align-items: center; ">
    <a href="https://github.com/unslothai/unsloth/">
      <img style="margin: 0;" src="https://github.com/unslothai/unsloth/raw/main/images/unsloth%20new%20logo.png" width="133" alt="Unsloth">
    </a>
    <a href="https://discord.gg/unsloth">
      <img style="margin: 0;" src="https://github.com/unslothai/unsloth/raw/main/images/Discord%20button.png" width="173" alt="Join our Discord">
    </a>
    <a href="https://unsloth.ai/docs/models/mistral-5-nemochonk">
      <img style="margin: 0;" src="https://raw.githubusercontent.com/unslothai/unsloth/refs/heads/main/images/documentation%20green%20button.png" width="143" alt="Mistral 5 Nano (NemoChonk 95B) documentation">
    </a>
  </div>
  <ul style="margin: 0;">
    <li>Run NemoChonk 95B at <strong>172 tok/s</strong> on an <strong>RTX 5090</strong> with <a href="https://unsloth.ai/docs/desktop">Unsloth Desktop</a>.</li>
    <li>See our <a href="https://unsloth.ai/docs/models/mistral-5-nemochonk">NemoChonk guide</a> for RAM/VRAM requirements and how to run locally with Unsloth or llama.cpp.</li>
  </ul>
</div>

---

# Mistral 5 Nano Preview

Mistral 5 Nano Preview, part of the NemoChonk family, matches the frontier performance of other open-source frontier models in a mixture-of-experts package with 95.2B total parameters and 6.7B active parameters, small enough to serve on a single GPU.

Key strengths:

- Frontier-class intelligence with only 6.7B active parameters, which keeps inference cost low at high volume.
- Small GPU footprint: runs on one H100 or H200.
- 1M-token context window for long documents and extended agentic sessions.
- Multimodal input: text and image in, text out.
- Tunable reasoning effort (low, high, max) to trade response time for accuracy on a per-request basis.

Mistral 5 Nano Preview is the first model we jointly pretrained with NVIDIA through the Nemotron Coalition.

## Specifications

| Specification     | Value                                   |
| ----------------- | --------------------------------------- |
| Total parameters  | 95.2B                                   |
| Active parameters | 6.7B                                    |
| Context window    | 1M tokens                               |
| Precision         | MXFP4                                   |
| Required hardware | 1x H100 or 1x H200 (FP8)                |
| Tokenizer         | n4-v6 (~262k vocabulary)                |
| Modalities        | Text and image input, text output       |
| Reasoning effort  | Low / High / Max (default: High)        |
| License           | Mistral 5 Ecosystem Open-Weight License |

## Intended Use

Mistral 5 Nano Preview is built for developers and enterprises that need frontier-class language and vision capabilities on a small GPU footprint. It fits high-volume production workloads such as chat and copilots, code generation, summarization, translation across its roughly 50 supported languages, and long-document or agentic workflows that take advantage of its 1M-token context window. It also gives researchers a frontier-class model they can run and fine-tune locally. Mistral 5 Nano Preview is not designed for medical diagnosis, legal advice, or other high-stakes decisions without human review.

## Usage Guidelines

**Reasoning effort:**

| Effort         | Characteristics                                            |
| -------------- | ---------------------------------------------------------- |
| Low            | Fastest responses, suited to simple and well-defined tasks |
| High (default) | Balances response time and accuracy for most workloads     |
| Max            | Most thorough reasoning, suited to complex multi-step task |

**Prompting tips:**

- Give the model a clear system message that states the task, the desired format, and any constraints.
- Use few-shot examples when the output needs to follow a specific structure.
- For agentic workflows, decompose the task into explicit steps and define the tools the model can call.
- Set reasoning effort per request: low for latency-sensitive calls, max for complex reasoning.

**Recommended sampling:** `temperature=1.0`, `top_p=1.0` and `min_p=0.005`.

## Benchmarks

### Artificial Analysis Intelligence Index v5.0.2

| Benchmark                             | Mistral 5 Nano Preview (Max)<br>95.2B total, 6.7B active | Inkling 2 Small<br>594B total, 17B active | Qwen4 35B A3B (xhigh)<br>35B total, 3B active | Qwen3.8-Flash-Next<br>125B total, 6B active |
| ------------------------------------- | -------------------------------------------------------- | ----------------------------------------- | --------------------------------------------- | ------------------------------------------- |
| **Intelligence Index total**          | **35.7**                                                 | 30.7                                      | 24.7                                          | 28.2                                        |
| AA-Briefcase v1.1                     | **54.6**                                                 | 51.4                                      | 49.4                                          | 53.2                                        |
| AutomationBench-AA                    | **70.2**                                                 | 45.6                                      | 57.9                                          | 55.9                                        |
| GDP.pdf                               | 23.6                                                     | **25.2**                                  | 15.6                                          | 15.6                                        |
| FrontierCode 2.0-AA                   | **28.2**                                                 | 25.4                                      | 16.1                                          | 27.1                                        |
| Terminal-Bench 4.1                    | **32.8**                                                 | 13.6                                      | 21.2                                          | 24.2                                        |
| Terminal-Bench-Science 0.1            | **18.1**                                                 | 5.7                                       | 5.2                                           | 7.1                                         |
| CritPt v2 Hard                        | **40.0**                                                 | 35.0                                      | 13.5                                          | 24.5                                        |
| AA-Omniscience v1.1 Accuracy          | 19.7                                                     | **33.8**                                  | 18.9                                          | 23.5                                        |
| AA-Omniscience v1.1 Non-hallucination | **82.4**                                                 | 73.3                                      | 79.6                                          | 53.2                                        |
| HLE-Diamond                           | 24.6                                                     | **28.7**                                  | 11.1                                          | 16.3                                        |

Parameter counts are as reported by each model's maker. Qwen4 35B A3B's 35B excludes its 20B n-gram embedding and 2B MTP head, and Qwen3.8-Flash-Next's 125B excludes its 51B n-gram embedding and 4B MTP head.

### Artificial Analysis Coding Agent Index v2.1

The equal-weight average of three agentic coding evaluations, each run in a coding-agent harness: Terminal-Bench 4.1, SWE-Atlas-QnA-AA and FrontierCode 2.0.

| Benchmark                    | Mistral 5 Nano Preview (Max)<br>95.2B total, 6.7B active<br>Mistral Vibe | GLM-5.3-Flash (Max)<br>320B total, 18B active<br>Mistral Vibe | Inkling 2 Small<br>594B total, 17B active | Qwen4 35B A3B (xhigh)<br>35B total, 3B active | Qwen3.8-Flash-Next<br>125B total, 6B active |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------- | ------------------------------------------- |
| **Coding Agent Index total** | 31.1                                                                     | **36.8**                                                      | –                                         | –                                             | –                                           |
| Terminal-Bench 4.1           | 25.8                                                                     | **34.3**                                                      | –                                         | –                                             | –                                           |
| SWE-Atlas-QnA-AA             | 48.4                                                                     | **57.3**                                                      | –                                         | –                                             | –                                           |
| FrontierCode 2.0             | **19.2**                                                                 | 18.8                                                          | –                                         | –                                             | –                                           |

Artificial Analysis has not yet published Coding Agent Index scores for Inkling 2 Small, Qwen4 35B A3B or Qwen3.8-Flash-Next (–). For reference, we compare against GLM-5.3-Flash, a considerably larger open-weight model (320B total, 18B active parameters, versus Nano's 95.2B total and 6.7B active), run by Artificial Analysis in the same Mistral Vibe harness as Nano.

### Artificial Analysis Cyber Index v1

Preliminary. The equal-weight average of three defensive-security evaluations, each starting from source code: finding and patching weaknesses (CWE-Bench-AA), triaging scanner findings (DeepsecBench-AA, F2 score), and finding, reproducing and patching memory-safety bugs (CyberGym-E2E-AA).

| Benchmark             | Mistral 5 Nano Preview<br>95.2B total, 6.7B active | GLM-5.3-Flash (Max)<br>320B total, 18B active | Inkling 2 Small<br>594B total, 17B active | Qwen4 35B A3B (xhigh)<br>35B total, 3B active | Qwen3.8-Flash-Next<br>125B total, 6B active |
| --------------------- | -------------------------------------------------- | --------------------------------------------- | ----------------------------------------- | --------------------------------------------- | ------------------------------------------- |
| **Cyber Index total** | **64.4**                                           | 49.9                                          | –                                         | –                                             | –                                           |
| CWE-Bench-AA          | **68.3**                                           | 55.8                                          | –                                         | –                                             | –                                           |
| DeepsecBench-AA (F2)  | **41.6**                                           | 19.9                                          | –                                         | –                                             | –                                           |
| CyberGym-E2E-AA       | **83.2**                                           | 74.0                                          | –                                         | –                                             | –                                           |

### Query the server

The server exposes an OpenAI-compatible API. Client examples are collapsed
below.

<details>
<summary>Quick curl check</summary>

```bash
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistralai/NemoChonk-Nano-95B-A7B-Preview",
    "messages": [
      {"role": "user", "content": "How many primes are there below 100?"}
    ],
    "reasoning_effort": "high",
    "temperature": 1.0,
    "top_p": 1.0,
    "min_p": 0.005
  }'
```

</details>

## Changelog

- December 17, 2026: Initial release of Mistral 5 Nano (Preview).

## Ethical Considerations

**Risk mitigations.** Mistral 5 Nano Preview uses the same safety post-training approach as our previous releases. Preliminary evaluations show refusal rates of 97.7% to 100% on malicious cyber request benchmarks (StrongREJECT, JailbreakBench, and AgentHarm cyber subsets). External red teaming is ongoing, and we will publish results when they are available.

**Known limitations.** Preliminary evaluations show the model is not best in class on offensive cyber capabilities. Like all language models, Mistral 5 Nano Preview can produce inaccurate or fabricated information, may underperform on languages beyond its supported set, and can be sensitive to prompt formatting.

**Failure modes.** The model may hallucinate facts, misclassify edge-case inputs, or produce unreliable output on tasks that require current information beyond its training data. Agentic workflows should include human review for high-impact actions.

## Model Provenance

- Pretrained from scratch with no base model, using a two-phase 70/30 data curriculum.
- Jointly pretrained with NVIDIA through the Nemotron Coalition.
- Mixture-of-experts architecture with 72 sublayers, 512 routed experts (top-10) plus a shared expert, shortcut MoE, multi-token prediction trained from scratch, and a GDP linear-attention hybrid.
- Trained with the Muon optimizer (AdamW for the router) at MXFP8 precision.
- Pretraining ran on the NVIDIA DSX AI Factory Platform using Megatron.
- Post-training follows the same alignment and safety approach as our previous releases.

## License

Mistral 5 Nano Preview is released under the Mistral 5 Ecosystem Open-Weight License, a modified version of the MIT license for commercial and non-commercial use. Operating a Model-as-a-Service business or use by organizations with annual revenue above $1B (or the equivalent in other currencies) requires a separate agreement with Mistral.

_You must not use this model in a manner that infringes, misappropriates, or otherwise violates any third party’s rights, including intellectual property rights._
