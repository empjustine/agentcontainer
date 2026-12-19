"""Roofline estimator: what tlalocayotl can expect from each served GGUF.

The unit of an answer is a scenario, not a model: context length x placement x
MoE expert cache x speculation, priced as decode and prefill and combined into
the turn an agentic loop runs. The model is the memory roofline, not a kernel
simulator.
"""

import math
from typing import Any

MIB = 1024 ** 2
CONTEXTS = [65_536, 128_000]
KV_BYTES: dict[str, float] = {
    "f16": 2,
    "bf16": 2,
    "q8_0": 34 / 32,
    "q5_1": 24 / 32,
    "q4_0": 18 / 32,
}
FLOPS_PER_PARAM = 2
ACTIVATION_BYTES = 2
HOPS_PER_SPLIT_LAYER = 2
N_UBATCH = 512
KV_CELL_PAD = 256
MOE_DISPATCH_SEC_PER_EXPERT = 5e-9
VERIFY_TOKEN_COST = 0.05
PREFILL_MFU = 0.15
DEFAULT_GROWTH_TOKENS = 1024
DEFAULT_GEN_TOKENS = 512

HOST: dict[str, Any] = {
    "name": "tlalocayotl",
    "gpu": {
        "name": "Radeon RX 6900 XT",
        "vramMiB": 16_384,
        "reserveMiB": 512,
        "bandwidthGBs": 512,
        "flopsTFp16": 23.04,
        "bwUtilization": 0.85,
        "computeUtilization": 0.5,
    },
    "cpu": {
        "name": "Ryzen 7 5800X3D",
        "bandwidthGBs": 38.4,
        "flopsTFp16": 1.6,
        "bwUtilization": 0.85,
        "computeUtilization": 0.5,
        "cores": 8,
    },
    "link": {"name": "PCIe 3.0 x8", "bandwidthGBs": 3.9},
    "ramMiB": 80 * 1024,
}

NO_TIME: dict[str, float] = {
    "vram": 0,
    "dram": 0,
    "pcie": 0,
    "gpuCompute": 0,
    "cpuCompute": 0,
    "dispatch": 0,
}


def _js_round(value):
    """JavaScript Math.round for the non-negative values priced here."""
    return math.floor(value + 0.5)


def _rates(host: dict[str, Any]) -> dict[str, float]:
    return {
        "gpuBw": host["gpu"]["bandwidthGBs"] * 1e9 * host["gpu"]["bwUtilization"],
        "gpuFlops": host["gpu"]["flopsTFp16"] * 1e12 * host["gpu"]["computeUtilization"],
        "cpuBw": host["cpu"]["bandwidthGBs"] * 1e9 * host["cpu"]["bwUtilization"],
        "cpuFlops": host["cpu"]["flopsTFp16"] * 1e12 * host["cpu"]["computeUtilization"],
        "linkBw": host["link"]["bandwidthGBs"] * 1e9,
    }


def _flash_boost(ctx):
    return min(2.45, 1.08 + math.log2(max(2, ctx)) / 14)


def _kv_cells(ctx, window):
    if not window:
        return ctx
    return min(ctx, math.ceil((window + N_UBATCH) / KV_CELL_PAD) * KV_CELL_PAD)


def _sum(values):
    return sum(values)


def _at(values, index):
    return values[index] if 0 <= index < len(values) else 0


def _passes_of(model: dict[str, Any]) -> list[dict[str, Any]]:
    if model.get("passes"):
        return model["passes"]
    decoder = model["layers"] - model["nextnPredictLayers"]
    return [{"layer": i} for i in range(decoder)]


def _kv_by_pass(model: dict[str, Any], passes: list[dict[str, Any]], ctx: int, bpe_k: float, bpe_v: float) -> list[float]:
    out = []
    for pass_ in passes:
        layer = pass_["layer"]
        window = pass_.get("ctxWindow")
        if window is None:
            window = _at(model["layerCtxCap"], layer)
        cells = _kv_cells(ctx, window)
        k_elems = pass_.get("kvK")
        if k_elems is None:
            k_elems = _at(model["layerKvElemsK"], layer)
        v_elems = pass_.get("kvV")
        if v_elems is None:
            v_elems = _at(model["layerKvElemsV"], layer)
        out.append(cells * (k_elems * bpe_k + v_elems * bpe_v))
    return out


