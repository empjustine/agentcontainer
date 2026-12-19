#!/bin/bash
# _serving_set.py: the keep set and the three classification labels the audit
# prints and the pruner deletes by (docs/d218). The projector rule is the one
# that needs the test — a projector is a REPO fact, so a curated file derived
# from the rows alone would leave --mmproj pointing at a file the pruner treats
# as undeclared and erases.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -eu
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
# The module is stdlib-only, so the repo venv, uv or any python3 runs it: no
# network and no huggingface_hub (the stubs keep this test stdlib-only).
if [ -x "$UNIT/../.venv/bin/python" ]; then
	run_python() { "$UNIT/../.venv/bin/python" "$@"; }
elif command -v uv >/dev/null 2>&1; then
	run_python() { uv run --quiet --no-project python "$@"; }
elif command -v python3 >/dev/null 2>&1; then
	run_python() { python3 "$@"; }
else
	echo "skip - no python interpreter or uv (the serving set is a stdlib-only module)" >&2
	exit 0
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
UNIT="$UNIT" TMP="$tmp" run_python - <<'PY'
import json
import os
import sys
import types
from pathlib import Path

unit = Path(os.environ["UNIT"])
lib = Path(os.environ["TMP"]) / "lib"
(lib / "hf-manifests").mkdir(parents=True)
sys.path.insert(0, str(unit))
import _serving_set as serving

# The module resolves its two JSON files and the manifest cache under its own
# folder, so the fixture folder replaces it.
here = Path(os.environ["TMP"])
serving.LIB = lib
serving.HERE = here
fails = 0


def check(name, got, want):
    global fails
    if got == want:
        print("ok   " + name)
    else:
        print("FAIL " + name + " (expected " + repr(want) + ", got " + repr(got) + ")")
        fails += 1


def manifest(repo, paths):
    (lib / "hf-manifests" / (repo.replace("/", "--") + ".json")).write_text(
        json.dumps(
            {
                "repo": repo,
                "commit": "deadbeef",
                "files": [{"path": p, "size": 1} for p in paths],
            }
        )
    )


# Rows name the weights, never a projector: the projector is a repo fact
# (docs/d197). The sharded row names shard 1 only, so the rest comes from the
# manifest too.
(here / "07-model-entries.json").write_text(
    json.dumps(
        {
            "models": [
                {"hf-repo": "acme/served-GGUF", "model": "weights.gguf"},
                {
                    "hf-repo": "acme/sharded-GGUF",
                    "model": "model-00001-of-00003.gguf",
                },
                {
                    "hf-repo": "acme/nested-GGUF",
                    "model": "Q8_0/model-00001-of-00002.gguf",
                },
            ]
        }
    )
)
(here / "05-repos.json").write_text(
    json.dumps({"repos": ["acme/served-GGUF", "acme/audit-GGUF"]})
)
manifest(
    "acme/served-GGUF",
    ["weights.gguf", "mmproj-BF16.gguf", "mmproj-Q8_0.gguf", "imatrix.gguf"],
)
manifest(
    "acme/sharded-GGUF",
    [
        "model-00001-of-00003.gguf",
        "model-00002-of-00003.gguf",
        "model-00003-of-00003.gguf",
        "mmproj-F16.gguf",
    ],
)
manifest(
    "acme/nested-GGUF",
    [
        "Q8_0/model-00001-of-00002.gguf",
        "Q8_0/model-00002-of-00002.gguf",
        "ngram/model-ngram-BF16.gguf",
    ],
)
manifest("acme/audit-GGUF", ["weights.gguf", "mmproj-BF16.gguf"])
(lib / "curated").mkdir()
(lib / "curated" / "acme--nested-GGUF.json").write_text(
    json.dumps(
        {
            "repo": "acme/nested-GGUF",
            "entries": ["acme/nested-GGUF"],
            "files": ["ngram/model-ngram-BF16.gguf"],
        }
    )
)

