#!/usr/bin/env python3
"""Roofline CLI: read committed model-facts.json and price every scenario.

The table view collapses to the best arm per (model, context); --format
ndjson/csv emits the whole flat grid for DuckDB.
"""

import json
import math
import sys
from pathlib import Path

from estimate import HOST, scenarios

HERE = Path(__file__).resolve().parent


def parse_args(argv):
    out = {}
    index = 0
    while index < len(argv):
        arg = argv[index] or ""
        if not arg.startswith("--"):
            index += 1
            continue
        key = arg[2:]
        next_value = argv[index + 1] if index + 1 < len(argv) else None
        if next_value is None or next_value.startswith("--"):
            out[key] = True
        else:
            out[key] = next_value
            index += 1
        index += 1
    return out


def _fixed(value, digits=1):
    return f"{value:.{digits}f}" if math.isfinite(value) else "-"


def _pad(text, width):
    return text[:width] if len(text) >= width else text + " " * (width - len(text))


def _pad_start(text, width):
    return text if len(text) >= width else " " * (width - len(text)) + text


def _mib_cell(value):
    return str(math.floor(value + 0.5))


def _cache_cell(row, gain):
    if row["moe_cache_mib"] <= 0:
        return "-"
    return (
        f"{_mib_cell(row['moe_cache_mib'])}x"
        if gain is not None and gain < 1
        else _mib_cell(row["moe_cache_mib"])
    )


def _bus_label(bottleneck):
    labels = {
        "vram": "vram",
        "dram": "dram",
        "pcie": "pcie",
        "gpu-compute": "gpu-c",
        "cpu-compute": "cpu-c",
        "dispatch": "disp",
    }
    return labels.get(bottleneck, bottleneck)


def _short_id(model_id):
    import re

    return re.sub(r"^(unsloth|byteshape)/", "", re.sub(r"-GGUF(:|$)", r"\1", model_id))


def _short_ctx(ctx):
    return f"{ctx // 1024}k" if ctx % 1024 == 0 else f"{math.floor(ctx / 1024 + 0.5)}k"


def _csv_cell(value):
    return '"' + str(value).replace('"', '""') + '"'


def _js_string(value):
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _best_per_context(rows):
    best = {}
    for row in rows:
        key = f"{row['model']}|{row['ctx']}"
        current = best.get(key)
        if current is None or row["decode_tps"] > current["decode_tps"]:
            best[key] = row
    return list(best.values())


def _cache_gain_of_optimal(rows):
    gains = {}
    for row in rows:
        if row["cache_mib"] > 0:
            gains[f"{row['model']}|{row['ctx']}|{row['placement']}|{row['mtp']}"] = row[
                "cache_gain"
            ]
    return gains


def render_table(rows: list[dict[str, object]]) -> str:
    head = " ".join(
        [
            _pad("model", 30),
            _pad_start("ctx", 6),
            _pad_start("place", 5),
            _pad_start("mtp", 4),
            _pad_start("bus", 6),
            _pad_start("turn s", 7),
            _pad_start("turn t/s", 9),
            _pad_start("dec t/s", 8),
            _pad_start("attn", 6),
            _pad_start("kv", 6),
            _pad_start("resid", 6),
            _pad_start("mcache", 7),
        ]
    )
    host_line = (
        f"{HOST['name']}: {HOST['gpu']['name']} 16G @ {HOST['gpu']['bandwidthGBs']} GB/s, "
        f"{HOST['cpu']['name']} @ {HOST['cpu']['bandwidthGBs']} GB/s RAM, "
        f"{HOST['link']['name']} @ {HOST['link']['bandwidthGBs']} GB/s"
    )
    lines = [
        host_line,
        "",
        head,
        "-" * len(head),
    ]
    gains = _cache_gain_of_optimal(rows)
    for row in _best_per_context(rows):
        gain = gains.get(
            f"{row['model']}|{row['ctx']}|{row['placement']}|{row['mtp']}"
        )
        lines.append(
            " ".join(
                [
                    _pad(_short_id(row["model"]), 30),
                    _pad_start(_short_ctx(row["ctx"]), 6),
                    _pad_start("moe" if row["placement"] == "expert-offload" else "fit", 5),
                    _pad_start(
                        ("on" if row["drafter_resident"] else "on*") if row["mtp"] else "-",
                        4,
                    ),
                    _pad_start(_bus_label(row["decode_bottleneck"]), 6),
                    _pad_start(_fixed(row["turn_s"], 1), 7),
                    _pad_start(_fixed(row["turn_tps"], 0), 9),
                    _pad_start(_fixed(row["decode_tps"]), 8),
                    _pad_start(_mib_cell(row["attention_mib"]), 6),
                    _pad_start(_mib_cell(row["kv_mib"]), 6),
                    _pad_start(_mib_cell(row["resident_expert_mib"]), 6),
                    _pad_start(_cache_cell(row, gain), 7),
                ]
            )
        )
    lines.extend(
        [
            "",
            "place    fit = llama.cpp --fit on; moe = --n-cpu-moe N with the attention resident",
            "mtp      on = the drafter fit; on* = it spilled to DDR4 and the gain includes that",
            "bus      what owns the decode second: the card (vram), host DRAM, the PCIe",
            "         link, or compute (gpu-c / cpu-c); the prompt side is in the grid",
            "turn     one agentic turn: the prompt grew by --growth tokens (the server reuses",
            "         the prefix), then --gen tokens came back; turn t/s is that turn rate",
            "dec t/s  a token at that context, worst case (the whole KV read per token)",
            "attn     MiB of VRAM the row's attention costs before one expert byte: every",
            "         layer's non-expert tensors, the output head and the MTP tail",
            "kv       MiB of full KV cache at that context: sliding-window layers capped at",
            "         their ring buffer, recurrent blocks contributing no per-token row",
            "resid    MiB of expert tensors the --n-cpu-moe plan keeps resident (whole",
            "         layers' blocks, so it is what fits, not what is left)",
            "mcache   the rest of the card after attn, kv and resid, capped by the pool a",
            "         cache would hold; the four add up to usable VRAM except what no whole",
            "         expert block can use. An x marks a size the cache arm loses money at",
            '         (cache_gain < 1), "-" a row with nothing to cache',
        ]
    )
    return "\n".join(lines)