def _step_time(byte_count, elems, bw, flops):
    memory_sec = byte_count / bw
    compute_sec = (FLOPS_PER_PARAM * elems) / flops
    return {
        "sec": max(memory_sec, compute_sec),
        "memoryBound": memory_sec >= compute_sec,
    }


def _prefill_time(byte_count, elems, attn_elems, tokens, window, bw, flops):
    attended = min(tokens, window) if window > 0 else tokens
    flops_total = (
        FLOPS_PER_PARAM * elems * tokens
        + FLOPS_PER_PARAM * attn_elems * tokens * attended
    )
    memory_sec = byte_count / bw
    compute_sec = flops_total / flops
    return {
        "sec": max(memory_sec, compute_sec),
        "memoryBound": memory_sec >= compute_sec,
    }


def _auto_split(model: dict[str, Any], decoder: int, usable: float, reserved: float, kv: list[float]) -> dict[str, Any]:
    modes = ["cpu"] * model["layers"]
    remaining = usable - reserved
    for index in range(decoder - 1, -1, -1):
        experts = _at(model["layerExpertBytes"], index)
        byte_count = _at(model["layerBytes"], index)
        cost = (byte_count - experts if experts > 0 else byte_count) + _at(kv, index)
        if remaining < cost:
            break
        modes[index] = "hybrid" if experts > 0 else "gpu"
        remaining -= cost
    for index in range(decoder):
        if modes[index] != "hybrid":
            continue
        experts = _at(model["layerExpertBytes"], index)
        if remaining < experts:
            break
        remaining -= experts
        modes[index] = "gpu"
    return {"modes": modes, "spareBytes": remaining}


def _layer_totals(model: dict[str, Any], decoder: int) -> dict[str, float]:
    dense_bytes = 0
    expert_bytes = 0
    for index in range(decoder):
        experts = _at(model["layerExpertBytes"], index)
        expert_bytes += experts
        dense_bytes += _at(model["layerBytes"], index) - experts
    return {"denseBytes": dense_bytes, "expertBytes": expert_bytes}


def _expert_split(model: dict[str, Any], decoder: int, usable: float, reserved: float, kv_total: float) -> dict[str, Any]:
    totals = _layer_totals(model, decoder)
    spare = usable - reserved - totals["denseBytes"] - kv_total
    if spare < 0:
        return {"feasible": False, "nCpuMoe": None, "spareBytes": spare}
    accumulated = 0
    n_cpu_moe = 0
    while n_cpu_moe < decoder and totals["expertBytes"] - accumulated > spare:
        accumulated += _at(model["layerExpertBytes"], n_cpu_moe)
        n_cpu_moe += 1
    return {
        "feasible": True,
        "nCpuMoe": n_cpu_moe,
        "spareBytes": spare - (totals["expertBytes"] - accumulated),
    }


