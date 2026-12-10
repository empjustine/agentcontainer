---
license: mit
base_model:
  - inclusionAI/Ling-3.2-air
pipeline_tag: image-text-to-text
library_name: llama.cpp
tags:
  - gguf
  - reap
  - expert-pruning
  - bailingmoe3
  - mixture-of-experts
  - vision
  - video
  - conversational
  - arxiv:2510.13999
---

> This is an experimental REAP.

# Ling-3.2-air REAP-472 (115B total / 5.5B active) - GGUF

[472 of 512 routed experts kept per layer (59/64 per router group across `n_group=8`) - 8% of experts pruned] from [inclusionAI/Ling-3.2-air](https://huggingface.co/inclusionAI/Ling-3.2-air) (124B total / 5.5B active).

**Method:** one-shot REAP (Router-weighted Expert Activation Pruning, [arXiv:2510.13999](https://arxiv.org/abs/2510.13999)) - experts scored by router-gate-value × output-L2-norm over calibration data, lowest-scoring deleted uniformly per router group to preserve grouped top-k routing. No fine-tuning, no recovery training.

**Calibration:** 653K tokens (1,024 samples), 75/15/10 coding / math & reasoning / general chat.

**Quants in this repo** (all cut from the pruned BF16 master; NextN/MTP block omitted): `Q8_0`, `Q4_K_M`, `Q2_K` — sibling FP8 safetensors live in [bloomer010/Ling-3.2-air-REAP-472](https://huggingface.co/bloomer010/Ling-3.2-air-REAP-472).

Every text quant requires the bundled 875 MB `mmproj-model-f16.gguf` file for vision input.<br>
Text-only chat works without it.

## 🦙🦙 llama.cpp 🦙🦙

**Supported in stock llama.cpp, any build b11190 or newer.**

To run with `llama-server`:

```bash
llama-server \
  -m Ling-3.2-air-REAP-472-Q4_K_M.gguf \
  --mmproj mmproj-model-f16.gguf \
  --jinja
```

## Quant Sizing

Generally...<br>
Larger files = More precision.<br>
Smaller files = More compression = More slop and misbehavin'.

Weights and context share your memory, so be sure to leave headroom.

With less VRAM than the file size, keep the experts on CPU and the rest on GPU, e.g.:

```bash
llama-server \
  -m Ling-3.2-air-REAP-472-Q4_K_M.gguf \
  --mmproj mmproj-model-f16.gguf \
  -ngl 99 -ot "ffn_.*_exps\.weight=CPU" -c 32768 \
  --jinja
```

## Usage

Recommended sampling from the source model card: `temperature 1.0`, `top_p 0.95`, `top_k 20`. Thinking mode is on by default; disable per request with `"chat_template_kwargs": {"enable_thinking": false}`.

### Images

```bash
./build/bin/llama-server \
  -m Ling-3.2-air-REAP-472-Q4_K_M.gguf \
  --mmproj mmproj-model-f16.gguf \
  -c 131072 \
  -ngl auto \
  --flash-attn auto \
  --temp 1.0 --top-p 0.95 --top-k 20 \
  --jinja
```

Then attach an image in the web UI, or via the API:

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "Describe this image."},
        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,..."}}
      ]
    }]
  }'
```

### Video

Video input uses the same chat API with `video_url` content parts. Frames are sampled and encoded by the same vision tower.

## Additional MoE Information

MoE placement can be adjusted for available VRAM with `-ncmoe N`.
