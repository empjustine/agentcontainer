"""curation tests — pin the curated model manifests and the closed cache scope:
the two committed artifacts provisioning reads.

Cases:
 - a pruned entry contributes no file, a projector the model manifest never
   names is resolved from the repo manifest and IS planned;
 - a sharded model is curated as every shard plus its optional split index;
 - an entry outside the listing is reported, never enforced;
 - the listing is the closed scope and is checked before curation.

Run: uv run --quiet --no-project python llm-local-inference/tests/test_curation.py
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

UNIT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(UNIT_ROOT / "lib"))

from model_entries import main_gguf_sizes

G = 1e9


def files(spec):
    return [{"path": path, "size": round(gb * G)} for path, gb in spec.items()]


TEST_ENDPOINT = {
    "has_podman": lambda: True,
    "gpu_devices": lambda: ["/dev/dri/renderD128"],
    "total_mem_gib": lambda: 64,
}

SERVED_FILES = files(
    {
        "a-Q4_K_M.gguf": 6,
        "a-BF16.gguf": 20,
        "mmproj-BF16.gguf": 1,
    }
)
SHARDED_FILES = files(
    {
        "s-BF16-00001-of-00002.gguf": 5,
        "s-BF16-00002-of-00002.gguf": 5,
        "s-BF16-00001-of-00002.gguf.index.json": 0.001,
    }
)

MANIFESTS = {
    # A build variant beside its base: the ISTA shape (docs/d254).
    "acme/variant-GGUF": files(
        {
            "v-IQ2_S.gguf": 4,
            "v-IQ2_S-mtp.gguf": 4.1,
        }
    ),
    "acme/served-GGUF": SERVED_FILES,
    "acme/sharded-GGUF": SHARDED_FILES,
    "acme/engram-GGUF": files(
        {
            "e-BF16-00001-of-00002.gguf": 5,
            "e-Engram-IQ4_NL.gguf": 7,
        }
    ),
    # An upload that publishes its lookup table in two builds: only one can be
    # the trailing shard, so the highest precision serves.
    "acme/two-table-GGUF": files(
        {
            "t-BF16-00001-of-00002.gguf": 5,
            "ngram/t-BF16-ngram-Q8_0.gguf": 6,
            "ngram/t-BF16-ngram-BF16.gguf": 9,
        }
    ),
    "acme/audit-GGUF": SERVED_FILES,
}

MODEL_DATA = {
    "models": [
        {"hf-repo": "acme/served-GGUF:Q4_K_M", "model": "a-Q4_K_M.gguf"},
        {"hf-repo": "acme/served-GGUF:BF16", "model": "a-BF16.gguf"},
        {"hf-repo": "acme/sharded-GGUF:BF16", "model": "s-BF16-00001-of-00002.gguf"},
        {"hf-repo": "acme/engram-GGUF:BF16", "model": "e-BF16-00001-of-00002.gguf"},
        {"hf-repo": "acme/two-table-GGUF:BF16", "model": "t-BF16-00001-of-00002.gguf"},
    ],
}

REPOS = [
    "acme/served-GGUF",
    "acme/sharded-GGUF",
    "acme/engram-GGUF",
    "acme/two-table-GGUF",
    "acme/audit-GGUF",
]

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


def fixture(overrides=None):
    overrides = overrides or {}
    directory = Path(tempfile.mkdtemp(prefix="curation-"))
    for name in (
        "30-curate.py",
        "80-generate-config.py",
        "20-propose-entries.py",
        "03-llama-swap-core.json",
    ):
        shutil.copy2(UNIT_ROOT / name, directory / name)
    shutil.copytree(
        UNIT_ROOT / "lib",
        directory / "lib",
        ignore=shutil.ignore_patterns("__pycache__", "hf-manifests"),
    )
    (directory / "lib" / "hf-manifests").mkdir()
    for repo, repo_files in MANIFESTS.items():
        (directory / "lib" / "hf-manifests" / f"{repo.replace('/', '--')}.json").write_text(
            json.dumps({"repo": repo, "commit": "deadbeef", "files": repo_files}),
            encoding="utf-8",
        )
    table = overrides.get("table", MODEL_DATA)
    repos = overrides.get("repos", REPOS)
    (directory / "07-model-entries.json").write_text(
        json.dumps(table), encoding="utf-8"
    )
    (directory / "05-repos.json").write_text(
        json.dumps({"repos": repos}), encoding="utf-8"
    )
    (directory / "lib" / "gguf-facts.json").write_text("{}", encoding="utf-8")
    (directory / "hub").mkdir()
    return directory


def run_script(directory, script, env=None):
    run_env = {**os.environ, "HF_HUB_CACHE": str(directory / "hub")}
    if env:
        run_env.update(env)
    return subprocess.run(
        [sys.executable, str(directory / script)],
        cwd=directory,
        capture_output=True,
        text=True,
        env=run_env,
        check=False,
    )


def generate(directory):
    curate = run_script(directory, "30-curate.py")
    if curate.returncode != 0:
        return curate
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
        env={**os.environ, "HF_HUB_CACHE": str(directory / "hub")},
        check=False,
    )
    return subprocess.CompletedProcess(
        render.args,
        render.returncode,
        curate.stdout + render.stdout,
        curate.stderr + render.stderr,
    )


def curated(directory, repo):
    return json.loads(
        (directory / "lib" / "curated" / f"{repo.replace('/', '--')}.json").read_text(
            encoding="utf-8"
        )
    )


class CurationTest(unittest.TestCase):
    def setUp(self):
        self.dirs = []

    def tearDown(self):
        for directory in self.dirs:
            shutil.rmtree(directory, ignore_errors=True)

    def new_fixture(self, overrides=None):
        directory = fixture(overrides)
        self.dirs.append(directory)
        return directory

    def test_curation_plans_pruned_file_set_and_resolved_projector(self):
        directory = self.new_fixture()
        result = generate(directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        served = curated(directory, "acme/served-GGUF")
        self.assertEqual(served["files"], ["a-Q4_K_M.gguf", "mmproj-BF16.gguf"])
        self.assertEqual(served["entries"], ["acme/served-GGUF:Q4_K_M"])
        self.assertEqual(served["bytes"], 7 * G)
        self.assertEqual(served["manifestCommit"], "deadbeef")
        sharded = curated(directory, "acme/sharded-GGUF")
        self.assertEqual(
            sharded["files"],
            [
                "s-BF16-00001-of-00002.gguf",
                "s-BF16-00002-of-00002.gguf",
            ],
        )
        self.assertEqual(
            sharded["optional"], ["s-BF16-00001-of-00002.gguf.index.json"]
        )
        self.assertFalse(
            (directory / "lib" / "curated" / "acme--audit-GGUF.json").exists()
        )

    def test_missing_trailing_shard_falls_back_to_engram_gguf(self):
        directory = self.new_fixture()
        result = generate(directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(result.stdout + result.stderr, r"missing trailing shard replaced")
        self.assertEqual(
            curated(directory, "acme/engram-GGUF")["files"],
            ["e-BF16-00001-of-00002.gguf", "e-Engram-IQ4_NL.gguf"],
        )
        layer = json.loads(
            (directory / "config.d" / "10-local-llm-inference.yaml").read_text(
                encoding="utf-8"
            )
        )
        self.assertRegex(
            layer["models"]["acme/engram-GGUF:BF16"]["cmd"],
            r"--shard [^ ]*e-Engram-IQ4_NL\.gguf",
        )

    def test_two_published_lookup_tables_highest_precision_becomes_shard(self):
        directory = self.new_fixture()
        result = generate(directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            curated(directory, "acme/two-table-GGUF")["files"],
            [
                "ngram/t-BF16-ngram-BF16.gguf",
                "t-BF16-00001-of-00002.gguf",
            ],
        )
        layer = json.loads(
            (directory / "config.d" / "10-local-llm-inference.yaml").read_text(
                encoding="utf-8"
            )
        )
        self.assertRegex(
            layer["models"]["acme/two-table-GGUF:BF16"]["cmd"],
            r"--shard [^ ]*ngram-BF16\.gguf",
        )

    def test_config_d_references_only_files_curated_manifest_declares(self):
        directory = self.new_fixture()
        result = generate(directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        layer = json.loads(
            (directory / "config.d" / "10-local-llm-inference.yaml").read_text(
                encoding="utf-8"
            )
        )
        guest = "/home/ubuntu/.cache/huggingface/hub/"
        referenced = 0
        for entry in layer["models"].values():
            for path in [
                token
                for token in str(entry["cmd"]).split(" ")
                if token.startswith(guest)
            ]:
                parts = path[len(guest) :].split("/")
                repo_dir = parts[0]
                file = "/".join(parts[3:])
                if not repo_dir or file == "":
                    continue
                repo = repo_dir.removeprefix("models--").replace("--", "/", 1)
                referenced += 1
                record = curated(directory, repo)
                declared = set(record["files"]) | set(record.get("optional", []))
                self.assertIn(
                    file,
                    declared,
                    f"config.d references {repo}/{file}, which its curated manifest omits",
                )
        self.assertGreater(referenced, 0)
        self.assertIn(
            "mmproj-BF16.gguf", curated(directory, "acme/served-GGUF")["files"]
        )

    def test_curated_file_disappears_when_repo_stops_serving(self):
        directory = self.new_fixture()
        self.assertEqual(generate(directory).returncode, 0)
        self.assertTrue((directory / "lib" / "curated" / "acme--sharded-GGUF.json").exists())
        (directory / "07-model-entries.json").write_text(
            json.dumps(
                {
                    "models": [
                        row
                        for row in MODEL_DATA["models"]
                        if not row["hf-repo"].startswith("acme/sharded")
                    ]
                }
            ),
            encoding="utf-8",
        )
        again = generate(directory)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertFalse((directory / "lib" / "curated" / "acme--sharded-GGUF.json").exists())

    def test_authoring_aid_proposes_raw_entries_for_audit_only_repos(self):
        directory = self.new_fixture()
        result = run_script(directory, "20-propose-entries.py")
        self.assertEqual(result.returncode, 0, result.stderr)
        proposed = json.loads(result.stdout)
        repos = {str(row["hf-repo"]).split(":")[0] for row in proposed["models"]}
        self.assertEqual(list(repos), ["acme/audit-GGUF"])
        self.assertEqual(
            [row["hf-repo"] for row in proposed["models"]],
            ["acme/audit-GGUF:Q4_K_M", "acme/audit-GGUF:BF16"],
        )
        self.assertEqual(
            [row["model"] for row in proposed["models"]],
            ["a-Q4_K_M.gguf", "a-BF16.gguf"],
        )

    def test_proposal_carries_verdicts_flow_would_apply(self):
        directory = self.new_fixture()
        result = run_script(directory, "20-propose-entries.py")
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = [
            json.loads(line)
            for line in result.stderr.splitlines()
            if '"msg":"candidate"' in line
        ]
        self.assertEqual(len(rows), 2)
        by_quant = {row["entry"].split(":")[-1]: row for row in rows}
        self.assertEqual(by_quant["BF16"]["verdict"], "hidden")
        self.assertEqual(by_quant["Q4_K_M"]["verdict"], "visible")
        visible = by_quant["Q4_K_M"]
        self.assertEqual(visible["projector"], "mmproj-BF16.gguf")
        self.assertLess(abs(visible["paramsB"] - 10), 0.2)
        self.assertEqual(visible["paramsSource"], "ladder")
        self.assertIsNone(visible["macro"])
        self.assertFalse(visible["cached"])
        self.assertIsNone(visible["ctxNative"])
        self.assertEqual(visible["card"], "https://huggingface.co/acme/audit-GGUF")
        recommended = next(
            line
            for line in result.stderr.splitlines()
            if '"msg":"recommended"' in line
        )
        self.assertRegex(recommended, r"audit-GGUF:Q4_K_M")

    def test_served_repo_still_proposes_quant_not_declared(self):
        directory = self.new_fixture(
            {
                "table": {
                    "models": [
                        row
                        for row in MODEL_DATA["models"]
                        if row["hf-repo"] != "acme/served-GGUF:BF16"
                    ]
                }
            }
        )
        result = run_script(directory, "20-propose-entries.py")
        self.assertEqual(result.returncode, 0, result.stderr)
        proposed = json.loads(result.stdout)
        served = [
            row["hf-repo"]
            for row in proposed["models"]
            if str(row["hf-repo"]).startswith("acme/served-GGUF")
        ]
        self.assertEqual(served, ["acme/served-GGUF:BF16"])

    def test_build_variant_beside_base_is_not_second_quant(self):
        directory = self.new_fixture({"repos": [*REPOS, "acme/variant-GGUF"]})
        result = run_script(directory, "20-propose-entries.py")
        self.assertEqual(result.returncode, 0, result.stderr)
        proposed = json.loads(result.stdout)
        variant = [
            row
            for row in proposed["models"]
            if str(row["hf-repo"]).startswith("acme/variant")
        ]
        self.assertEqual(
            variant,
            [{"hf-repo": "acme/variant-GGUF:IQ2_S", "model": "v-IQ2_S.gguf"}],
        )
        self.assertRegex(result.stderr, r"variant skipped")

    def test_repo_ngram_table_is_not_quantization_choice(self):
        sizes = main_gguf_sizes(
            files(
                {
                    "IQ2_XXS/DeepSeek-Coder-IQ2_XXS-00001-of-00006.gguf": 20,
                    "IQ2_XXS/DeepSeek-Coder-IQ2_XXS-00002-of-00006.gguf": 20,
                    "DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf": 110,
                    "mmproj-DeepSeek-BF16.gguf": 1,
                }
            )
        )
        self.assertEqual(list(sizes.keys()), ["IQ2_XXS/DeepSeek-Coder-IQ2_XXS.gguf"])
        self.assertEqual(
            sizes["IQ2_XXS/DeepSeek-Coder-IQ2_XXS.gguf"],
            40 * G,
        )
        self.assertEqual(
            list(main_gguf_sizes(files({"Engrammatic-7B-Q4_K_M.gguf": 4})).keys()),
            ["Engrammatic-7B-Q4_K_M.gguf"],
        )

    def test_listing_without_repos_array_refused(self):
        directory = self.new_fixture({"repos": "not-an-array"})
        result = generate(directory)
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stdout + result.stderr, r"must carry a repos array")

    def test_entry_outside_listing_reported_never_enforced(self):
        directory = self.new_fixture(
            {"repos": [repo for repo in REPOS if repo != "acme/served-GGUF"]}
        )
        result = generate(directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(result.stdout + result.stderr, r"05-repos.json does not list")
        self.assertTrue((directory / "lib" / "curated" / "acme--served-GGUF.json").exists())


if __name__ == "__main__":
    unittest.main()