def _time_placement(model: dict[str, Any], passes: list[dict[str, Any]], modes: list[str], kv: list[float], rates: dict[str, float], embd: int, prefills: list[dict[str, Any]]) -> dict[str, Any]:
    expert_share = (
        model["expertsUsed"] / model["experts"] if model["experts"] > 0 else 0
    )
    decode = dict(NO_TIME)
    prefill = [dict(NO_TIME) for _ in prefills]

    def credit(into, timed, on_gpu):
        if timed["memoryBound"]:
            into["vram" if on_gpu else "dram"] += timed["sec"]
        else:
            into["gpuCompute" if on_gpu else "cpuCompute"] += timed["sec"]

    def add_prefill(part):
        for k, cfg in enumerate(prefills):
            timed = _prefill_time(
                part["bytes"],
                part["elems"],
                part["attnElems"],
                cfg["tokens"],
                part["window"],
                rates["gpuBw"] if part["onGpu"] else rates["cpuBw"],
                cfg["gpuFlops"] if part["onGpu"] else cfg["cpuFlops"],
            )
            credit(prefill[k], timed, part["onGpu"])

    cpu_expert_decode_sec = 0
    hops = 0
    vram_bytes = model["outputBytes"]
    ram_bytes = model["inputEmbeddingBytes"]
    gpu_layers = 0
    hybrid_layers = 0
    cpu_layers = 0
    any_gpu = False

    for i, pass_ in enumerate(passes):
        layer = pass_["layer"]
        mode = modes[layer] if 0 <= layer < len(modes) else "cpu"
        byte_count = _at(model["layerBytes"], layer)
        elems = _at(model["layerElems"], layer)
        experts = _at(model["layerExpertBytes"], layer)
        expert_elems = _at(model["layerExpertElems"], layer)
        active_expert_bytes = experts * expert_share
        active_expert_elems = expert_elems * expert_share
        attn_elems = _at(model["layerKvElemsK"], layer)
        window = pass_.get("ctxWindow")
        if window is None:
            window = _at(model["layerCtxCap"], layer)
        kv_bytes = _at(kv, i)
        dense_bytes = byte_count - experts + kv_bytes
        dense_elems = elems - expert_elems

        if mode == "gpu":
            read_bytes = dense_bytes + active_expert_bytes
            read_elems = dense_elems + active_expert_elems
            credit(decode, _step_time(read_bytes, read_elems, rates["gpuBw"], rates["gpuFlops"]), True)
            add_prefill(
                {
                    "bytes": read_bytes,
                    "elems": read_elems,
                    "attnElems": attn_elems,
                    "window": window,
                    "onGpu": True,
                }
            )
            vram_bytes += byte_count + kv_bytes
            any_gpu = True
        elif mode == "cpu":
            credit(
                decode,
                _step_time(byte_count + kv_bytes, elems, rates["cpuBw"], rates["cpuFlops"]),
                False,
            )
            add_prefill(
                {
                    "bytes": byte_count + kv_bytes,
                    "elems": elems,
                    "attnElems": attn_elems,
                    "window": window,
                    "onGpu": False,
                }
            )
            ram_bytes += byte_count + kv_bytes
        else:
            expert_time = _step_time(
                active_expert_bytes,
                active_expert_elems,
                rates["cpuBw"],
                rates["cpuFlops"],
            )
            credit(
                decode,
                _step_time(dense_bytes, dense_elems, rates["gpuBw"], rates["gpuFlops"]),
                True,
            )
            credit(decode, expert_time, False)
            cpu_expert_decode_sec += expert_time["sec"]
            add_prefill(
                {
                    "bytes": dense_bytes,
                    "elems": dense_elems,
                    "attnElems": attn_elems,
                    "window": window,
                    "onGpu": True,
                }
            )
            add_prefill(
                {
                    "bytes": active_expert_bytes,
                    "elems": active_expert_elems,
                    "attnElems": 0,
                    "window": 0,
                    "onGpu": False,
                }
            )
            vram_bytes += dense_bytes
            ram_bytes += experts
            hops += HOPS_PER_SPLIT_LAYER
            any_gpu = True

    for mode in modes:
        if mode == "gpu":
            gpu_layers += 1
        elif mode == "hybrid":
            hybrid_layers += 1
        else:
            cpu_layers += 1

    credit(
        decode,
        _step_time(
            model["outputBytes"],
            model.get("outputElems") or 0,
            rates["gpuBw"] if any_gpu else rates["cpuBw"],
            rates["gpuFlops"] if any_gpu else rates["cpuFlops"],
        ),
        any_gpu,
    )
    add_prefill(
        {
            "bytes": model["outputBytes"],
            "elems": model.get("outputElems") or 0,
            "attnElems": 0,
            "window": 0,
            "onGpu": any_gpu,
        }
    )

    stack_hops = 1 if any_gpu and ram_bytes > model["inputEmbeddingBytes"] and hops == 0 else 0
    total_hops = hops + stack_hops
    boundary_bw = min(rates["linkBw"], rates["cpuBw"])
    decode["pcie"] += (total_hops * embd * ACTIVATION_BYTES) / boundary_bw
    for k, cfg in enumerate(prefills):
        prefill[k]["pcie"] += (
            total_hops * embd * ACTIVATION_BYTES * cfg["tokens"]
        ) / boundary_bw
    decode["dispatch"] += model["experts"] * MOE_DISPATCH_SEC_PER_EXPERT

    decode_sec = _split_sec(decode)
    return {
        "decodeSec": decode_sec,
        "decodeTps": 1 / decode_sec if decode_sec > 0 else 0,
        "decodeMs": decode_sec * 1000,
        "decode": decode,
        "prefill": prefill,
        "prefillSec": [_split_sec(split) for split in prefill],
        "prefillTps": [
            (cfg["tokens"] / _split_sec(prefill[k]) if _split_sec(prefill[k]) > 0 else 0)
            for k, cfg in enumerate(prefills)
        ],
        "cpuExpertDecodeSec": cpu_expert_decode_sec,
        "hops": total_hops,
        "vramBytes": vram_bytes,
        "ramBytes": ram_bytes,
        "gpuLayers": gpu_layers,
        "hybridLayers": hybrid_layers,
        "cpuLayers": cpu_layers,
        "modes": modes,
    }


