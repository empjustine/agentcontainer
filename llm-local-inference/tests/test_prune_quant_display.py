"""prune-quant-display tests — pin the two rule families 30-curate.py owns:
quant display (docs/d170, d199, d200, d202) and speculation wiring (docs/d206).

The fixture catalog exercises known shapes and review-found traps end to end;
the committed catalog half pins what today's table decides and that the
committed config.d pair is a fresh render of it.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

UNIT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT_ROOT / "lib"))

from curation import (
    CTX_CAP,
    DEFAULTS,
    KV_BOUND_CTX,
    KV_BOUND_WEIGHT_SHARE,
    bytes_vram_share,
    served_weight_bytes,
)

G = 1e9
SPEC_DRAFT_ARGV = "${SPEC_DRAFT}"

RENDER_DRIVER = """
import importlib.util
import sys
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("render", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
endpoint = SimpleNamespace(
    has_podman=lambda: True,
    gpu_devices=lambda: ["/dev/dri/renderD128"],
    total_mem_gib=lambda: 64,
)
try:
    module.main({"endpoint": endpoint, "hub_cache_dir": sys.argv[2]})
except Exception as error:
    code = getattr(error, "exit_code", None)
    print(str(error), file=sys.stderr)
    raise SystemExit(code if code is not None else 1)
"""


def files(spec):
    return [{"path": path, "size": round(gb * G)} for path, gb in spec.items()]


def row(repo, quant, model, extra=None):
    return {"hf-repo": f"{repo}:{quant}", "model": model, **(extra or {})}


def quants_of(ids, repo):
    values = {
        item[item.rfind(":") + 1 :]
        for item in ids
        if item.startswith(f"{repo}:")
    }
    return sorted(values)


def flag_values(cmd, flag):
    return re.findall(re.escape(flag) + r" (\S+)", cmd)


def generate(fixtures=None):
    fixtures = fixtures or {}
    table = fixtures.get("table")
    manifests = fixtures.get("manifests")
    hub_missing = fixtures.get("hubMissing", False)
    allow_failure = fixtures.get("allowFailure", False)
    directory = Path(tempfile.mkdtemp(prefix="quant-display-"))
    try:
        for name in (
            "30-curate.py",
            "80-generate-config.py",
            "03-llama-swap-core.json",
            "05-repos.json",
            "07-model-entries.json",
        ):
            shutil.copy2(UNIT_ROOT / name, directory / name)
        ignore = shutil.ignore_patterns("__pycache__")
        if table is not None:
            ignore = shutil.ignore_patterns("__pycache__", "hf-manifests")
        shutil.copytree(UNIT_ROOT / "lib", directory / "lib", ignore=ignore)
        if table is not None:
            (directory / "lib" / "hf-manifests").mkdir()
            for repo, repo_files in (manifests or {}).items():
                (directory / "lib" / "hf-manifests" / f"{repo.replace('/', '--')}.json").write_text(
                    json.dumps({"repo": repo, "commit": "deadbeef", "files": repo_files}),
                    encoding="utf-8",
                )
            (directory / "07-model-entries.json").write_text(
                json.dumps(table), encoding="utf-8"
            )
            (directory / "05-repos.json").write_text(
                json.dumps(
                    {
                        "repos": sorted(
                            {
                                str(item.get("hf-repo") or "").split(":")[0]
                                for item in table.get("models", [])
                            }
                        )
                    }
                ),
                encoding="utf-8",
            )
            (directory / "lib" / "gguf-facts.json").write_text("{}", encoding="utf-8")
        if not hub_missing:
            (directory / "hub").mkdir()
        env = {**os.environ, "HF_HUB_CACHE": str(directory / "hub")}
        curate = subprocess.run(
            [sys.executable, str(directory / "30-curate.py")],
            cwd=directory,
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        if curate.returncode != 0:
            raise AssertionError(curate.stdout + curate.stderr)
        render = subprocess.run(
            [
                sys.executable,
                "-c",
                RENDER_DRIVER,
                str(directory / "80-generate-config.py"),
                str(directory / "hub"),
            ],
            cwd=directory,
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        status = render.returncode
        output = curate.stderr + render.stderr
        if hub_missing or allow_failure:
            return {"status": status, "output": output, "dir": directory}
        if status != 0:
            raise AssertionError(output)
        layer_text = (directory / "config.d" / "10-local-llm-inference.yaml").read_text(
            encoding="utf-8"
        )
        layer = json.loads(layer_text)
        general_text = (directory / "config.d" / "00-general.yaml").read_text(
            encoding="utf-8"
        )
        result = {
            "models": layer["models"],
            "layer": layer_text,
            "general": general_text,
        }
        shutil.rmtree(directory, ignore_errors=True)
        return result
    except Exception:
        if not hub_missing and not allow_failure:
            shutil.rmtree(directory, ignore_errors=True)
        raise


FIXTURE_MANIFESTS = {
    "known/mtp-gguf": files(
        {
            "MTP/mtp-known-mtp-Q8_0.gguf": 0.3,
            "MTP/mtp-known-mtp-BF16.gguf": 0.6,
            "known-mtp-Q4_K_M.gguf": 13.5,
            "known-mtp-Q6_K.gguf": 20,
            "known-mtp-Q8_0.gguf": 26,
        }
    ),
    "known/dflash-gguf": files(
        {
            "dflash-known-dflash-bf16.gguf": 1.9,
            "known-dflash-Q2_K.gguf": 9,
            "known-dflash-Q4_K_M.gguf": 13.5,
        }
    ),
    "known/dspark-gguf": files(
        {
            "dspark/dspark-known-dspark-BF16.gguf": 0.5,
            "known-dspark-Q4_K_M.gguf": 13.5,
            "known-dspark-Q8_0.gguf": 26,
        }
    ),
    "known/projector-gguf": files(
        {
            "mmproj-BF16.gguf": 0.5,
            "known-projector-Q2_K.gguf": 9,
            "known-projector-Q4_K_M.gguf": 13.5,
            "known-projector-Q8_0.gguf": 26,
        }
    ),
    "known/sharded-gguf": files(
        {
            "BF16/known-sharded-BF16-00001-of-00002.gguf": 27,
            "BF16/known-sharded-BF16-00002-of-00002.gguf": 27,
            "known-sharded-Q4_K_M.gguf": 13.5,
        }
    ),
    "known/label-only-gguf": files(
        {
            "known-label-only-4b.gguf": 8.23,
            "known-label-only-4b-Q4_K_M.gguf": 2.4,
        }
    ),
    "known/label-only-small-gguf": files(
        {
            "known-label-only-small-2b.gguf": 3.42,
            "known-label-only-small-2b-Q4_K_M.gguf": 1,
        }
    ),
    "known/unsized-gguf": files(
        {
            "known-unsized-IQ2_XXS-2.56bpw.gguf": 9,
            "known-unsized-Q4_K_M.gguf": 13.5,
        }
    ),
    "known/cut-gguf": files(
        {
            "known-cut-BF16.gguf": 5.4,
            "known-cut-Q4_0.gguf": 1.59,
            "known-cut-QAD-Q4_0.gguf": 1.59,
            "known-cut-Q4_K_M.gguf": 1.67,
            "known-cut-Q5_K_M.gguf": 1.9,
            "known-cut-Q6_K.gguf": 2.2,
            "known-cut-Q8_0.gguf": 2.8,
        }
    ),
    "known/short-ladder-gguf": files(
        {
            "known-short-ladder-BF16.gguf": 5.4,
            "known-short-ladder-Q4_K_M.gguf": 1.67,
            "known-short-ladder-Q8_0.gguf": 2.8,
        }
    ),
    "unknown/imatrix-gguf": files(
        {
            "unknown-imatrix-imatrix.gguf": 0.02,
            "unknown-imatrix-Q2_K.gguf": 9,
            "unknown-imatrix-Q4_K_M.gguf": 13.5,
            "unknown-imatrix-Q8_0.gguf": 26,
        }
    ),
    "unknown/q1-gguf": files(
        {
            "unknown-q1-Q1_0.gguf": 2,
            "unknown-q1-Q2_K.gguf": 9,
            "unknown-q1-Q4_K_M.gguf": 13.5,
            "unknown-q1-Q8_0.gguf": 26,
        }
    ),
    "unknown/suffix-projector-gguf": files(
        {
            "unknown-suffix-projector-mmproj-bf16.gguf": 0.1,
            "unknown-suffix-projector-Q2_K.gguf": 9,
            "unknown-suffix-projector-Q4_K_M.gguf": 13.5,
            "unknown-suffix-projector-Q6_K.gguf": 20,
            "unknown-suffix-projector-Q8_0.gguf": 26,
        }
    ),
    "unknown/f32-gguf": files(
        {
            "F32/unknown-f32-F32-00001-of-00002.gguf": 54,
            "F32/unknown-f32-F32-00002-of-00002.gguf": 54,
            "unknown-f32-Q4_K_M.gguf": 13.5,
        }
    ),
    "unknown/f32-and-bf16-gguf": files(
        {
            "unknown-f32-bf16-BF16.gguf": 54,
            "unknown-f32-bf16-F32.gguf": 108,
            "unknown-f32-bf16-Q4_K_M.gguf": 13.5,
        }
    ),
    "unknown/full-precision-only-gguf": files(
        {
            "unknown-full-precision-only-BF16.gguf": 54,
            "unknown-full-precision-only-F16.gguf": 54,
            "unknown-full-precision-only-F32.gguf": 108,
        }
    ),
    "unknown/single-row-gguf": files({"unknown-single-row-BF16.gguf": 54}),
    "spec/sidecar-repo": files(
        {
            "mtp-spec-sidecar.gguf": 0.2,
            "spec-sidecar-Q4_K_M.gguf": 13.5,
        }
    ),
    "spec/builtin-repo": files({"spec-builtin-Q4_K_M.gguf": 13.5}),
    "spec/dflash-repo": files(
        {
            "dflash-spec-dflash.gguf": 1.1,
            "spec-dflash-Q4_K_M.gguf": 13.5,
        }
    ),
    "spec/sharded-repo": files(
        {
            "spec-sharded-Q8_0-00001-of-00002.gguf": 13.5,
            "spec-sharded-Q8_0-00002-of-00002.gguf": 13.5,
        }
    ),
    "spec/retired-drafter-repo": files(
        {
            "dspark-spec-retired.gguf": 0.4,
            "spec-retired-Q4_K_M.gguf": 13.5,
        }
    ),
}

FIXTURE_TABLE = {
    "models": [
        row("known/mtp-gguf", "Q4_K_M", "known-mtp-Q4_K_M.gguf"),
        row("known/mtp-gguf", "Q6_K", "known-mtp-Q6_K.gguf"),
        row("known/mtp-gguf", "Q8_0", "known-mtp-Q8_0.gguf"),
        row("known/dflash-gguf", "Q2_K", "known-dflash-Q2_K.gguf"),
        row("known/dflash-gguf", "Q4_K_M", "known-dflash-Q4_K_M.gguf"),
        row("known/dspark-gguf", "Q4_K_M", "known-dspark-Q4_K_M.gguf"),
        row("known/dspark-gguf", "Q8_0", "known-dspark-Q8_0.gguf"),
        row("known/projector-gguf", "Q2_K", "known-projector-Q2_K.gguf"),
        row("known/projector-gguf", "Q4_K_M", "known-projector-Q4_K_M.gguf"),
        row("known/projector-gguf", "Q8_0", "known-projector-Q8_0.gguf"),
        row("known/sharded-gguf", "BF16", "BF16/known-sharded-BF16-00001-of-00002.gguf"),
        row("known/sharded-gguf", "Q4_K_M", "known-sharded-Q4_K_M.gguf"),
        row("known/label-only-gguf", "F16", "known-label-only-4b.gguf"),
        row("known/label-only-gguf", "Q4_K_M", "known-label-only-4b-Q4_K_M.gguf"),
        row("known/label-only-small-gguf", "F16", "known-label-only-small-2b.gguf"),
        row("known/label-only-small-gguf", "Q4_K_M", "known-label-only-small-2b-Q4_K_M.gguf"),
        row("known/unsized-gguf", "IQ2_XXS-2.56bpw", "known-unsized-IQ2_XXS-2.56bpw.gguf"),
        row("known/unsized-gguf", "Q4_K_M", "known-unsized-Q4_K_M.gguf"),
        row("known/cut-gguf", "BF16", "known-cut-BF16.gguf"),
        row("known/cut-gguf", "Q4_0", "known-cut-Q4_0.gguf"),
        row("known/cut-gguf", "QAD-Q4_0", "known-cut-QAD-Q4_0.gguf"),
        row("known/cut-gguf", "Q4_K_M", "known-cut-Q4_K_M.gguf"),
        row("known/cut-gguf", "Q5_K_M", "known-cut-Q5_K_M.gguf"),
        row("known/cut-gguf", "Q6_K", "known-cut-Q6_K.gguf"),
        row("known/cut-gguf", "Q8_0", "known-cut-Q8_0.gguf"),
        row("known/short-ladder-gguf", "BF16", "known-short-ladder-BF16.gguf"),
        row("known/short-ladder-gguf", "Q4_K_M", "known-short-ladder-Q4_K_M.gguf"),
        row("known/short-ladder-gguf", "Q8_0", "known-short-ladder-Q8_0.gguf"),
        row("unknown/imatrix-gguf", "Q2_K", "unknown-imatrix-Q2_K.gguf"),
        row("unknown/imatrix-gguf", "Q4_K_M", "unknown-imatrix-Q4_K_M.gguf"),
        row("unknown/imatrix-gguf", "Q8_0", "unknown-imatrix-Q8_0.gguf"),
        row("unknown/q1-gguf", "Q1_0", "unknown-q1-Q1_0.gguf"),
        row("unknown/q1-gguf", "Q2_K", "unknown-q1-Q2_K.gguf"),
        row("unknown/q1-gguf", "Q4_K_M", "unknown-q1-Q4_K_M.gguf"),
        row("unknown/q1-gguf", "Q8_0", "unknown-q1-Q8_0.gguf"),
        row("unknown/suffix-projector-gguf", "Q2_K", "unknown-suffix-projector-Q2_K.gguf"),
        row("unknown/suffix-projector-gguf", "Q4_K_M", "unknown-suffix-projector-Q4_K_M.gguf"),
        row("unknown/suffix-projector-gguf", "Q6_K", "unknown-suffix-projector-Q6_K.gguf"),
        row("unknown/suffix-projector-gguf", "Q8_0", "unknown-suffix-projector-Q8_0.gguf"),
        row("unknown/f32-gguf", "F32", "F32/unknown-f32-F32-00001-of-00002.gguf"),
        row("unknown/f32-gguf", "Q4_K_M", "unknown-f32-Q4_K_M.gguf"),
        row("unknown/f32-and-bf16-gguf", "BF16", "unknown-f32-bf16-BF16.gguf"),
        row("unknown/f32-and-bf16-gguf", "F32", "unknown-f32-bf16-F32.gguf"),
        row("unknown/f32-and-bf16-gguf", "Q4_K_M", "unknown-f32-bf16-Q4_K_M.gguf"),
        row("unknown/full-precision-only-gguf", "BF16", "unknown-full-precision-only-BF16.gguf"),
        row("unknown/full-precision-only-gguf", "F16", "unknown-full-precision-only-F16.gguf"),
        row("unknown/full-precision-only-gguf", "F32", "unknown-full-precision-only-F32.gguf"),
        row("unknown/single-row-gguf", "BF16", "unknown-single-row-BF16.gguf"),
        row(
            "spec/sidecar-repo",
            "Q4_K_M",
            "spec-sidecar-Q4_K_M.gguf",
            {
                "model-draft": "mtp-spec-sidecar.gguf",
                "cache-type-k": "q8_0",
                "cache-type-v": "q8_0",
                "__argv": SPEC_DRAFT_ARGV,
            },
        ),
        row(
            "spec/builtin-repo",
            "Q4_K_M",
            "spec-builtin-Q4_K_M.gguf",
            {"spec-type": "draft-mtp", "__argv": SPEC_DRAFT_ARGV},
        ),
        row(
            "spec/dflash-repo",
            "Q4_K_M",
            "spec-dflash-Q4_K_M.gguf",
            {
                "model-draft": "dflash-spec-dflash.gguf",
                "spec-type": "draft-dflash",
                "__argv": SPEC_DRAFT_ARGV,
            },
        ),
        row(
            "spec/retired-drafter-repo",
            "Q4_K_M",
            "spec-retired-Q4_K_M.gguf",
            {
                "model-draft": "dspark-spec-retired.gguf",
                "spec-type": "draft-dspark",
                "speculation": False,
                "__argv": SPEC_DRAFT_ARGV,
            },
        ),
        row("spec/sharded-repo", "Q8_0", "spec-sharded-Q8_0-00001-of-00002.gguf"),
    ]
}

FIXTURE_LAYER = generate(
    {"table": FIXTURE_TABLE, "manifests": FIXTURE_MANIFESTS}
)["models"]
FIXTURE_IDS = sorted(FIXTURE_LAYER)

COMMITTED_RENDER = generate()
COMMITTED_LAYER = COMMITTED_RENDER["models"]
COMMITTED_IDS = sorted(COMMITTED_LAYER)


class PruneQuantDisplayTest(unittest.TestCase):
    def test_known_full_precision_must_be_largest_never_auxiliary(self):
        self.assertEqual(quants_of(FIXTURE_IDS, "known/mtp-gguf"), ["Q4_K_M", "Q6_K", "Q8_0"])
        self.assertEqual(quants_of(FIXTURE_IDS, "known/dflash-gguf"), ["Q2_K", "Q4_K_M"])
        self.assertEqual(quants_of(FIXTURE_IDS, "known/dspark-gguf"), ["Q4_K_M", "Q8_0"])
        self.assertEqual(
            quants_of(FIXTURE_IDS, "known/projector-gguf"), ["Q2_K", "Q4_K_M", "Q8_0"]
        )

    def test_known_split_full_precision_summed_before_judged(self):
        self.assertEqual(quants_of(FIXTURE_IDS, "known/sharded-gguf"), ["Q4_K_M"])

    def test_known_label_only_full_precision(self):
        self.assertEqual(quants_of(FIXTURE_IDS, "known/label-only-gguf"), ["Q4_K_M"])
        self.assertEqual(
            quants_of(FIXTURE_IDS, "known/label-only-small-gguf"), ["F16", "Q4_K_M"]
        )

    def test_known_repo_with_no_full_precision_keeps_every_row(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "known/unsized-gguf"),
            ["IQ2_XXS-2.56bpw", "Q4_K_M"],
        )

    def test_known_live_cheap_quant_cut(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "known/cut-gguf"),
            ["BF16", "Q5_K_M", "Q6_K", "Q8_0"],
        )
        self.assertEqual(
            quants_of(FIXTURE_IDS, "known/short-ladder-gguf"),
            ["BF16", "Q4_K_M", "Q8_0"],
        )

    def test_unknown_untagged_auxiliary_never_read_as_weights(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "unknown/imatrix-gguf"), ["Q2_K", "Q4_K_M", "Q8_0"]
        )

    def test_unknown_suffix_projector_still_not_full_precision_file(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "unknown/suffix-projector-gguf"),
            ["Q2_K", "Q4_K_M", "Q6_K", "Q8_0"],
        )

    def test_unknown_q1_0_tag_covered_by_largest_file_rule(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "unknown/q1-gguf"), ["Q1_0", "Q2_K", "Q4_K_M", "Q8_0"]
        )

    def test_unknown_f32_is_full_precision_at_four_bytes(self):
        self.assertEqual(quants_of(FIXTURE_IDS, "unknown/f32-gguf"), ["Q4_K_M"])
        self.assertEqual(quants_of(FIXTURE_IDS, "unknown/f32-and-bf16-gguf"), ["Q4_K_M"])

    def test_unknown_full_precision_only_keeps_smallest_row(self):
        self.assertEqual(
            quants_of(FIXTURE_IDS, "unknown/full-precision-only-gguf"), ["BF16"]
        )
        self.assertEqual(quants_of(FIXTURE_IDS, "unknown/single-row-gguf"), ["BF16"])

    def test_spec_declared_sidecar_names_type_and_draft_path(self):
        cmd = FIXTURE_LAYER["spec/sidecar-repo:Q4_K_M"]["cmd"]
        self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-mtp"])
        self.assertEqual(
            [path.split("/")[-1] for path in flag_values(cmd, "--model-draft")],
            ["mtp-spec-sidecar.gguf"],
        )

    def test_spec_builtin_speculator_has_type_no_draft_path(self):
        cmd = FIXTURE_LAYER["spec/builtin-repo:Q4_K_M"]["cmd"]
        self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-mtp"])
        self.assertEqual(flag_values(cmd, "--model-draft"), [])

    def test_spec_dflash_sidecar_carries_own_type(self):
        cmd = FIXTURE_LAYER["spec/dflash-repo:Q4_K_M"]["cmd"]
        self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-dflash"])

    def test_spec_row_can_declare_drafter_and_not_launch_it(self):
        cmd = FIXTURE_LAYER["spec/retired-drafter-repo:Q4_K_M"]["cmd"]
        self.assertGreater(len(cmd), 0)
        self.assertEqual(flag_values(cmd, "--spec-type"), [])
        self.assertEqual(flag_values(cmd, "--model-draft"), [])
        self.assertEqual(flag_values(cmd, "--spec-draft-type-v"), [])

    def test_spec_off_switch_takes_only_false(self):
        for speculation in (True, "false"):
            table = {
                "models": [
                    row(
                        "spec/typo-repo",
                        "Q4_K_M",
                        "spec-typo-Q4_K_M.gguf",
                        {
                            "model-draft": "dspark-spec-typo.gguf",
                            "spec-type": "draft-dspark",
                            "speculation": speculation,
                        },
                    )
                ]
            }
            manifests = {
                "spec/typo-repo": files(
                    {
                        "dspark-spec-typo.gguf": 0.4,
                        "spec-typo-Q4_K_M.gguf": 13.5,
                    }
                )
            }
            result = generate({"table": table, "manifests": manifests, "allowFailure": True})
            try:
                self.assertEqual(result["status"], 1, result["output"])
                self.assertRegex(result["output"], r"switches speculation OFF and takes only false")
            finally:
                shutil.rmtree(result["dir"], ignore_errors=True)

    def test_model_every_extra_shard_named_on_command_line(self):
        cmd = FIXTURE_LAYER["spec/sharded-repo:Q8_0"]["cmd"]
        self.assertEqual(
            [path.split("/")[-1] for path in flag_values(cmd, "--model")],
            ["spec-sharded-Q8_0-00001-of-00002.gguf"],
        )
        self.assertEqual(
            [
                ",".join(path.split("/")[-1] for path in shards.split(","))
                for shards in flag_values(cmd, "--shard")
            ],
            ["spec-sharded-Q8_0-00002-of-00002.gguf"],
        )

    def test_model_projector_decides_one_mode(self):
        vision_id = "known/projector-gguf:Q4_K_M"
        text_id = "known/mtp-gguf:Q4_K_M"
        vision_cmd = FIXTURE_LAYER[vision_id]["cmd"]
        text_cmd = FIXTURE_LAYER[text_id]["cmd"]
        self.assertEqual(len(flag_values(vision_cmd, "--mmproj")), 1)
        self.assertNotRegex(vision_cmd, r"\$\{0text\}")
        self.assertRegex(text_cmd, r"\$\{0text\}")
        self.assertEqual(flag_values(text_cmd, "--mmproj"), [])
        self.assertEqual(FIXTURE_LAYER[vision_id]["capabilities"]["in"], ["text", "image"])
        self.assertEqual(FIXTURE_LAYER[text_id]["capabilities"]["in"], ["text"])
        prefixed = lambda ids: [item for item in ids if re.match(r"^(0text|1vision|2mmproj)-", item)]
        self.assertEqual(prefixed(list(FIXTURE_LAYER)), [])
        self.assertEqual(prefixed(COMMITTED_IDS), [])

    def test_server_macro_pins_defaults(self):
        core = json.loads(
            (UNIT_ROOT / "03-llama-swap-core.json").read_text(encoding="utf-8")
        )
        server = core["macros"]["LLAMA_SERVER"]
        for flag in (
            "--log-jsonl",
            "--no-log-timestamps",
            "--lazy-mode on",
            "--batch-size 2048",
            "--ubatch-size 512",
            "--no-mmproj-offload",
            "--fit-target 2048",
            "--fit-ctx 128000",
            "--jinja",
            "--metrics",
        ):
            self.assertIn(flag, server, f"{flag} missing from LLAMA_SERVER")
        self.assertNotIn("--no-warmup", server)
        self.assertNotIn("--log-colors", server)
        self.assertEqual(core["macros"]["0text"], "--no-mmproj")
        self.assertNotIn("1vision", core["macros"])
        self.assertNotIn("2mmproj", core["macros"])

    def test_spec_each_variant_span_policy_in_own_macro(self):
        core = json.loads(
            (UNIT_ROOT / "03-llama-swap-core.json").read_text(encoding="utf-8")
        )
        self.assertEqual(core["macros"]["SPEC_DFLASH"], "--spec-draft-n-max 7 --spec-draft-p-min 0.8")
        self.assertEqual(core["macros"]["SPEC_MTP"], "--spec-draft-n-max 7 --spec-draft-p-min 0.8")
        self.assertEqual(core["macros"]["SPEC_MTP2"], "--spec-draft-n-max 2 --spec-draft-p-min 0.8")
        self.assertEqual(core["macros"]["SPEC_DSPARK"], "--spec-draft-n-max 3 --n-gpu-layers-draft 99")
        self.assertEqual(core["macros"]["SPEC_DSPARK2"], "--spec-draft-n-max 2 --n-gpu-layers-draft 99")

    def test_window_advertised_context_is_served_one(self):
        for model_id, model in COMMITTED_LAYER.items():
            emitted = int(flag_values(model["cmd"], "--ctx-size")[0])
            self.assertGreater(emitted, 0, f"{model_id} emits no --ctx-size")
            self.assertLessEqual(emitted, CTX_CAP, f"{model_id} serves {emitted}")
            self.assertEqual(model["capabilities"]["context"], emitted)
            self.assertEqual(model["metadata"]["contextWindow"], emitted)
            self.assertEqual(model["metadata"]["maxTokens"], emitted)
            self.assertEqual(flag_values(model["cmd"], "--n-predict"), [])
        ctx = lambda model_id: int(flag_values(COMMITTED_LAYER[model_id]["cmd"], "--ctx-size")[0])
        for heavy in (
            "byteshape/Qwen3.8-27B-GGUF",
            "byteshape/Qwen3.6-35B-A3B-GGUF",
            "ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF",
        ):
            self.assertEqual(ctx(heavy), KV_BOUND_CTX)
        table = json.loads(
            (UNIT_ROOT / "07-model-entries.json").read_text(encoding="utf-8")
        )
        manifests = {}
        for model_id in COMMITTED_LAYER:
            if ctx(model_id) <= KV_BOUND_CTX:
                continue
            entry = next(
                (item for item in table["models"] if item["hf-repo"] == model_id), None
            )
            if not entry:
                continue
            claim = bytes_vram_share(
                served_weight_bytes({**DEFAULTS, **entry}, manifests, UNIT_ROOT / "lib")
            )
            self.assertLessEqual(claim, KV_BOUND_WEIGHT_SHARE)

    def test_cache_both_types_stated_and_drafter_mirrors(self):
        quantized = FIXTURE_LAYER["spec/sidecar-repo:Q4_K_M"]["cmd"]
        self.assertEqual(flag_values(quantized, "--cache-type-k"), ["q8_0"])
        self.assertEqual(flag_values(quantized, "--cache-type-v"), ["q8_0"])
        self.assertEqual(flag_values(quantized, "--spec-draft-type-k"), ["q8_0"])
        self.assertEqual(flag_values(quantized, "--spec-draft-type-v"), ["q8_0"])
        f16 = FIXTURE_LAYER["spec/builtin-repo:Q4_K_M"]["cmd"]
        self.assertEqual(flag_values(f16, "--cache-type-k"), ["f16"])
        self.assertEqual(flag_values(f16, "--cache-type-v"), ["f16"])
        self.assertEqual(flag_values(f16, "--spec-draft-type-k"), [])
        self.assertEqual(flag_values(f16, "--spec-draft-type-v"), [])

    def test_cache_invisible_hub_root_is_generation_failure(self):
        result = generate({"table": {"models": []}, "manifests": {}, "hubMissing": True})
        try:
            self.assertEqual(result["status"], 95, result["output"])
            self.assertRegex(result["output"], r"HF hub cache is not visible")
        finally:
            shutil.rmtree(result["dir"], ignore_errors=True)

    def test_cache_committed_catalog_states_types(self):
        key_quantized = []
        for model_id, model in COMMITTED_LAYER.items():
            k = flag_values(model["cmd"], "--cache-type-k")
            v = flag_values(model["cmd"], "--cache-type-v")
            self.assertEqual(len(k), 1, f"{model_id} names no key type")
            self.assertEqual(len(v), 1, f"{model_id} names no value type")
            self.assertEqual(
                flag_values(model["cmd"], "--spec-draft-type-k"),
                [] if k[0] == "f16" else k,
                model_id,
            )
            self.assertEqual(
                flag_values(model["cmd"], "--spec-draft-type-v"),
                [] if v[0] == "f16" else v,
                model_id,
            )
            if k[0] != "f16":
                key_quantized.append(model_id)
        self.assertEqual(
            sorted(key_quantized),
            sorted(model_id for model_id in COMMITTED_IDS if "Qwen3.8-27B" in model_id),
        )

    def test_committed_pair_is_fresh_render(self):
        for name in ("00-general.yaml", "10-local-llm-inference.yaml"):
            rendered = (
                COMMITTED_RENDER["general"]
                if name.startswith("00")
                else COMMITTED_RENDER["layer"]
            )
            self.assertEqual(
                (UNIT_ROOT / "config.d" / name).read_text(encoding="utf-8"),
                rendered,
                f"config.d/{name} is stale — regenerate it before committing the table",
            )

    def test_committed_catalog_drops_label_where_no_choice_exists(self):
        labels_by_repo = {}
        for model_id in COMMITTED_IDS:
            cut = model_id.rfind(":")
            repo = model_id if cut == -1 else model_id[:cut]
            labels_by_repo.setdefault(repo, set()).add(
                None if cut == -1 else model_id[cut + 1 :]
            )
        for repo, labels in labels_by_repo.items():
            if len(labels) == 1 and None in labels:
                continue
            self.assertNotIn(None, labels, f"{repo} mixes a labelled and an unlabelled id")
            self.assertGreater(len(labels), 1, f"{repo} keeps a :quant label on its only row")

    def test_committed_wires_drafters_it_ships(self):
        def cmds(needle):
            return [model["cmd"] for model_id, model in COMMITTED_LAYER.items() if needle in model_id]

        for cmd in cmds("unsloth/Qwen3.8-27B-GGUF:"):
            self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-mtp"])
            self.assertEqual(
                [path.split("/")[-1] for path in flag_values(cmd, "--model-draft")],
                ["mtp-Qwen3.8-27B-Q4_0.gguf"],
            )
        for cmd in cmds("JetBrains/Qwen3.8-3.6-27B-blend-GGUF:"):
            self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-dflash"])
        for cmd in cmds("gemma-4-"):
            draft = flag_values(cmd, "--model-draft")
            if draft:
                self.assertRegex(draft[0], r"-BF16\.gguf$")
        for model in COMMITTED_LAYER.values():
            self.assertLessEqual(len(flag_values(model["cmd"], "--spec-type")), 1)

    def test_committed_places_per_layer_table_and_keeps_declared_drafter(self):
        def cmds(needle):
            return [model["cmd"] for model_id, model in COMMITTED_LAYER.items() if needle in model_id]

        for cmd in cmds("unsloth/Qwen4-35B-A3B-GGUF:"):
            self.assertEqual(flag_values(cmd, "-ot"), ["per_layer_token_embd=CPU"])
            self.assertEqual(flag_values(cmd, "--spec-type"), ["draft-mtp"])
            self.assertRegex(cmd, r"\$\{SPEC_MTP2\}")
        for model_id, model in COMMITTED_LAYER.items():
            if "Qwen4" not in model_id:
                self.assertEqual(flag_values(model["cmd"], "-ot"), [], model_id)
        for cmd in cmds("Inkling"):
            self.assertEqual(flag_values(cmd, "--spec-type"), [])
            self.assertEqual(flag_values(cmd, "--model-draft"), [])
            self.assertNotRegex(cmd, r"\$\{SPEC_DSPARK")
        for name in (
            "ISTA-DASLab--Inkling-2-Mini-GSQ-RCO-GGUF.json",
            "unsloth--Inkling-2-Mini-GGUF.json",
        ):
            curated = json.loads(
                (UNIT_ROOT / "lib" / "curated" / name).read_text(encoding="utf-8")
            )
            self.assertIn("dspark-Inkling-2-Mini-Q8_0.gguf", curated["files"])

    def test_committed_table_carries_key_only_when_deviates(self):
        table = json.loads(
            (UNIT_ROOT / "07-model-entries.json").read_text(encoding="utf-8")
        )
        for entry in table["models"]:
            self.assertNotIn("parallel", entry, entry["hf-repo"])
            self.assertNotEqual(entry.get("cache-type-v"), "f16", entry["hf-repo"])
            self.assertTrue(
                entry.get("cache-type-k") is None or entry.get("cache-type-k") == "q8_0",
                entry["hf-repo"],
            )
        key_quantized = {
            re.sub(r":.*$", "", entry["hf-repo"])
            for entry in table["models"]
            if entry.get("cache-type-k") is not None
        }
        self.assertEqual(
            sorted(key_quantized),
            ["byteshape/Qwen3.8-27B-GGUF", "unsloth/Qwen3.8-27B-GGUF"],
        )

    def test_committed_catalog_never_loses_repo_to_rules(self):
        table = json.loads(
            (UNIT_ROOT / "07-model-entries.json").read_text(encoding="utf-8")
        )
        in_table = {entry["hf-repo"].split(":")[0] for entry in table["models"]}
        emitted = {model_id.split(":")[0] for model_id in COMMITTED_IDS}
        self.assertEqual([repo for repo in in_table if repo not in emitted], [])


if __name__ == "__main__":
    unittest.main()
