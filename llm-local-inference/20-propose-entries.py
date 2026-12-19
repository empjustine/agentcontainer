#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""20-propose-entries.py — the promotion aid: the rows a candidate repo could
serve, or an undeclared quant a served repo has gained, offered with the
verdicts the flow would apply to them.

Input is the two numbered surfaces plus each repo's committed manifest:
05-repos.json (which repos this unit keeps), 07-model-entries.json (which of
them already serve, and which rows not to re-offer) and each repo's
lib/hf-manifests/ entry. Output is the {"models": [...]} fragment in the
entries file's own tab formatting, so a reviewed block pastes in as-is.

Stdout is the fragment; the annotations are JSON log lines on stderr (docs/d045),
one candidate record per row. No flags: this is the whole job (docs/d212).

Usage: uv run llm-local-inference/20-propose-entries.py
"""

import json
import os
import re
import sys
import traceback
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

import curation
import log
from failure import Failure, failure
from model_entries import GGUF_SHARD_RE, QUANT_TOKEN_RE, main_gguf_sizes

DRAFTER_KINDS = [
    (re.compile(r"(^|/)mtp-", re.IGNORECASE), None, "${SPEC_MTP}"),
    (re.compile(r"(^|/)dflash-", re.IGNORECASE), "draft-dflash", "${SPEC_DFLASH}"),
    (re.compile(r"(^|/)dspark-", re.IGNORECASE), "draft-dspark", "${SPEC_DSPARK}"),
]
DRAFTER_PRECISION = ["bf16", "f16", "f32", "q8_0", "q4_0"]
VARIANT_RE = re.compile(r"-(mtp|dflash|dspark)\.gguf$", re.IGNORECASE)


def _js_round(value):
    import math

    return math.floor(value + 0.5)


def family_macros(script_dir):
    core = json.loads((Path(script_dir) / "03-llama-swap-core.json").read_text(encoding="utf-8"))
    skip = {"LLAMA_SERVER", "SPEC_MTP", "SPEC_DFLASH", "SPEC_DSPARK", "0text"}
    return [name for name in (core.get("macros") or {}) if name not in skip]


def macro_for(model, macros):
    def norm(value):
        return re.sub(r"[^a-z0-9]", "", value.lower())

    name = norm(model.split("/")[-1] if "/" in model else model)
    hits = [macro for macro in macros if name.startswith(norm(macro))]
    hits.sort(key=len, reverse=True)
    return f"${{{hits[0]}}}" if hits else None


def shard_one_name(files, key):
    candidates = [
        entry["path"]
        for entry in files
        if GGUF_SHARD_RE.sub(".gguf", entry["path"]) == key
    ]
    whole = next((path for path in candidates if not GGUF_SHARD_RE.search(path)), None)
    if whole is not None:
        return whole
    first = next((path for path in candidates if "-00001-of-" in path), None)
    return first if first is not None else key


def quant_label(model):
    base = model.split("/")[-1] if "/" in model else model
    matches = list(QUANT_TOKEN_RE.finditer(base))
    if matches and matches[-1].group(1):
        return matches[-1].group(1)
    return re.sub(r"\.gguf$", "", GGUF_SHARD_RE.sub("", base), flags=re.IGNORECASE)


def manifest_for(lib_dir, repo):
    path = Path(lib_dir) / "hf-manifests" / f"{repo.replace('/', '--', 1)}.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def drafter_for(files):
    found = []
    for entry in files:
        path = entry["path"]
        base = (path.split("/")[-1] if "/" in path else path).lower()
        if not base.endswith(".gguf"):
            continue
        kind = next(
            ((prefix, spec_type, macro) for prefix, spec_type, macro in DRAFTER_KINDS if prefix.search(base)),
            None,
        )
        if kind is None:
            continue
        rank = next((index for index, tag in enumerate(DRAFTER_PRECISION) if tag in base), -1)
        found.append(
            {
                "file": path,
                "specType": kind[1],
                "macro": kind[2],
                "rank": len(DRAFTER_PRECISION) if rank < 0 else rank,
            }
        )
    found.sort(key=lambda item: (item["rank"], item["file"]))
    if not found:
        return None
    best = found[0]
    return {"file": best["file"], "specType": best["specType"], "macro": best["macro"]}


def cached(hub_root, repo, file):
    directory = Path(hub_root) / f"models--{repo.replace('/', '--')}" / "snapshots"
    try:
        shas = os.listdir(directory)
    except FileNotFoundError:
        return False
    return any((directory / sha / file).exists() for sha in shas)


def propose_for(lib_dir, repo, context, declared=None):
    declared = [] if declared is None else declared
    manifest = manifest_for(lib_dir, repo)
    if manifest is None:
        log.info("no committed repo manifest — run 10-fetch-hf-manifests.py --repo", repo=repo)
        return []
    sizes = main_gguf_sizes(manifest["files"])
    candidates: list[dict[str, Any]] = []
    for key, byte_count in sizes.items():
        base = VARIANT_RE.sub(".gguf", key)
        if base != key and base in sizes:
            log.info(
                "variant skipped — the base build is on offer too",
                repo=repo,
                file=key,
                base=base,
            )
            continue
        model = shard_one_name(manifest["files"], key)
        label = quant_label(base)
        candidates.append({"row": {"hf-repo": f"{repo}:{label}", "model": model}, "bytes": byte_count})
    declared_labels = {str(row["hf-repo"]) for row in declared}
    declared_models = {str(row["model"]) for row in declared}
    offered: list[dict[str, Any]] = [
        candidate
        for candidate in candidates
        if candidate["row"]["hf-repo"] not in declared_labels
        and candidate["row"]["model"] not in declared_models
    ]
    if not offered:
        return []
    visible_ids = {
        id(row)
        for row in curation.prune_quant_display(
            [candidate["row"] for candidate in candidates],
            {"manifests": context["manifests"], "lib_dir": lib_dir, "facts": context["ggufFacts"]},
        )
    }
    projector = curation.repo_mmproj(context["manifests"], lib_dir, repo)
    drafter = drafter_for(manifest["files"])
    estimate = curation.repo_params_estimate(
        context["manifests"], lib_dir, repo, context["ggufFacts"]
    )
    card = f"https://huggingface.co/{repo}"
    log.info(
        "params estimate",
        repo=repo,
        paramsB=(
            None
            if estimate["paramsB"] is None
            else _js_round(estimate["paramsB"] * 10) / 10
        ),
        source=estimate["source"],
        spread=(
            None
            if estimate["spread"] is None
            else _js_round(estimate["spread"] * 100) / 100
        ),
        excluded=[
            path.split("/")[-1] if "/" in path else path for path in estimate["excluded"]
        ],
    )
    for candidate in offered:
        byte_count = candidate["bytes"]
        share = curation.bytes_vram_share(byte_count)
        log.info(
            "candidate",
            repo=repo,
            entry=candidate["row"]["hf-repo"],
            model=candidate["row"]["model"],
            verdict="visible" if id(candidate["row"]) in visible_ids else "hidden",
            gib=_js_round((byte_count / 2**30) * 10) / 10,
            cardShare=_js_round(share * 100) / 100,
            paramsB=(
                None
                if estimate["paramsB"] is None
                else _js_round(estimate["paramsB"] * 10) / 10
            ),
            paramsSource=estimate["source"],
            projector=projector if projector is not None else "text-only",
            drafter=drafter["file"] if drafter else None,
            specType=drafter["specType"] if drafter else None,
            macro=macro_for(candidate["row"]["model"], context["macros"]),
            drafterMacro=drafter["macro"] if drafter else None,
            cached=cached(context["hubRoot"], repo, candidate["row"]["model"]),
            ctxNative=curation.facts_ctx_native(context["ggufFacts"], candidate["row"]),
            card=card,
        )
    visible_candidates = [
        candidate for candidate in offered if id(candidate["row"]) in visible_ids
    ]
    fitting = sorted(
        [
            candidate
            for candidate in visible_candidates
            if curation.bytes_vram_share(candidate["bytes"])
            <= curation.FULL_PRECISION_MAX_VRAM_SHARE
        ],
        key=lambda candidate: -candidate["bytes"],
    )
    smallest = sorted(visible_candidates, key=lambda candidate: candidate["bytes"])
    pick = fitting[0] if fitting else (smallest[0] if smallest else None)
    if pick is not None:
        log.info(
            "recommended",
            entry=pick["row"]["hf-repo"],
            gib=_js_round((pick["bytes"] / 2**30) * 10) / 10,
            why=(
                "the heaviest row inside half the fleet card"
                if fitting
                else "no row fits half the card — the smallest on offer"
            ),
            card=card,
        )
    return [candidate["row"] for candidate in offered]


def propose(script_dir):
    lib_dir = Path(script_dir) / "lib"
    listed = json.loads((Path(script_dir) / "05-repos.json").read_text(encoding="utf-8"))["repos"]
    declared_by_repo = {}
    rows = json.loads(
        (Path(script_dir) / "07-model-entries.json").read_text(encoding="utf-8")
    )["models"]
    for row in rows:
        repo = str(row["hf-repo"]).split(":")[0]
        declared_by_repo.setdefault(repo, []).append(row)
    hub_cache = os.environ.get("HF_HUB_CACHE")
    if hub_cache is None:
        xdg = os.environ.get("XDG_CACHE_HOME")
        base = xdg if xdg is not None else os.path.join(os.path.expanduser("~"), ".cache")
        hub_cache = os.path.join(base, "huggingface", "hub")
    context = {
        "manifests": {},
        "macros": family_macros(script_dir),
        "ggufFacts": curation.load_gguf_facts(lib_dir),
        "hubRoot": hub_cache,
    }
    entries = []
    for repo in sorted(listed):
        entries.extend(propose_for(lib_dir, repo, context, declared_by_repo.get(repo, [])))
    return entries


def render(entries):
    return json.dumps({"models": entries}, ensure_ascii=False, indent="\t") + "\n"


def run():
    log.set_tool("llm-local-inference/propose-entries")
    if len(sys.argv) > 1:
        raise failure("usage: 20-propose-entries.py   # takes no arguments", 64)
    log.set_stream(sys.stderr)
    script_dir = Path(__file__).resolve().parent
    proposed = propose(script_dir)
    sys.stdout.write(render(proposed))
    log.info(
        "proposal written",
        entries=len(proposed),
        repos=len({str(entry["hf-repo"]).split(":")[0] for entry in proposed}),
    )


if __name__ == "__main__":
    try:
        run()
    except Exception as error:  # noqa: BLE001 - the one top-level handler
        if not isinstance(error, Failure):
            log.error("proposal failed", error=traceback.format_exc())
            raise SystemExit(1)
        log.error(str(error), **error.fields)
        raise SystemExit(error.exit_code)