def moe_cache_effect(args: dict[str, Any]) -> dict[str, Any]:
    cpu_expert_bytes = args["cpuExpertBytes"]
    pool_bytes = args["poolBytes"]
    static_expert_sec = args["staticExpertSec"]
    rates = args["r"]
    cache_mib = args["cacheMiB"]
    cpu_share = args.get("cpuShare", 0)
    locality = args.get("locality", 2)
    miss_unit_cost = cpu_share / rates["cpuBw"] + (1 - cpu_share) * (
        1 / rates["linkBw"] + 1 / rates["gpuBw"]
    )
    static_unit_cost = 1 / rates["cpuBw"]
    break_even_hit = (static_unit_cost - miss_unit_cost) / (
        1 / rates["gpuBw"] - miss_unit_cost
    )
    resident_fraction = (
        min(1, (cache_mib * MIB) / pool_bytes) if pool_bytes > 0 else 0
    )
    hit_rate = (
        min(1, resident_fraction ** (1 / locality)) if resident_fraction > 0 else 0
    )
    cached_unit_cost = hit_rate / rates["gpuBw"] + (1 - hit_rate) * miss_unit_cost
    cached_expert_sec = cpu_expert_bytes * cached_unit_cost
    factor = (
        cached_expert_sec / static_expert_sec if static_expert_sec > 0 else 1
    )
    miss_bytes = cpu_expert_bytes * (1 - hit_rate)
    split = {
        "vram": (cpu_expert_bytes * hit_rate + miss_bytes * (1 - cpu_share)) / rates["gpuBw"],
        "dram": (miss_bytes * cpu_share) / rates["cpuBw"],
        "pcie": (miss_bytes * (1 - cpu_share)) / rates["linkBw"],
        "gpuCompute": 0,
        "cpuCompute": 0,
        "dispatch": 0,
    }
    return {
        "split": split,
        "cacheMiB": cache_mib,
        "cpuShare": cpu_share,
        "locality": locality,
        "poolMiB": pool_bytes / MIB,
        "cpuExpertMiB": cpu_expert_bytes / MIB,
        "hitRate": hit_rate,
        "breakEvenHit": break_even_hit,
        "factor": factor,
        "hotSetMiB": (cpu_expert_bytes / MIB) * 2,
    }


