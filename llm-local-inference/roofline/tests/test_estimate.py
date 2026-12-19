"""Estimator physics tests: properties the roofline must keep."""

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOFLINE = HERE.parent
sys.path.insert(0, str(ROOFLINE))

from estimate import CONTEXTS, HOST, human_bytes, moe_cache_effect, scenarios

MIB = 1024 ** 2
GPU_BW = HOST["gpu"]["bandwidthGBs"] * 1e9 * HOST["gpu"]["bwUtilization"]
CPU_BW = HOST["cpu"]["bandwidthGBs"] * 1e9 * HOST["cpu"]["bwUtilization"]


def synthetic_model(overrides=None):
    overrides = overrides or {}
    layers = overrides.get("layers", 20)
    layer_mib = overrides.get("layerMiB", 200)
    expert_mib = overrides.get("expertMiB", 0)
    kv_elems = overrides.get("kvElems", 256)
    ctx = overrides.get("ctx", 262_144)
    model = {
        "id": "synthetic/row",
        "repo": "synthetic/row",
        "quant": None,
        "arch": "llama",
        "fileBytes": 0,
        "layers": layers,
        "embd": 4096,
        "experts": overrides.get("experts", 0),
        "expertsUsed": overrides.get("expertsUsed", 0),
        "nextnPredictLayers": 0,
        "ctxNative": ctx,
        "servedContext": ctx,
        "cacheTypeV": "f16",
        "slidingWindow": overrides.get("slidingWindow"),
        "trunkBytes": 0,
        "inputEmbeddingBytes": 0,
        "outputBytes": 0,
        "outputElems": 0,
        "layerBytes": [layer_mib * MIB + expert_mib * MIB for _ in range(layers)],
        "layerExpertBytes": [expert_mib * MIB for _ in range(layers)],
        "layerElems": [layer_mib * 5e5 for _ in range(layers)],
        "layerExpertElems": [expert_mib * 5e5 for _ in range(layers)],
        "layerKvElemsK": [kv_elems for _ in range(layers)],
        "layerKvElemsV": [kv_elems for _ in range(layers)],
        "layerCtxCap": [
            (overrides["ctxCapAt"](index) if overrides.get("ctxCapAt") else 0)
            for index in range(layers)
        ],
        "speculative": overrides.get("speculative", False),
        "draft": overrides.get("draft"),
    }
    if overrides.get("passes"):
        model["passes"] = overrides["passes"]
    return model


def first(rows):
    assert rows, "no scenario produced"
    return rows[0]


def one(rows, predicate):
    found = next((row for row in rows if predicate(row)), None)
    assert found is not None, "no row matched"
    return found