wanted = serving.serving_set()
# Every projector the repo ships, not just the one curation would pick, and not
# the auxiliary the quant-display rules exclude.
check(
    "the keep set takes all of a repo's projectors",
    sorted(wanted.get("acme/served-GGUF", [])),
    ["mmproj-BF16.gguf", "mmproj-Q8_0.gguf", "weights.gguf"],
)
check(
    "a sharded row is kept whole",
    sorted(wanted.get("acme/sharded-GGUF", [])),
    [
        "mmproj-F16.gguf",
        "model-00001-of-00003.gguf",
        "model-00002-of-00003.gguf",
        "model-00003-of-00003.gguf",
    ],
)
# A listed repo with no entries is a CANDIDATE: nothing declares its file set, so
# the whole repo is kept until the promotion decision lands (docs/d254).
check("a candidate repo has no keep set to enumerate", "acme/audit-GGUF" in wanted, False)
check(
    "nested shards keep their repo-relative paths",
    sorted(wanted.get("acme/nested-GGUF", [])),
    [
        "Q8_0/model-00001-of-00002.gguf",
        "Q8_0/model-00002-of-00002.gguf",
        "ngram/model-ngram-BF16.gguf",
    ],
)

# The model-file vocabulary the two cache scanners share: a sidecar is not a
# servable GGUF, and the n-gram/Engram table is a sidecar even though its name
# carries a quant tag (the DeepSeek Coder publishes it as
# `DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf`, shard 6 of the release). Without
# this rule the coverage scan reports IQ4_NL as an extra quant the manifest
# forgot, and the manifest scan would propose it as an entry (docs/d238).
import _hf_cache as hf_cache

for name, want in [
    ("weights.gguf", True),
    ("DeepSeek-Coder-IQ2_XXS-00001-of-00006.gguf", True),
    ("Engrammatic-7B-Q4_K_M.gguf", True),
    ("DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf", False),
    ("model-ngram-Q8_0.gguf", False),
    ("imatrix.gguf", False),
    ("mmproj-BF16.gguf", False),
    ("mtp-Qwen3.8-27B-Q4_0.gguf", False),
    ("README.md", False),
]:
    check("is a model file: " + name, hf_cache.is_model_file(name), want)

listed = serving.repos()
for repo, name, want in [
    ("acme/served-GGUF", "mmproj-Q8_0.gguf", None),
    ("acme/served-GGUF", "stray.gguf", "not-declared"),
    ("acme/served-GGUF", "README.md", "not-gguf"),
    ("acme/nested-GGUF", "Q8_0/model-00001-of-00002.gguf", None),
    ("acme/nested-GGUF", "ngram/model-ngram-BF16.gguf", None),
    ("acme/audit-GGUF", "weights.gguf", None),
    ("acme/audit-GGUF", "README.md", None),
    ("acme/outside-GGUF", "weights.gguf", "unlisted"),
]:
    check(
        "classify " + repo + "/" + name,
        serving.classify(repo, name, wanted, listed),
        want,
    )

# scan_cache_dir's CachedFileInfo carries only the basename; cached_files must
# return the repo-relative path so a nested curated file is not classified as
# undeclared and erased (docs/d218). Stub the hub module: this suite is stdlib.
hub = types.ModuleType("huggingface_hub")
snap = Path(os.environ["TMP"]) / "hub" / "models--acme--nested-GGUF" / "snapshots" / "deadbeef"
nested_file = types.SimpleNamespace(
    file_name="model-00001-of-00002.gguf",
    file_path=snap / "Q8_0" / "model-00001-of-00002.gguf",
    blob_path=Path("/blobs/oid"),
    size_on_disk=1,
)
hub.scan_cache_dir = lambda root: types.SimpleNamespace(
    repos=[
        types.SimpleNamespace(
            repo_id="acme/nested-GGUF",
            repo_type="model",
            revisions=[
                types.SimpleNamespace(snapshot_path=snap, files=[nested_file])
            ],
        )
    ]
)
sys.modules["huggingface_hub"] = hub
got = serving.cached_files(Path(os.environ["TMP"]) / "hub")
check(
    "cached_files reports repo-relative paths, not basenames",
    [(repo, path) for repo, path, _ in got],
    [("acme/nested-GGUF", "Q8_0/model-00001-of-00002.gguf")],
)

sys.exit(1 if fails else 0)
PY