def _mtp_effect(model: dict[str, Any], base_split: dict[str, float], spare_bytes: float, ctx: int, rates: dict[str, float], bpe_k: float, bpe_v: float, acceptance: float = 0.8, depth: int = 3) -> dict[str, Any] | None:
    draft = model.get("draft")
    if not draft or not draft.get("bytes"):
        return None
    draft_kv = 0
    kv_k = draft.get("kvK") or []
    kv_v = draft.get("kvV") or []
    ctx_windows = draft.get("ctxWindows") or []
    for index, k in enumerate(kv_k):
        draft_kv += _kv_cells(ctx, ctx_windows[index] if index < len(ctx_windows) else 0) * (
            k * bpe_k + (kv_v[index] if index < len(kv_v) else 0) * bpe_v
        )
    need_bytes = draft["bytes"] + draft_kv
    resident_bytes = min(need_bytes, max(0, spare_bytes))
    spilled_bytes = need_bytes - resident_bytes
    resident = spilled_bytes <= 0
    tokens = 1 + _sum([acceptance ** (index + 1) for index in range(depth)])
    verify = _scale_split(base_split, 1 + VERIFY_TOKEN_COST * (tokens - 1))
    draft_split = {
        "vram": (resident_bytes / rates["gpuBw"]) * depth,
        "dram": (spilled_bytes / rates["cpuBw"]) * depth,
        "pcie": 0,
        "gpuCompute": 0,
        "cpuCompute": 0,
        "dispatch": 0,
    }
    split = _add_split(verify, draft_split)
    round_sec = _split_sec(split)
    tps = tokens / round_sec
    return {
        "acceptance": acceptance,
        "depth": depth,
        "draftMiB": draft["bytes"] / MIB,
        "draftKvMiB": draft_kv / MIB,
        "draftResident": resident,
        "tokensPerRound": tokens,
        "split": split,
        "tps": tps,
        "speedup": tps * _split_sec(base_split),
    }


def _add_split(a: dict[str, float], b: dict[str, float]) -> dict[str, float]:
    return {
        "vram": a["vram"] + b["vram"],
        "dram": a["dram"] + b["dram"],
        "pcie": a["pcie"] + b["pcie"],
        "gpuCompute": a["gpuCompute"] + b["gpuCompute"],
        "cpuCompute": a["cpuCompute"] + b["cpuCompute"],
        "dispatch": a["dispatch"] + b["dispatch"],
    }


def _scale_split(split: dict[str, float], factor: float) -> dict[str, float]:
    return {
        "vram": split["vram"] * factor,
        "dram": split["dram"] * factor,
        "pcie": split["pcie"] * factor,
        "gpuCompute": split["gpuCompute"] * factor,
        "cpuCompute": split["cpuCompute"] * factor,
        "dispatch": split["dispatch"] * factor,
    }


def _split_sec(split: dict[str, float]) -> float:
    return (
        split["vram"]
        + split["dram"]
        + split["pcie"]
        + split["gpuCompute"]
        + split["cpuCompute"]
        + split["dispatch"]
    )


def dominant(split: dict[str, float]) -> str:
    entries = [
        ("vram", split["vram"]),
        ("dram", split["dram"]),
        ("pcie", split["pcie"]),
        ("gpu-compute", split["gpuCompute"]),
        ("cpu-compute", split["cpuCompute"]),
        ("dispatch", split["dispatch"]),
    ]
    name = "none"
    sec = 0
    for resource, value in entries:
        if value > sec:
            name = resource
            sec = value
    return name


def share(split: dict[str, float], resource: str) -> float:
    total = _split_sec(split)
    return split[resource] / total if total > 0 else 0


def human_bytes(byte_count: float) -> str:
    gib = byte_count / 1024 ** 3
    return f"{gib:.1f}G" if gib >= 1 else f"{byte_count / MIB:.0f}M"


def _expert_totals(model: dict[str, Any], passes: list[dict[str, Any]], modes: list[str]) -> dict[str, float]:
    expert_share = (
        model["expertsUsed"] / model["experts"] if model["experts"] > 0 else 0
    )
    cpu_expert_bytes = 0
    pool_bytes = 0
    for pass_ in passes:
        layer = pass_["layer"]
        if 0 <= layer < len(modes) and modes[layer] == "hybrid":
            byte_count = _at(model["layerExpertBytes"], layer)
            cpu_expert_bytes += byte_count * expert_share
            pool_bytes += byte_count
    return {"cpuExpertBytes": cpu_expert_bytes, "poolBytes": pool_bytes}