def render_ndjson(rows):
    return "\n".join(
        json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows
    )


def render_csv(rows):
    columns = list(rows[0].keys()) if rows else []
    lines = [",".join(_csv_cell(column) for column in columns)]
    for row in rows:
        lines.append(
            ",".join(
                _csv_cell(_js_string(row.get(column))) for column in columns
            )
        )
    return "\n".join(lines)


def build_rows(facts, options=None):
    options = options or {}
    selected = facts.get("models", [])
    if options.get("model"):
        needle = str(options["model"]).lower()
        selected = [
            model for model in selected if needle in str(model.get("id", "")).lower()
        ]
    rows = []
    for model in selected:
        rows.extend(scenarios(model, options))
    return rows


def main(argv=None, facts=None, out_stream=None):
    argv = sys.argv[1:] if argv is None else argv
    out_stream = sys.stdout if out_stream is None else out_stream
    args = parse_args(argv)
    if args.get("help"):
        print(
            "usage: report.py [--model substr] [--format table|ndjson|csv] [--out path]",
            file=out_stream,
        )
        print(
            "                  [--cache MiB] [--cpu-share f] [--locality f]",
            file=out_stream,
        )
        print(
            "                  [--alpha f] [--depth n] [--growth n] [--gen n]",
            file=out_stream,
        )
        print("                  [--contexts 32768,65536,...]", file=out_stream)
        return 0
    if facts is None:
        facts = json.loads((HERE / "model-facts.json").read_text(encoding="utf-8"))
    options = {}
    for flag, key, cast in (
        ("cache", "cacheMiB", float),
        ("cpu-share", "cpuShare", float),
        ("locality", "locality", float),
        ("alpha", "mtpAcceptance", float),
        ("depth", "mtpDepth", int),
        ("growth", "growthTokens", int),
        ("gen", "genTokens", int),
    ):
        if args.get(flag):
            options[key] = cast(args[flag])
    if args.get("contexts"):
        options["contexts"] = [
            value
            for value in (
                float(part.strip()) if "." in str(part) else int(part.strip())
                for part in str(args["contexts"]).split(",")
                if str(part).strip()
            )
            if value > 0
        ]
    if args.get("model"):
        options["model"] = str(args["model"])
    rows = build_rows(facts, options)
    fmt = str(args.get("format", "table"))
    if fmt == "ndjson":
        output = render_ndjson(rows)
    elif fmt == "csv":
        output = render_csv(rows)
    else:
        output = render_table(rows)
    if args.get("out"):
        Path(str(args["out"])).write_text(output + "\n", encoding="utf-8")
        print(
            f"wrote {args['out']}: {len(rows)} scenarios",
            file=out_stream,
        )
    else:
        print(output, file=out_stream)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