class EstimateTest(unittest.TestCase):
    def test_fully_resident_row_decodes_at_weights_plus_kv_rate(self):
        model = synthetic_model(
            {"layers": 4, "layerMiB": 100, "kvElems": 0, "ctx": 32_768}
        )
        row = first(scenarios(model, {"contexts": [32_768]}))
        self.assertEqual(row["gpu_layers"], 4)
        expected = GPU_BW / (4 * 100 * MIB)
        self.assertLess(abs(row["decode_tps"] - expected) / expected, 0.01)

    def test_decode_time_scales_with_bytes_read(self):
        small = first(
            scenarios(
                synthetic_model(
                    {"layers": 4, "layerMiB": 100, "kvElems": 0, "ctx": 32_768}
                ),
                {"contexts": [32_768]},
            )
        )
        double = first(
            scenarios(
                synthetic_model(
                    {"layers": 4, "layerMiB": 200, "kvElems": 0, "ctx": 32_768}
                ),
                {"contexts": [32_768]},
            )
        )
        self.assertLess(abs(small["decode_tps"] / double["decode_tps"] - 2), 0.02)

    def test_sliding_window_caps_kv_cells(self):
        ctx = 262_144
        windowed = first(
            scenarios(
                synthetic_model(
                    {"ctx": ctx, "kvElems": 1024, "ctxCapAt": lambda _i: 1024}
                ),
                {"contexts": [ctx]},
            )
        )
        global_ = first(
            scenarios(synthetic_model({"ctx": ctx, "kvElems": 1024}), {"contexts": [ctx]})
        )
        self.assertLess(abs(windowed["kv_mib"] - (20 * 1536 * 4096) / MIB), 1)
        self.assertGreater(global_["kv_mib"] / windowed["kv_mib"], 100)

    def test_layers_stop_fitting_when_vram_gone(self):
        roomy = first(
            scenarios(
                synthetic_model({"layers": 20, "layerMiB": 100, "kvElems": 0}),
                {"contexts": [32_768]},
            )
        )
        self.assertEqual(roomy["gpu_layers"], 20)
        tight = first(
            scenarios(
                synthetic_model({"layers": 20, "layerMiB": 900, "kvElems": 0}),
                {"contexts": [32_768]},
            )
        )
        self.assertGreater(tight["gpu_layers"], 0)
        self.assertLess(tight["gpu_layers"], 20)
        self.assertLess(tight["decode_tps"], roomy["decode_tps"])

    def test_host_memory_split_bounded_by_ddr4(self):
        model = synthetic_model({"layers": 20, "layerMiB": 900, "kvElems": 0})
        row = first(scenarios(model, {"contexts": [32_768]}))
        cpu_bytes = sum(model["layerBytes"][: 20 - row["gpu_layers"]])
        self.assertGreater(row["decode_ms"] / 1000, 0.9 * (cpu_bytes / CPU_BW))

    def test_moe_cache_needs_bus_arithmetic_hit_rate(self):
        rates = {
            "gpuBw": GPU_BW,
            "gpuFlops": 0,
            "cpuBw": CPU_BW,
            "cpuFlops": 0,
            "linkBw": HOST["link"]["bandwidthGBs"] * 1e9,
        }
        cpu_expert_bytes = 1e9
        effect = moe_cache_effect(
            {
                "cpuExpertBytes": cpu_expert_bytes,
                "poolBytes": 4096 * MIB,
                "staticExpertSec": cpu_expert_bytes / CPU_BW,
                "r": rates,
                "cacheMiB": 1024,
                "cpuShare": 0,
                "locality": 2,
            }
        )
        self.assertGreater(effect["breakEvenHit"], 0.8)
        self.assertLess(effect["breakEvenHit"], 0.95)
        self.assertLess(abs(effect["hitRate"] - 0.5), 1e-9)
        self.assertGreater(effect["factor"], 1)

    def test_looped_model_pays_every_pass(self):
        base = synthetic_model({"layers": 8, "layerMiB": 100, "kvElems": 0})
        looped = synthetic_model(
            {
                "layers": 8,
                "layerMiB": 100,
                "kvElems": 0,
                "passes": [{"layer": index % 8} for index in range(16)],
            }
        )
        once = first(scenarios(base, {"contexts": [32_768]}))
        twice = first(scenarios(looped, {"contexts": [32_768]}))
        self.assertLess(abs(once["decode_tps"] / twice["decode_tps"] - 2), 0.02)
        self.assertEqual(twice["weights_mib"], once["weights_mib"])

    def test_mtp_pays_when_resident_and_loses_when_spills(self):
        draft = {"bytes": 100 * MIB, "kvK": [256], "kvV": [256], "ctxWindows": [0]}
        fast = scenarios(
            synthetic_model(
                {
                    "layers": 4,
                    "layerMiB": 100,
                    "kvElems": 0,
                    "speculative": True,
                    "draft": draft,
                }
            ),
            {"contexts": [32_768]},
        )
        resident = one(fast, lambda row: row["mtp"])
        self.assertTrue(resident["drafter_resident"])
        self.assertGreater(resident["mtp_gain"], 1.3)
        spilled = scenarios(
            synthetic_model(
                {
                    "layers": 4,
                    "layerMiB": 3900,
                    "kvElems": 0,
                    "speculative": True,
                    "draft": {**draft, "bytes": 40 * 1024 * MIB},
                }
            ),
            {"contexts": [32_768]},
        )
        lost = one(spilled, lambda row: row["mtp"])
        self.assertFalse(lost["drafter_resident"])
        self.assertLess(lost["mtp_gain"], 0.5)

    def test_scenario_grid_is_cartesian(self):
        model = synthetic_model(
            {
                "layers": 8,
                "layerMiB": 100,
                "expertMiB": 3000,
                "experts": 64,
                "expertsUsed": 4,
                "ctx": 65_536,
                "speculative": True,
                "draft": {
                    "bytes": 100 * MIB,
                    "kvK": [256],
                    "kvV": [256],
                    "ctxWindows": [0],
                },
            }
        )
        rows = scenarios(model, {"contexts": [32_768, 65_536], "cacheMiB": 2048})
        self.assertEqual(sorted({row["ctx"] for row in rows}), [32_768, 65_536])
        self.assertEqual(
            sorted({row["placement"] for row in rows}),
            ["expert-offload", "layer-pipelining"],
        )
        self.assertEqual(sorted({row["cache_mib"] for row in rows}), [0, 2048])
        self.assertEqual({row["mtp"] for row in rows}, {False, True})
        self.assertEqual(len(rows), 2 * 2 * 2 * 2)
        for row in rows:
            self.assertGreater(row["cold_ttft_s"], 0)
            self.assertGreater(row["turn_s"], 0)

    def test_context_beyond_row_context_never_priced(self):
        rows = scenarios(synthetic_model({"ctx": 65_536}), {})
        self.assertEqual(
            {row["ctx"] for row in rows},
            {ctx for ctx in CONTEXTS if ctx <= 65_536},
        )

    def test_long_prompt_costs_more_than_token_count(self):
        model = synthetic_model(
            {"layers": 8, "layerMiB": 1, "kvElems": 1024, "ctx": 131_072}
        )
        rows = scenarios(model, {"contexts": [65_536, 131_072]})
        short = one(rows, lambda row: row["ctx"] == 65_536)
        long = one(rows, lambda row: row["ctx"] == 131_072)
        self.assertGreater(long["cold_ttft_s"], 3 * short["cold_ttft_s"])
        self.assertLess(long["cold_prefill_tps"], short["cold_prefill_tps"])

    def test_turn_costs_delta_not_whole_context(self):
        model = synthetic_model(
            {"layers": 12, "layerMiB": 400, "kvElems": 512, "ctx": 102_400}
        )
        row = first(scenarios(model, {"contexts": [102_400]}))
        self.assertGreater(row["cold_ttft_s"], 5 * row["turn_s"])
        self.assertGreater(row["turn_tps"], row["decode_tps"])
        self.assertEqual(row["growth_tokens"], 1024)
        self.assertEqual(row["gen_tokens"], 512)
        gen_only = row["gen_tokens"] / row["decode_tps"]
        self.assertGreater(row["turn_s"], gen_only)
        self.assertLess(row["turn_s"], gen_only * 1.5)

    def test_committed_facts_carry_what_estimator_reads(self):
        facts = json.loads((ROOFLINE / "model-facts.json").read_text(encoding="utf-8"))
        self.assertGreater(len(facts["models"]), 0)
        for model in facts["models"]:
            self.assertEqual(len(model["layerBytes"]), model["layers"], model["id"])
            self.assertEqual(
                len(model["layerExpertBytes"]), model["layers"], model["id"]
            )
            self.assertEqual(
                len(model["layerKvElemsK"]), model["layers"], model["id"]
            )
            self.assertGreater(model["servedContext"], 0, model["id"])
            total = (
                model["inputEmbeddingBytes"]
                + model["outputBytes"]
                + sum(model["layerBytes"])
            )
            self.assertLess(
                abs(total - model["fileBytes"]) / model["fileBytes"], 0.001
            )

    def test_human_bytes_keeps_units(self):
        self.assertEqual(human_bytes(3 * MIB), "3M")
        self.assertEqual(human_bytes(2 * 1024 ** 3), "2.0G")

    def test_bottleneck_names_a_bus(self):
        resident = first(
            scenarios(
                synthetic_model({"layers": 8, "layerMiB": 200, "kvElems": 0}),
                {"contexts": [32_768]},
            )
        )
        self.assertEqual(resident["decode_bottleneck"], "vram")
        self.assertGreater(resident["decode_vram_share"], 0.9)
        spilled = first(
            scenarios(
                synthetic_model({"layers": 20, "layerMiB": 900, "kvElems": 0}),
                {"contexts": [32_768]},
            )
        )
        self.assertEqual(spilled["decode_bottleneck"], "dram")
        self.assertGreater(spilled["decode_dram_share"], 0.5)
        long = first(
            scenarios(
                synthetic_model(
                    {"layers": 8, "layerMiB": 1, "kvElems": 1024, "ctx": 131_072}
                ),
                {"contexts": [131_072]},
            )
        )
        self.assertEqual(long["prefill_bottleneck"], "gpu-compute")
        self.assertGreater(long["prefill_compute_share"], 0.9)

    def test_expert_cache_trades_dram_for_link_and_card(self):
        model = synthetic_model(
            {
                "layers": 8,
                "layerMiB": 100,
                "expertMiB": 3000,
                "experts": 64,
                "expertsUsed": 4,
                "ctx": 32_768,
            }
        )
        rows = scenarios(model, {"contexts": [32_768], "cacheMiB": 2048})
        off = one(
            rows,
            lambda row: row["placement"] == "layer-pipelining"
            and row["cache_mib"] == 0,
        )
        on = one(
            rows,
            lambda row: row["placement"] == "layer-pipelining"
            and row["cache_mib"] > 0,
        )
        self.assertGreater(on["decode_pcie_share"], off["decode_pcie_share"])
        self.assertLess(on["decode_dram_share"], off["decode_dram_share"])

    def test_cache_optimum_is_card_left_capped_by_pool(self):
        model = synthetic_model(
            {
                "layers": 8,
                "layerMiB": 100,
                "expertMiB": 3000,
                "experts": 64,
                "expertsUsed": 4,
                "kvElems": 0,
                "ctx": 32_768,
            }
        )
        rows = scenarios(model, {"contexts": [32_768]})
        off = one(
            rows,
            lambda row: row["placement"] == "expert-offload"
            and row["moe_cache_mib"] > 0,
        )
        usable = (
            off["attention_mib"]
            + off["kv_mib"]
            + off["resident_expert_mib"]
            + off["moe_cache_mib"]
        )
        self.assertLess(abs(usable - off["usable_mib"]), 0.5)
        self.assertEqual(off["attention_mib"], 800)
        self.assertEqual(off["resident_expert_mib"], 4 * 3000)
        self.assertEqual(off["expert_pool_mib"], 4 * 3000)
        self.assertEqual(off["moe_cache_mib"], 2048)
        on = one(
            rows,
            lambda row: row["placement"] == "expert-offload"
            and row["cache_mib"] > 0,
        )
        self.assertEqual(on["cache_mib"], off["moe_cache_mib"])

    def test_row_with_no_host_expert_has_no_cache(self):
        dense = first(
            scenarios(
                synthetic_model({"layers": 4, "layerMiB": 100, "kvElems": 0}),
                {"contexts": [32_768]},
            )
        )
        self.assertEqual(dense["moe_cache_mib"], 0)
        self.assertEqual(dense["attention_mib"], 400)
        resident_moe = scenarios(
            synthetic_model(
                {
                    "layers": 4,
                    "layerMiB": 100,
                    "expertMiB": 100,
                    "experts": 8,
                    "expertsUsed": 2,
                    "kvElems": 0,
                }
            ),
            {"contexts": [32_768]},
        )
        for row in resident_moe:
            self.assertEqual(row["moe_cache_mib"], 0)
        self.assertEqual({row["cache_mib"] for row in resident_moe}, {0})

    def test_mtp_reprices_round_it_optimizes(self):
        model = synthetic_model(
            {
                "layers": 4,
                "layerMiB": 100,
                "kvElems": 0,
                "speculative": True,
                "draft": {
                    "bytes": 40 * 1024 * MIB,
                    "kvK": [256],
                    "kvV": [256],
                    "ctxWindows": [0],
                },
            }
        )
        rows = scenarios(model, {"contexts": [32_768]})
        off = one(rows, lambda row: not row["mtp"])
        on = one(rows, lambda row: row["mtp"])
        self.assertEqual(off["decode_bottleneck"], "vram")
        self.assertEqual(on["decode_bottleneck"], "dram")
        self.assertLess(on["mtp_gain"], 1)


if __name__ == "__main__":
    unittest.main()