def _round(value: float, digits: int = 3) -> float:
    scale = 10 ** digits
    return _js_round(value * scale) / scale


def _context_arms(model: dict[str, Any], options: dict[str, Any]) -> list[int]:
    levels = options.get("contexts", CONTEXTS)
    return [ctx for ctx in levels if ctx <= model["servedContext"]]


def _geometry_at(model: dict[str, Any], ctx: int, options: dict[str, Any]) -> dict[str, Any]:
    host = options.get("host", HOST)
    rates = _rates(host)
    bpe_k = KV_BYTES.get(
        options.get("cacheTypeK", model.get("cacheTypeK", "f16")), 2
    )
    bpe_v = KV_BYTES.get(options.get("cacheTypeV", model.get("cacheTypeV")), 2)
    decoder = model["layers"] - model["nextnPredictLayers"]
    passes = _passes_of(model)
    kv = _kv_by_pass(model, passes, ctx, bpe_k, bpe_v)
    kv_total = _sum(kv)
    usable = (
        host["gpu"]["vramMiB"]
        - host["gpu"]["reserveMiB"]
        - options.get("fitTargetMiB", 1024)
    ) * MIB
    mtp_tail_bytes = _sum(model["layerBytes"][decoder:])
    reserved = model["outputBytes"] + mtp_tail_bytes
    growth = min(options.get("growthTokens", DEFAULT_GROWTH_TOKENS), ctx)
    prefills = [
        {
            "tokens": tokens,
            "gpuFlops": host["gpu"]["flopsTFp16"] * 1e12 * PREFILL_MFU * _flash_boost(tokens),
            "cpuFlops": host["cpu"]["flopsTFp16"] * 1e12 * PREFILL_MFU,
        }
        for tokens in (ctx, growth)
    ]

    auto = _auto_split(model, decoder, usable, reserved, kv)
    pipelined = _time_placement(model, passes, auto["modes"], kv, rates, model["embd"], prefills)

    expert = None
    plan_spare_bytes = 0
    if model["experts"] > 0:
        split = _expert_split(model, decoder, usable, reserved, kv_total)
        if split["feasible"] and split["nCpuMoe"] is not None:
            modes = ["gpu"] * model["layers"]
            for index in range(split["nCpuMoe"]):
                modes[index] = "hybrid"
            placement = _time_placement(
                model, passes, modes, kv, rates, model["embd"], prefills
            )
            totals = _expert_totals(model, passes, modes)
            expert = {**placement, "nCpuMoe": split["nCpuMoe"], **totals}
            plan_spare_bytes = split["spareBytes"]

    totals = _layer_totals(model, decoder)
    budget = {
        "attentionBytes": reserved + totals["denseBytes"],
        "residentBytes": totals["expertBytes"] - (expert["poolBytes"] if expert else 0),
        "poolBytes": expert["poolBytes"] if expert else 0,
        "optimalBytes": max(0, min(plan_spare_bytes, expert["poolBytes"])) if expert else 0,
    }
    return {
        "ctx": ctx,
        "growthTokens": growth,
        "genTokens": options.get("genTokens", DEFAULT_GEN_TOKENS),
        "passes": passes,
        "kv": kv,
        "kvTotal": kv_total,
        "usable": usable,
        "mtpTailBytes": mtp_tail_bytes,
        "bpeK": bpe_k,
        "bpeV": bpe_v,
        "r": rates,
        "pipelined": pipelined,
        "expert": expert,
        "budget": budget,
    }


