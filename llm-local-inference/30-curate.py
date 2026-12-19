#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""30-curate.py — curation: 07-model-entries.json -> the download plan.

It applies the quant-display rules, resolves each entry's projector, shard
fan and drafter from the committed repo manifests, and writes
lib/curated/<org>--<repo>.json — ONE repo's provisioning input.

Inputs, all committed: 07-model-entries.json (what is served), lib/hf-manifests/
(what each repo ships) and 05-repos.json (which repos this unit keeps — an
entry outside the listing warns, the entries still decide). Output: lib/curated/.

Usage: uv run llm-local-inference/30-curate.py
"""

import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

import curation
import log
from artifact import write_json_artifact
from failure import Failure, failure
from model_entries import shard_one


def read_repos(script_dir):
    path = Path(script_dir) / "05-repos.json"
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise RuntimeError(
            "05-repos.json is missing — it lists the repos whose facts this unit refreshes and whose bytes it keeps"
        ) from None
    except OSError as error:
        raise RuntimeError("05-repos.json could not be read") from error
    declared = json.loads(text)
    if not isinstance(declared.get("repos"), list):
        raise TypeError("05-repos.json must carry a repos array")
    return set(declared["repos"])


def validate_repos(listed, rows):
    unlisted = []
    for row in rows:
        repo = row["hf-repo"].split(":")[0]
        if repo not in listed and repo not in unlisted:
            unlisted.append(repo)
    for repo in unlisted:
        log.warn(
            "the model entries serve a repo 05-repos.json does not list — its facts will not be refreshed and a prune may reclaim its bytes",
            repo=repo,
        )


def note_curated(curated, shipped, m, resolved):
    repo = m["hf-repo"].split(":")[0]
    files = [resolved["model"], *resolved["shards"]]
    if resolved["mmproj"]:
        files.append(resolved["mmproj"])
    if resolved["draft"]:
        files.append(resolved["draft"])
    record = curated.get(repo)
    if record is None:
        record = {"entries": set(), "files": set(), "optional": set()}
    record["entries"].add(m["hf-repo"])
    record["files"].update(files)
    index = f"{resolved['model']}.index.json"
    if index in shipped:
        record["optional"].add(index)
    curated[repo] = record


def write_curated(curated_dir, curated, manifests, lib_dir):
    curated_dir = Path(curated_dir)
    curated_dir.mkdir(parents=True, exist_ok=True)
    written = set()
    for repo, record in sorted(curated.items()):
        manifest = curation.repo_manifest(manifests, lib_dir, repo)
        sizes = {entry["path"]: entry.get("size") or 0 for entry in manifest["files"]}
        files = sorted(record["files"])
        name = f"{repo.replace('/', '--', 1)}.json"
        write_json_artifact(
            curated_dir / name,
            {
                "repo": repo,
                "manifestCommit": manifest["commit"],
                "entries": sorted(record["entries"]),
                "files": files,
                "optional": sorted(record["optional"]),
                "bytes": sum(sizes.get(file, 0) for file in files),
            },
        )
        written.add(name)
    for name in os.listdir(curated_dir):
        if name.endswith(".json") and name not in written:
            (curated_dir / name).unlink()
            log.info("curated manifest removed (repo no longer served)", file=name)


def run():
    log.set_tool("llm-local-inference/curate")
    if len(sys.argv) > 1:
        raise failure("usage: 30-curate.py   # takes no arguments", 64)
    script_dir = Path(__file__).resolve().parent
    lib_dir = script_dir / "lib"
    curated_dir = lib_dir / "curated"
    manifests = {}
    model_data: dict[str, Any] = json.loads(
        (script_dir / "07-model-entries.json").read_text(encoding="utf-8")
    )
    image_tokens = curation.index_image_tokens(model_data["models"])
    validate_repos(read_repos(script_dir), model_data["models"])
    entries = curation.prune_quant_display(
        model_data["models"],
        {
            "manifests": manifests,
            "lib_dir": lib_dir,
            "facts": curation.load_gguf_facts(lib_dir),
        },
    )
    curated = {}
    for raw in entries:
        m: dict[str, Any] = {**curation.DEFAULTS, **raw}
        curation.resolve_entry_files(m, manifests, lib_dir, image_tokens)
        repo = m["hf-repo"].split(":")[0]
        shipped = {
            entry["path"]
            for entry in curation.repo_manifest(manifests, lib_dir, repo)["files"]
        }
        note_curated(
            curated,
            shipped,
            m,
            {
                "model": shard_one(m["model"]),
                "shards": curation.entry_shards(m, manifests, lib_dir),
                "mmproj": m.get("mmproj"),
                "draft": m.get("model-draft"),
            },
        )
    write_curated(curated_dir, curated, manifests, lib_dir)
    log.info("curation done", repos=len(curated), entries=len(entries))


if __name__ == "__main__":
    try:
        run()
    except Exception as error:  # noqa: BLE001 - the one top-level handler
        if not isinstance(error, Failure):
            log.error("curation failed", error=traceback.format_exc())
            raise SystemExit(1)
        log.error(str(error), **error.fields)
        raise SystemExit(error.exit_code)
