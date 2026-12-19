"""params-estimate tests — pin the parameter count's evidence ladder (docs/d276):
a measured header count first, else the repo's own quant ladder weighted by how
well each rate was measured, with the full-precision reading and the Hub's parse
as one witness each, and the outliers named instead of averaged in.
"""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

UNIT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT_ROOT / "lib"))

from curation import repo_params_estimate
from model_entries import quant_bits_per_weight

G = 1e9


def files(spec):
    return [{"path": path, "size": round(gb * G)} for path, gb in spec.items()]


def repo_manifest(manifest):
    lib_dir = Path(tempfile.mkdtemp(prefix="params-estimate-"))
    (lib_dir / "hf-manifests").mkdir()
    repo = "acme/model-GGUF"
    (lib_dir / "hf-manifests" / "acme--model-GGUF.json").write_text(
        json.dumps({"repo": repo, "commit": "deadbeef", **manifest}),
        encoding="utf-8",
    )
    return {
        "manifests": {},
        "lib_dir": lib_dir,
        "repo": repo,
        "cleanup": lambda: shutil.rmtree(lib_dir, ignore_errors=True),
    }


class ParamsEstimateTest(unittest.TestCase):
    def test_spelled_bpw_wins_over_table(self):
        self.assertEqual(
            quant_bits_per_weight("Devstral-IQ4_XS-4.14bpw.gguf"),
            {"tag": "IQ4_XS", "bpw": 4.14, "spread": 0, "spelled": True},
        )

    def test_tabulated_rate_carries_measured_spread(self):
        tight = quant_bits_per_weight("model-Q8_0.gguf")
        loose = quant_bits_per_weight("model-UD-Q2_K_XL.gguf")
        self.assertEqual(tight["bpw"], 8.51)
        self.assertEqual(tight["spread"], 0.02)
        self.assertEqual(loose["bpw"], 3.15)
        self.assertEqual(loose["spread"], 0.54)

    def test_last_quant_token_wins_and_no_token_has_no_rate(self):
        self.assertEqual(
            quant_bits_per_weight("gemma-4-31B-it-UD-Q2_K_XL.gguf")["tag"],
            "UD-Q2_K_XL",
        )
        self.assertIsNone(quant_bits_per_weight("model-BF16.gguf"))
        self.assertIsNone(quant_bits_per_weight("Spark-X2.6-1.7B.gguf"))
        self.assertIsNone(quant_bits_per_weight("model-IQ9_XXS.gguf"))
        self.assertEqual(
            quant_bits_per_weight("model-Q4_K_M-00002-of-00003.gguf")["tag"],
            "Q4_K_M",
        )

    def test_repo_with_quants_only_sized_from_own_ladder(self):
        fixture = repo_manifest(
            {
                "files": files(
                    {
                        "m-IQ2_XXS-2.56bpw.gguf": 8.74,
                        "m-Q4_K_M.gguf": 16.93,
                        "m-Q8_0.gguf": 29.1,
                    }
                )
            }
        )
        try:
            estimate = repo_params_estimate(
                fixture["manifests"], fixture["lib_dir"], fixture["repo"], {}
            )
            self.assertEqual(estimate["source"], "ladder")
            self.assertIsNotNone(estimate["paramsB"])
            self.assertLess(abs(estimate["paramsB"] - 27.3), 0.3)
            self.assertEqual(estimate["excluded"], [])
        finally:
            fixture["cleanup"]()

    def test_hub_count_is_one_witness_and_sidecar_parse_is_not(self):
        weights = repo_manifest(
            {
                "files": files({"m-IQ2_XXS.gguf": 12, "m-Q4_K_M.gguf": 16.93}),
                "gguf": {"total": 27.3 * G, "totalFileSize": 16.93 * G},
            }
        )
        sidecar = repo_manifest(
            {
                "files": files({"m-IQ2_XXS.gguf": 12, "m-Engram-IQ4_NL.gguf": 110}),
                "gguf": {"total": 196.6 * G, "totalFileSize": 110 * G},
            }
        )
        try:
            on_weights = repo_params_estimate(
                weights["manifests"], weights["lib_dir"], weights["repo"], {}
            )
            self.assertEqual(on_weights["source"], "mixed")
            on_sidecar = repo_params_estimate(
                sidecar["manifests"], sidecar["lib_dir"], sidecar["repo"], {}
            )
            self.assertEqual(on_sidecar["source"], "ladder")
            self.assertEqual(on_sidecar["excluded"], [])
        finally:
            weights["cleanup"]()
            sidecar["cleanup"]()

    def test_outlier_excluded_by_name_never_averaged_in(self):
        fixture = repo_manifest(
            {
                "files": files(
                    {"m-Q4_K_M.gguf": 3.4, "m-Q8_0.gguf": 1.82, "m-Q6_K.gguf": 1.4}
                ),
                "gguf": {"total": 1.976 * G, "totalFileSize": 1.82 * G},
            }
        )
        try:
            estimate = repo_params_estimate(
                fixture["manifests"], fixture["lib_dir"], fixture["repo"], {}
            )
            self.assertEqual(estimate["excluded"], ["m-Q4_K_M.gguf"])
            self.assertLess(abs(estimate["paramsB"] - 1.8), 0.2)
        finally:
            fixture["cleanup"]()

    def test_ladder_cannot_agree_reports_band(self):
        fixture = repo_manifest(
            {
                "files": files(
                    {
                        "m-UD-IQ1_M.gguf": 250.4,
                        "m-UD-IQ1_S.gguf": 233,
                        "m-UD-IQ2_XXS.gguf": 300.5,
                        "m-UD-IQ3_S.gguf": 423.6,
                        "m-UD-IQ3_XXS.gguf": 394.7,
                        "m-UD-Q2_K_XL.gguf": 334.8,
                        "m-UD-Q3_K_XL.gguf": 485.1,
                        "m-UD-Q4_K_XL.gguf": 500.7,
                        "m-UD-Q8_K_XL.gguf": 508.4,
                    }
                ),
                "gguf": {"total": 748.5 * G, "totalFileSize": 250.4 * G},
            }
        )
        try:
            estimate = repo_params_estimate(
                fixture["manifests"], fixture["lib_dir"], fixture["repo"], {}
            )
            self.assertIsNotNone(estimate["paramsB"])
            self.assertLess(abs(estimate["paramsB"] / 748.5 - 1), 0.25)
            self.assertGreater(estimate["spread"], 0.1)
            self.assertEqual(estimate["excluded"], ["m-UD-Q8_K_XL.gguf"])
        finally:
            fixture["cleanup"]()

    def test_measured_count_wins_and_reports_disagreement(self):
        fixture = repo_manifest(
            {
                "files": files({"m-Q4_K_M.gguf": 6, "m-Q8_0.gguf": 5.4}),
                "gguf": {"total": 10 * G, "totalFileSize": 5.4 * G},
            }
        )
        try:
            estimate = repo_params_estimate(
                fixture["manifests"],
                fixture["lib_dir"],
                fixture["repo"],
                {"acme/model-GGUF": {"arch": "llama", "ctx-native": 8192, "params": 12.1 * G}},
            )
            self.assertEqual(estimate["source"], "measured")
            self.assertEqual(estimate["paramsB"], 12.1)
            self.assertGreater(estimate["spread"], 0)
        finally:
            fixture["cleanup"]()

    def test_per_file_facts_map_answers_for_repo(self):
        fixture = repo_manifest({"files": files({"m-Q4_K_M.gguf": 6})})
        try:
            estimate = repo_params_estimate(
                fixture["manifests"],
                fixture["lib_dir"],
                fixture["repo"],
                {"acme/model-GGUF": {"files": {"m-Q4_K_M.gguf": {"arch": "llama", "params": 7.5 * G}}}},
            )
            self.assertEqual(estimate["paramsB"], 7.5)
            self.assertEqual(estimate["source"], "measured")
        finally:
            fixture["cleanup"]()

    def test_nothing_to_size_on_stays_unsized(self):
        fixture = repo_manifest({"files": files({"m-IQ9_XXS.gguf": 9})})
        try:
            self.assertEqual(
                repo_params_estimate(
                    fixture["manifests"], fixture["lib_dir"], fixture["repo"], {}
                ),
                {"paramsB": None, "source": None, "spread": None, "excluded": []},
            )
        finally:
            fixture["cleanup"]()


if __name__ == "__main__":
    unittest.main()
