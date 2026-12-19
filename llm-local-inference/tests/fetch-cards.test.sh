#!/bin/bash
# 10-fetch-hf-manifests.py: the card mirror is part of the same repo-driven
# fetch as the manifest — one Hub pass per repo, at the runbook's card path.
# huggingface_hub is stubbed: no network, no uv, no committed artifacts.
if [ -z "$BASH_VERSION" ]; then exec bash "$0" "$@"; fi
set -eu
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
REPO="$(CDPATH='' cd "$UNIT/.." && pwd)"
# The tool under test needs nothing but the stdlib, so the repo venv, uv, or
# any python3 runs it — a host without one skips loudly rather than failing
# with `python3: command not found`.
if [ -x "$REPO/.venv/bin/python" ]; then
	run_python() { "$REPO/.venv/bin/python" "$@"; }
elif command -v uv >/dev/null 2>&1; then
	run_python() { uv run --quiet --no-project python "$@"; }
elif command -v python3 >/dev/null 2>&1; then
	run_python() { python3 "$@"; }
else
	echo "skip - no python interpreter or uv (the card fetch is a stdlib-only module)" >&2
	exit 0
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
UNIT="$UNIT" TMP="$TMP" run_python - <<'PY'
import contextlib
import importlib.util
import io
import json
import logging
import os
import sys
import warnings
import types
from pathlib import Path

# The tool imports these at module load; the fake API below satisfies both.
class RepoFile:
    def __init__(self, path):
        self.path = path
        self.lfs = None
        self.blob_id = "oid"
        self.size = 1


hub = types.ModuleType("huggingface_hub")
hub.HfApi = object
hub_api = types.ModuleType("huggingface_hub.hf_api")
hub_api.RepoFile = RepoFile
utils = types.ModuleType("huggingface_hub.utils")
disabled = []
utils.disable_progress_bars = lambda: disabled.append(True)
sys.modules["huggingface_hub"] = hub
sys.modules["huggingface_hub.hf_api"] = hub_api
sys.modules["huggingface_hub.utils"] = utils

unit = Path(os.environ["UNIT"])
tmp = Path(os.environ["TMP"])
lib = tmp / "lib"
lib.mkdir()
(tmp / "05-repos.json").write_text(json.dumps({"repos": [
    "acme/served-GGUF",
    "acme/audit-GGUF",
    "acme/no-readme-GGUF",
]}))
(tmp / "07-model-entries.json").write_text(json.dumps({"models": [
    {"hf-repo": "acme/served-GGUF:Q4_K_M", "model": "a-Q4_K_M.gguf"},
    {"hf-repo": "acme/drift-GGUF", "model": "a.gguf"},
]}))
source = tmp / "upstream.md"
source.write_bytes(b"# upstream readme\n")

buf = io.StringIO()
with contextlib.redirect_stderr(buf):
    spec = importlib.util.spec_from_file_location("fetch", unit / "10-fetch-hf-manifests.py")
    fetch = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fetch)
fetch.MODEL_DATA = tmp / "07-model-entries.json"
fetch.REPOS_FILE = tmp / "05-repos.json"
fetch.MANIFEST_DIR = lib / "hf-manifests"
fetch.CARDS = tmp / "model-cards"

calls = []
# `expand` is recorded, not ignored: it REPLACES the default field set
# (docs/d276), so a run that stops naming "sha" gets a silent null commit
# instead of a failure — the drift a stub is supposed to catch.
expands = []


class FakeApi:
    def repo_info(self, repo_id, revision, expand):
        calls.append(("info", repo_id))
        expands.append(tuple(expand))
        return types.SimpleNamespace(sha="abc123", gguf=None)

    def list_repo_tree(self, repo_id, revision, recursive):
        calls.append(("tree", repo_id))
        if repo_id.endswith("no-readme-GGUF"):
            paths = ["a.gguf"]
        elif repo_id.endswith("served-GGUF"):
            paths = ["README.md", "a-Q4_K_M.gguf"]
        else:
            paths = ["README.md", "a.gguf"]
        return [RepoFile(p) for p in paths]

    def hf_hub_download(self, repo_id, filename, revision, *, local_dir=None):
        calls.append(("card", repo_id, revision))
        if local_dir is None:
            raise AssertionError("card fetch must use a throwaway local_dir, not the hub cache")
        target = Path(local_dir) / filename
        target.write_bytes(source.read_bytes())
        return str(target)


fetch.HfApi = FakeApi
sys.argv = ["10-fetch-hf-manifests.py"]
status = 0
with contextlib.redirect_stdout(io.StringIO()):
    try:
        fetch.main()
    except SystemExit as exit:
        status = exit.code

fails = 0


def check(name, got, want):
    global fails
    if got != want:
        print("FAIL " + name + ": " + repr(got) + " != " + repr(want))
        fails += 1
    else:
        print("ok   " + name)


check("exit", status, 0)
check("progress bars disabled", disabled, [True])
logging.getLogger("huggingface_hub.file_download").warning("hub says %s", "hello")
logging.getLogger("gguf.gguf_reader").warning("gguf says hello")
logging.getLogger("pypdf").warning("pypdf says hello")
warnings.warn("notice from hub")
records = [json.loads(line) for line in buf.getvalue().splitlines()]


def has(msg, severity):
    return any(
        msg in r.get("msg", "")
        and r.get("severityNumber") == severity
        and r.get("tool") == "llm-local-inference/fetch-hf-manifests"
        for r in records
    )


check("hub log is JSONL", has("hub says hello", 13), True)
check("gguf log is JSONL", has("gguf says hello", 13), True)
check("pypdf log is JSONL", has("pypdf says hello", 13), True)
check("warnings are JSONL", has("notice from hub", 13), True)
for repo in ("acme/served-GGUF", "acme/audit-GGUF", "acme/drift-GGUF"):
    check(repo + " card", (tmp / "model-cards" / (repo + ".md")).read_bytes(), b"# upstream readme\n")
check("no README is skipped", (tmp / "model-cards/acme/no-readme-GGUF.md").exists(), False)
check("no nested READMEs", sorted(p.name for p in (tmp / "model-cards").rglob("README.md")), [])
check("one card fetch per repo", sorted(c[1] for c in calls if c[0] == "card"),
      ["acme/audit-GGUF", "acme/drift-GGUF", "acme/served-GGUF"])
check("one tree fetch per repo", len([c for c in calls if c[0] == "tree"]), 4)
check("gguf expand names gguf and sha", set(expands), {("gguf", "sha")})
check("card pinned to manifest commit", {c[2] for c in calls if c[0] == "card"}, {"abc123"})
check("cards never enter the hub cache", len([c for c in calls if c[0] == "card"]), 3)
raise SystemExit(1 if fails else 0)
PY
