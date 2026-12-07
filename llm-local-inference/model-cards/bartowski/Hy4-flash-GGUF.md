---
quantized_by: bartowski
pipeline_tag: image-text-to-text
license_link: https://huggingface.co/tencent/Hy4-flash/blob/main/LICENSE
tags:
  - hunyuan
  - hy4-flash
  - moe
  - multimodal
  - instruct
license: other
base_model: tencent/Hy4-flash
license_name: tencent-hy-license
base_model_relation: quantized
---

## Llamacpp imatrix Quantizations of Hy4-flash by tencent

Using <a href="https://github.com/ggml-org/llama.cpp/">llama.cpp</a> release <a href="https://github.com/ggml-org/llama.cpp/releases/tag/b12843">b12843</a> for quantization.

Original model: https://huggingface.co/tencent/Hy4-flash

<p>An instruction-tuned vision-language chat model built on the Hy4 flash mixture-of-experts backbone from Tencent, for everyday productivity tasks such as document processing, search, and slide creation, with a switch for reasoning on or off. It accepts text and images. <em>(AI generated)</em></p>

**Model details:**

- Parameter count: 220B (source checkpoint)
- Input support: text, image (with mmproj file) - [details](#multimodal)
- Speculative decoding: no
- imatrix: yes - [details](#imatrix)

[How to run](#how-to-run)

## Prompt format

```
<｜hy_start:opensource｜>system<｜hy_middle:opensource｜>{system_prompt}<｜reasoning_mode:opensource｜>reasoning_effort:high<｜hy_end:opensource｜><｜hy_start:opensource｜>user<｜hy_middle:opensource｜>{prompt}<｜hy_end:opensource｜><｜hy_start:opensource｜>assistant<｜hy_middle:opensource｜><think:opensource>
```

<details><summary>Prompt format with tool definitions</summary>

```
<｜hy_start:opensource｜>system<｜hy_middle:opensource｜># Tools

You may call one or more functions to assist with the user query.

You are provided with function signatures within <tools></tools> XML tags:
<tools>
{"name": "get_stock_price", "description": "Get the current stock price", "parameters": {"type": "object", "properties": {"symbol": {"type": "string", "description": "The stock symbol, e.g. AAPL, GOOG"}}, "required": ["symbol"]}}
</tools>

For function call returns, you should first print <tool_calls:opensource>
For each function call, you should return object like:
<tool_call:opensource>{function-name}<arg_key:opensource>{arg-key-1}</arg_key:opensource><arg_value:opensource>{arg-value-1}</arg_value:opensource><arg_key:opensource>{arg-key-2}</arg_key:opensource><arg_value:opensource>{arg-value-2}</arg_value:opensource>...</tool_call:opensource>
At the end of function call returns, you should print </tool_calls:opensource>

{system_prompt}<｜reasoning_mode:opensource｜>reasoning_effort:high<｜hy_end:opensource｜><｜hy_start:opensource｜>user<｜hy_middle:opensource｜>{prompt}<｜hy_end:opensource｜><｜hy_start:opensource｜>assistant<｜hy_middle:opensource｜><think:opensource>
```

</details>

**Don't know which to choose?** Grab [Q4_K_M](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_K_M) (141.90GB) - usually a good mix of size and performance. Download instructions available [here](#downloading-using-the-hugging-face-cli)

## Available files:

| Filename                                                                                              | Quant type | File Size | Split | Description                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | ---------- | --------- | ----- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Hy4-flash-Q8_0.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q8_0)       | Q8_0       | 232.82GB  | true  | Extremely high quality, generally unneeded but max available quant.                                                            |
| [Hy4-flash-Q6_K.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q6_K)       | Q6_K       | 204.47GB  | true  | Very high quality, near perfect, _recommended_.                                                                                |
| [Hy4-flash-Q6_K_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q6_K_S)   | Q6_K_S     | 198.32GB  | true  | Very high quality, near perfect, a little smaller than Q6_K with almost all of the model at Q6_K precision, _recommended_.     |
| [Hy4-flash-Q5_K_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q5_K_M)   | Q5_K_M     | 166.15GB  | true  | High quality, _recommended_.                                                                                                   |
| [Hy4-flash-Q5_K_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q5_K_S)   | Q5_K_S     | 158.69GB  | true  | High quality, _recommended_.                                                                                                   |
| [Hy4-flash-Q4_K_L.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_K_L)   | Q4_K_L     | 149.52GB  | true  | The large size of Q4_K, between Q4_K_M and Q5_K_S: more of the most sensitive weights kept at higher precision, _recommended_. |
| [Hy4-flash-Q4_K_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_K_M)   | Q4_K_M     | 141.90GB  | true  | Good quality, default size for most use cases, _recommended_.                                                                  |
| [Hy4-flash-Q4_1.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_1)       | Q4_1       | 137.33GB  | true  | Legacy format, similar performance to Q4_K_S but with improved tokens/watt on Apple silicon.                                   |
| [Hy4-flash-Q4_K_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_K_S)   | Q4_K_S     | 135.93GB  | true  | Slightly lower quality with more space savings, _recommended_.                                                                 |
| [Hy4-flash-IQ4_NL.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ4_NL)   | IQ4_NL     | 133.87GB  | true  | Similar to IQ4_XS, but slightly larger.                                                                                        |
| [Hy4-flash-Q4_0.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q4_0)       | Q4_0       | 124.08GB  | true  | Legacy format, kept for compatibility with older tools.                                                                        |
| [Hy4-flash-IQ4_XS.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ4_XS)   | IQ4_XS     | 123.11GB  | true  | Decent quality, smaller than Q4_K_S with similar performance, _recommended_.                                                   |
| [Hy4-flash-IQ3_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ3_M)     | IQ3_M      | 116.78GB  | true  | Medium-low quality, new method with decent performance comparable to Q3_K_M.                                                   |
| [Hy4-flash-Q3_K_L.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q3_K_L)   | Q3_K_L     | 114.76GB  | true  | Lower quality but usable, good for low RAM availability.                                                                       |
| [Hy4-flash-Q3_K_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q3_K_M)   | Q3_K_M     | 111.04GB  | true  | Low quality.                                                                                                                   |
| [Hy4-flash-IQ3_XS.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ3_XS)   | IQ3_XS     | 107.21GB  | true  | Lower quality, new method with decent performance, slightly better than Q3_K_S.                                                |
| [Hy4-flash-Q3_K_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q3_K_S)   | Q3_K_S     | 106.68GB  | true  | Low quality, _not_ recommended.                                                                                                |
| [Hy4-flash-IQ3_XXS.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ3_XXS) | IQ3_XXS    | 102.26GB  | true  | Lower quality, new method with decent performance, comparable to Q3 quants.                                                    |
| [Hy4-flash-Q2_K.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-Q2_K)       | Q2_K       | 95.79GB   | true  | Very low quality but surprisingly usable.                                                                                      |
| [Hy4-flash-IQ2_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ2_M)     | IQ2_M      | 92.13GB   | true  | Relatively low quality, uses SOTA techniques to be surprisingly usable.                                                        |
| [Hy4-flash-IQ2_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ2_S)     | IQ2_S      | 86.74GB   | true  | Low quality, uses SOTA techniques to be usable.                                                                                |
| [Hy4-flash-IQ2_XS.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ2_XS)   | IQ2_XS     | 84.19GB   | true  | Low quality, uses SOTA techniques to be usable.                                                                                |
| [Hy4-flash-IQ2_XXS.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ2_XXS) | IQ2_XXS    | 81.79GB   | true  | Very low quality, uses SOTA techniques to be usable.                                                                           |
| [Hy4-flash-IQ1_M.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ1_M)     | IQ1_M      | 74.99GB   | true  | Extremely low quality, _not_ recommended.                                                                                      |
| [Hy4-flash-IQ1_S.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/Hy4-flash-IQ1_S)     | IQ1_S      | 70.90GB   | true  | Extremely low quality, _not_ recommended.                                                                                      |

**About these sizes:** 29 % of this model's weights (`per_layer_token_embd` (96 wide), `attn_k_b` (192 wide), `indexer_compressor_gate` (128 wide) and `indexer_compressor_value` (128 wide)) have row widths that llama.cpp's 256-wide K and IQ block types cannot use, so each size gives them one of the 32-wide types instead (Q4_0 to Q8_0, or IQ4_NL), whatever type its name asks for, and the files above are closer together in size than usual.

Download a specific file:

```
hf download bartowski/Hy4-flash-GGUF --include "Hy4-flash-Q4_K_M/*" --local-dir ./
```

## Downloading using the Hugging Face CLI

<details>
  <summary>Click to view download instructions</summary>

First, make sure you have the Hugging Face CLI installed:

```
pip install -U "huggingface_hub[cli]"
```

Download a specific file:

```
hf download bartowski/Hy4-flash-GGUF --include "Hy4-flash-Q4_K_M/*" --local-dir ./
```

The files marked `true` in the Split column above are stored as multiple parts in a folder. To download all the parts to a local folder, run:

```
hf download bartowski/Hy4-flash-GGUF --include "Hy4-flash-Q8_0/*" --local-dir ./
```

You can either specify a new local-dir (Hy4-flash-Q8_0) or download them all in place (./)

</details>

## How to run

These quants run with [llama.cpp](https://github.com/ggml-org/llama.cpp) - installable in one line via [llama.app](https://llama.app/):

```
curl -LsSf https://llama.app/install.sh | sh
llama-server -hf bartowski/Hy4-flash-GGUF:Q4_K_M
```

llama-server includes a built-in chat web UI, served at http://localhost:8080 by default.

These quants were made with llama.cpp release b12843 - if this model's architecture is newly supported, you'll need that release or newer to run them.

They also work in: [LM Studio](https://lmstudio.ai/) · [koboldcpp](https://github.com/LostRuins/koboldcpp) · [ramalama](https://github.com/containers/ramalama) · [Jan AI](https://www.jan.ai/) · [Text Generation Web UI](https://github.com/oobabooga/text-generation-webui) · [LoLLMs](https://github.com/ParisNeo/lollms) · [Atomic Chat](https://atomic.chat/)

## Multimodal

This model supports image input. Alongside the quants, this repo includes the multimodal projector files [mmproj-Hy4-flash-bf16.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/blob/main/mmproj-Hy4-flash-bf16.gguf) and [mmproj-Hy4-flash-f16.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/blob/main/mmproj-Hy4-flash-f16.gguf), which pair with any quant above.

llama.cpp downloads the mmproj automatically when using `-hf` as shown above; if you're loading files manually, pass it with `--mmproj`.

## Per-tensor layouts

Some of these files were built with a layout computed for this model instead of llama.cpp's standard one-size-fits-all rules. A Q4_K_M is still mostly Q4_K; the extra precision goes to the weights this particular model is most sensitive to. The S, M or L in a name says how much of the model stays at the base precision: about 90 % for S, 70 % for M and 50 % for L. An `_L` name is simply the large size of its family. Q4_K_L is to Q4_K_M what Q4_K_M is to Q4_K_S; Q6_K_S, Q6_K and Q6_K_L are the small, medium and large sizes of Q6_K, with Q6_K_L about halfway to Q8_0. In earlier releases an `_L` name meant the embedding and output weights were kept at Q8_0; in these files it means the larger size of the base type. There is no size target, so each file's bits per weight is reported rather than promised.

The layout each of these files was built with is published in the [`layouts/`](https://huggingface.co/bartowski/Hy4-flash-GGUF/tree/main/layouts) folder: `<file>.tensor-types.txt` is the exact `--tensor-type-file` given to `llama-quantize`, and `<file>.layout.json` records how it was computed, including the generator version, the llama.cpp release and the commit, so any of them can be rebuilt. The code that computed them is public at [`quantization-config`](https://github.com/bartowski1182/quantization-config); its tag `key-e91381584eebe40f` is the exact snapshot these files record. The method is described in [this write-up](https://huggingface.co/blog/bartowski/per-tensor-layout-maps-for-gguf-quantization).

Checked on this model before any of these files were released: Q4_K_M reached 0.71×, Q3_K_M 0.61× and IQ1_S 0.40× the KL divergence of the standard layout at the same file size.

<details>
<summary>Layout details</summary>

Files built from a computed layout:

| Quant   | Size     | Body bits/weight | File bits/weight | Body kept at base type |
| ------- | -------- | ---------------- | ---------------- | ---------------------- |
| Q6_K    | 204.47GB | 7.03             | 7.47             | 71 %                   |
| Q6_K_S  | 198.32GB | 6.71             | 7.25             | 90 %                   |
| Q5_K_M  | 166.15GB | 6.07             | 6.07             | 70 %                   |
| Q5_K_S  | 158.69GB | 5.69             | 5.80             | 91 %                   |
| Q4_K_L  | 149.52GB | 5.42             | 5.46             | 50 %                   |
| Q4_K_M  | 141.90GB | 5.02             | 5.19             | 70 %                   |
| Q4_K_S  | 135.93GB | 4.72             | 4.97             | 90 %                   |
| IQ4_NL  | 133.87GB | 5.02             | 4.89             | 70 %                   |
| IQ4_XS  | 123.11GB | 4.46             | 4.50             | 90 %                   |
| IQ3_M   | 116.78GB | 4.14             | 4.27             | 50 %                   |
| Q3_K_L  | 114.76GB | 4.03             | 4.19             | 50 %                   |
| Q3_K_M  | 111.04GB | 3.84             | 4.06             | 70 %                   |
| IQ3_XS  | 107.21GB | 3.64             | 3.92             | 90 %                   |
| Q3_K_S  | 106.68GB | 3.61             | 3.90             | 90 %                   |
| IQ3_XXS | 102.26GB | 3.39             | 3.74             | 70 %                   |
| Q2_K    | 95.79GB  | 3.05             | 3.50             | 70 %                   |
| IQ2_M   | 92.13GB  | 2.86             | 3.37             | 70 %                   |
| IQ2_S   | 86.74GB  | 2.58             | 3.17             | 70 %                   |
| IQ2_XS  | 84.19GB  | 2.45             | 3.08             | 90 %                   |
| IQ2_XXS | 81.79GB  | 2.33             | 2.99             | 70 %                   |
| IQ1_M   | 74.99GB  | 1.97             | 2.74             | 70 %                   |
| IQ1_S   | 70.90GB  | 1.76             | 2.59             | 70 %                   |

Checked on this model: the computed layout against the standard one, measured by KL divergence against the unquantized model. The ratio compares each computed file with the standard ladder read at that file's own size, so it can differ from the two KLD columns when the two files differ in size.

| Quant  | Computed layout KLD | Standard layout KLD | Ratio at equal size | Size vs standard file |
| ------ | ------------------- | ------------------- | ------------------- | --------------------- |
| Q4_K_M | 0.2265 ± 0.0046     | 0.3396 ± 0.0059     | 0.71×               | +2.3 %                |
| Q3_K_M | 0.3724 ± 0.0062     | 0.6703 ± 0.0092     | 0.61×               | +3.7 %                |
| IQ1_S  | 1.4457 ± 0.0130     | 4.0807 ± 0.0174     | 0.40×               | +4.1 %                |

How it works: the base type is a floor for every body tensor and a fixed share of the body bytes stays at it (90 % for S, 70 % for M, 50 % for L); the remaining bytes go where a cross-model sensitivity prior, measured by KL divergence against the unquantized model, says they buy the most quality. The embedding and output tensors are sized by their share of the file: a small table is kept at Q8_0, a large one follows the file's bitrate. A K-quant and the IQ quant with the same base bitrate (Q3_K_S and IQ3_XS, Q3_K_M and IQ3_S, Q3_K_L and IQ3_M) come out at about the same size; the IQ file is the GPU-oriented twin.

</details>

## imatrix

All quants made using imatrix option, with a calibration corpus rendered through this model's own chat template. The corpus pairs plain prose with tool-calling and reasoning conversations ([corpus source data](https://gist.github.com/bartowski1182/e26453c0404e24eb317543ec5360f87a)), encoded exactly as this model sees them at inference and processed with `--parse-special`, so chat-format special tokens contribute to the importance matrix. The corpus rendered for this model is included in this repo: [Hy4-flash-calibration-v6.txt](https://huggingface.co/bartowski/Hy4-flash-GGUF/blob/main/Hy4-flash-calibration-v6.txt). The imatrix is available here: [Hy4-flash-imatrix.gguf](https://huggingface.co/bartowski/Hy4-flash-GGUF/blob/main/Hy4-flash-imatrix.gguf).

<details>
<summary>Calibration render details</summary>

```json
{
  "recipe": "calibration-v6",
  "encoder": "chat_template",
  "library_versions": {
    "transformers": "5.20.2",
    "tokenizers": "0.23.3",
    "tiktoken": "0.14.0",
    "blobfile": "3.3.0",
    "huggingface_hub": "1.31.0"
  },
  "chunk_size": 512,
  "prose_chunks": 214,
  "tool_chunks": 318,
  "total_chunks": 532,
  "n_conversations": 137,
  "conversation_token_lengths": [
    472, 1467, 1076, 1299, 961, 1226, 2969, 630, 1082, 1206, 922, 1957, 782, 1099, 2606, 1080, 1012,
    893, 651, 587, 1256, 888, 1166, 1091, 1726, 1372, 1514, 768, 1301, 1423, 1345, 999, 1116, 925,
    1048, 1491, 1455, 1060, 389, 1776, 1204, 957, 1238, 1858, 1889, 1155, 1461, 735, 2741, 969,
    2749, 640, 855, 842, 864, 601, 2264, 750, 1004, 952, 1075, 1061, 806, 1063, 937, 1326, 817,
    1332, 1977, 754, 328, 978, 3144, 2593, 621, 776, 890, 938, 1128, 996, 982, 697, 1031, 907, 1153,
    1325, 1187, 1905, 745, 551, 2567, 647, 1187, 1467, 1798, 1114, 506, 1205, 1063, 1495, 1707,
    1511, 717, 896, 906, 2652, 642, 581, 644, 1219, 969, 1359, 668, 358, 321, 2438, 890, 944, 1550,
    1868, 2504, 2496, 663, 848, 742, 820, 1068, 885, 753, 1170, 726, 616, 1570, 844, 818, 1152, 1266
  ]
}
```

</details>

## ARM/AVX information

llama.cpp automatically "repacks" weights into an interleaved layout at load time for faster inference on ARM and AVX machines - details in [this PR](https://github.com/ggml-org/llama.cpp/pull/9921). This once required downloading special Q4_0_4_4/4_8/8_8 files; those are long gone. Online repacking now covers Q4_0, IQ4_NL, and most K-quants, so no special quant choice is needed for CPU inference.

## Which file should I choose?

<details>
  <summary>Click here for details</summary>

An older (early 2024) but still useful write-up with charts comparing quant performances is provided by Artefact2 [here](https://gist.github.com/Artefact2/b5f810600771265fc1e39442288e8ec9)

The first thing to figure out is how big a model you can run. To do this, you'll need to figure out how much RAM and/or VRAM you have.

If you want your model running as FAST as possible, you'll want to fit the whole thing on your GPU's VRAM. Aim for a quant with a file size 1-2GB smaller than your GPU's total VRAM.

If you want the absolute maximum quality, add both your system RAM and your GPU's VRAM together, then similarly grab a quant with a file size 1-2GB Smaller than that total.

Hugging Face can also do this math for you: add your hardware in your [Local Apps settings](https://huggingface.co/settings/local-apps) and the model page will show which files fit.

Next, you'll need to decide if you want to use an 'I-quant' or a 'K-quant'.

If you don't want to think too much, grab one of the K-quants. These are in format 'QX_K_X', like Q5_K_M.

If you want to get more into the weeds, you can check out this extremely useful feature chart:

[llama.cpp feature matrix](https://github.com/ggml-org/llama.cpp/wiki/Feature-matrix)

But basically, if you're aiming for below Q4, and you're running cuBLAS (Nvidia) or rocBLAS (AMD), you should look towards the I-quants. These are in format IQX_X, like IQ3_M. These are newer and offer better performance for their size.

These I-quants can also be used on CPU, but will be slower than their K-quant equivalent, so speed vs performance is a tradeoff you'll have to decide.

</details>

## Credits

Thank you kalomaze and Dampf for assistance in creating the imatrix calibration dataset.

Want to support my work? Visit my ko-fi page here: https://ko-fi.com/bartowski