def scenarios(model: dict[str, Any], options: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    options = options or {}
    rows: list[dict[str, Any]] = []
    for ctx in _context_arms(model, options):
        g: dict[str, Any] = _geometry_at(model, ctx, options)
        cache_mib = options.get("cacheMiB")
        if cache_mib is None:
            cache_mib = _js_round(g["budget"]["optimalBytes"] / MIB)
        arms: list[dict[str, Any]] = [{"placement": "layer-pipelining", "p": g["pipelined"]}]
        if g["expert"]:
            arms.append({"placement": "expert-offload", "p": g["expert"]})
        for arm in arms:
            totals = _expert_totals(model, g["passes"], arm["p"]["modes"])
            cache_arms = (
                [0, cache_mib]
                if totals["cpuExpertBytes"] > 0 and cache_mib > 0
                else [0]
            )
            for arm_cache in cache_arms:
                cache = (
                    moe_cache_effect(
                        {
                            "cpuExpertBytes": totals["cpuExpertBytes"],
                            "poolBytes": totals["poolBytes"],
                            "staticExpertSec": arm["p"]["cpuExpertDecodeSec"],
                            "r": g["r"],
                            "cacheMiB": arm_cache,
                            "cpuShare": options.get("cpuShare", 0),
                            "locality": options.get("locality", 2),
                        }
                    )
                    if arm_cache > 0
                    else None
                )
                static_expert_sec = arm["p"]["cpuExpertDecodeSec"] if cache else 0
                from_dram = min(arm["p"]["decode"]["dram"], static_expert_sec)
                from_compute = static_expert_sec - from_dram
                arm_split = (
                    _add_split(
                        {
                            "vram": arm["p"]["decode"]["vram"],
                            "dram": arm["p"]["decode"]["dram"] - from_dram,
                            "pcie": arm["p"]["decode"]["pcie"],
                            "gpuCompute": arm["p"]["decode"]["gpuCompute"],
                            "cpuCompute": arm["p"]["decode"]["cpuCompute"] - from_compute,
                            "dispatch": arm["p"]["decode"]["dispatch"],
                        },
                        cache["split"],
                    )
                    if cache
                    else arm["p"]["decode"]
                )
                mtp_arms = [False, True] if model.get("speculative") and model.get("draft") else [False]
                for arm_mtp in mtp_arms:
                    mtp = (
                        _mtp_effect(
                            model,
                            arm_split,
                            g["usable"] - arm["p"]["vramBytes"] - g["mtpTailBytes"],
                            ctx,
                            g["r"],
                            g["bpeK"],
                            g["bpeV"],
                            options.get("mtpAcceptance", 0.8),
                            options.get("mtpDepth", 3),
                        )
                        if arm_mtp
                        else None
                    )
                    split = mtp["split"] if mtp else arm_split
                    token_sec = (
                        _split_sec(split) / mtp["tokensPerRound"]
                        if mtp
                        else _split_sec(split)
                    )
                    decode_tps = 1 / token_sec
                    cold_prefill = arm["p"]["prefill"][0] if arm["p"]["prefill"] else NO_TIME
                    prefill_compute = share(cold_prefill, "gpuCompute") + share(
                        cold_prefill, "cpuCompute"
                    )
                    turn_sec = (
                        arm["p"]["prefillSec"][1] if len(arm["p"]["prefillSec"]) > 1 else 0
                    ) + token_sec * g["genTokens"]
                    turn_tps = (
                        (g["growthTokens"] + g["genTokens"]) / turn_sec
                        if turn_sec > 0
                        else 0
                    )
                    rows.append(
                        {
                            "model": model["id"],
                            "repo": model["repo"],
                            "quant": model.get("quant"),
                            "arch": model["arch"],
                            "layers": model["layers"],
                            "experts": model["experts"],
                            "experts_used": model["expertsUsed"],
                            "ctx": ctx,
                            "ctx_served": model["servedContext"],
                            "growth_tokens": g["growthTokens"],
                            "gen_tokens": g["genTokens"],
                            "weights_mib": _round(
                                (_sum(model["layerBytes"]) + model["trunkBytes"]) / MIB,
                                1,
                            ),
                            "kv_mib": _round(g["kvTotal"] / MIB, 1),
                            "attention_mib": _round(g["budget"]["attentionBytes"] / MIB, 1),
                            "resident_expert_mib": _round(g["budget"]["residentBytes"] / MIB, 1),
                            "expert_pool_mib": _round(g["budget"]["poolBytes"] / MIB, 1),
                            "moe_cache_mib": _round(g["budget"]["optimalBytes"] / MIB, 0),
                            "usable_mib": _round(g["usable"] / MIB, 1),
                            "placement": arm["placement"],
                            "gpu_layers": arm["p"]["gpuLayers"],
                            "hybrid_layers": arm["p"]["hybridLayers"],
                            "cpu_layers": arm["p"]["cpuLayers"],
                            "vram_mib": _round(arm["p"]["vramBytes"] / MIB, 1),
                            "ram_mib": _round(arm["p"]["ramBytes"] / MIB, 1),
                            "cache_mib": cache["cacheMiB"] if cache else 0,
                            "cache_hit_rate": _round(cache["hitRate"], 4) if cache else 0,
                            "cache_break_even": _round(cache["breakEvenHit"], 4) if cache else 0,
                            "cpu_expert_mib": _round(totals["cpuExpertBytes"] / MIB, 1),
                            "cache_gain": 1,
                            "mtp": bool(mtp),
                            "mtp_depth": mtp["depth"] if mtp else 0,
                            "mtp_alpha": mtp["acceptance"] if mtp else 0,
                            "drafter_mib": _round(mtp["draftMiB"], 1) if mtp else 0,
                            "drafter_kv_mib": _round(mtp["draftKvMiB"], 1) if mtp else 0,
                            "drafter_resident": mtp["draftResident"] if mtp else False,
                            "mtp_gain": _round(mtp["speedup"], 4) if mtp else 1,
                            "decode_tps": _round(decode_tps, 3),
                            "decode_ms": _round(token_sec * 1000, 3),
                            "turn_s": _round(turn_sec, 3),
                            "turn_tps": _round(turn_tps, 3),
                            "cold_prefill_tps": _round(
                                arm["p"]["prefillTps"][0]
                                if arm["p"]["prefillTps"]
                                else 0,
                                3,
                            ),
                            "cold_ttft_s": _round(
                                arm["p"]["prefillSec"][0]
                                if arm["p"]["prefillSec"]
                                else 0,
                                3,
                            ),
                            "decode_bottleneck": dominant(split),
                            "decode_vram_share": _round(share(split, "vram"), 3),
                            "decode_dram_share": _round(share(split, "dram"), 3),
                            "decode_pcie_share": _round(share(split, "pcie"), 3),
                            "decode_compute_share": _round(
                                share(split, "gpuCompute") + share(split, "cpuCompute"),
                                3,
                            ),
                            "prefill_bottleneck": dominant(cold_prefill),
                            "prefill_compute_share": _round(prefill_compute, 3),
                        }
                    )

    def key(row):
        return f"{row['model']}|{row['ctx']}|{row['placement']}"

    cache_base: dict[str, float] = {}
    mtp_base: dict[str, float] = {}
    for row in rows:
        if row["cache_mib"] == 0:
            cache_base[f"{key(row)}|{row['mtp']}"] = row["decode_tps"]
        if not row["mtp"]:
            mtp_base[f"{key(row)}|{row['cache_mib']}"] = row["decode_tps"]
    for row in rows:
        if row["cache_mib"] > 0:
            base = cache_base.get(f"{key(row)}|{row['mtp']}", 0)
            row["cache_gain"] = (
                _round(row["decode_tps"] / base, 4) if base > 0 else 1
            )
        if row["mtp"]:
            base = mtp_base.get(f"{key(row)}|{row['cache_mib']}", 0)
            row["mtp_gain"] = (
                _round(row["decode_tps"] / base, 4) if base > 0 else 1
            )
    # JS numbers do not distinguish int from float; JSON.stringify prints an
    # integral value without a decimal point, and CSV String() does the same.
    for row in rows:
        for field, value in row.items():
            if isinstance(value, float) and value.is_integer():
                row[field] = int(value)
    return rows
