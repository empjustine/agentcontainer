#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "huggingface_hub>=0.23.0",   # tested with 0.36.x; snapshot_download
#     "gguf",                      # the header reader that records the facts
# ]
# ///
"""40-provision-models.py — provision the plan, then record what its bytes say.

Two effects, one step, because they have one precondition: the files. Input is
the curated set 30-curate.mjs wrote (lib/curated/<org>--<repo>.json),
one file per served repo: the entry labels it serves, every file those entries
need (all shards, the resolved projector, any drafter sidecar) and the split
index when the repo ships one. Nothing else is fetched.

WHY the curated files and not 07-model-entries.json: the entries are the RAW
record, so reading them here would fetch the quants the display rules
hid and miss the projector the generator resolves from the repo manifest (no
entry declares one). WHY not config.d: its cmd strings are a rendering (guest
paths, macro-expanded flags) and parsing them is a workaround for not having
this artifact. The curated files are data, written by the same run that renders
config.d, so served and downloaded cannot diverge (docs/d212).

Downloads always go through the "main" REF, never a pinned commit hash: a
commit-hash download creates a snapshots/<sha>/ dir with no refs/ entry, i.e. a
DETACHED revision, which upkeep.py's prune step deletes on its next run
(hf-cache-upkeep.md). The manifestCommit in a curated file is for drift
reporting only.

Reports file bytes AND unique blob bytes: the cache is content-addressed, so a
file shared by two repos (the qat / qat-mobile families ship identically named
quants) costs one blob. A fit check must use the deduped number, which is why
the oids come from the repo manifests rather than a sum of file sizes.

After the download pass the same run records lib/gguf-facts.json from the
provisioned bytes — every served file's architecture, header context_length and
parameter count (summed over a split model's weight shards, so a trailing table a
repo publishes as its Engram or n-gram GGUF is served without being counted), pruned to the
served set and normalized (sorted keys, ints, no timestamp) so a rerun rewrites
the same bytes and the diff shows only facts that MOVED (docs/d197). The count is
the measurement behind the size estimate (docs/d276): it is read here because
here is where the bytes are. WHY here and not in its own step (docs/d254): the fact writer's only
failure mode is "served file not cached", which is this step's postcondition
re-checked by a second tool — an ordering no code could enforce.

Exit code 1 when a curated file names something the repo manifest does not ship
(a stale curated set — re-run 30-curate.mjs), a download fails, or a served file
cannot be read back as a GGUF header after the download.
"""

import json

# Structured logging (JSON lines on stderr; see lib/log.py) — stdout stays
# reserved for machine-consumed output.
import os
import pathlib as _pl
import re
import sys
from pathlib import Path

from huggingface_hub import snapshot_download
from huggingface_hub.utils import disable_progress_bars

sys.path.insert(0, str(_pl.Path(__file__).resolve().parent / "lib"))
import dep_log
import gguf_header
import log

log.set_tool("llm-local-inference/provision-models")
log.set_stream(sys.stderr)
# tqdm writes to stderr, the same stream as these JSON lines (docs/d045).
disable_progress_bars()
dep_log.install()

HERE = Path(__file__).parent
CURATED = HERE / "lib" / "curated"
MANIFESTS = HERE / "lib" / "hf-manifests"
ENTRIES = HERE / "07-model-entries.json"
FACTS = HERE / "lib" / "gguf-facts.json"
# Free space kept back so a provisioning run cannot take a filesystem to 100%.
MARGIN = 2 * 2**30
REVISION = "main"
GIB = 2**30
# A lookup table published as its own file, the two spellings the catalog
# carries: `<model>-Engram-<TAG>.gguf` (the DeepSeek Coder's shard 6) and
# `ngram/<model>-ngram-<TAG>.gguf` (the Qwen4 GSQ-RCO uploads). The same
# vocabulary as lib/curation.mjs's TABLE_RE, which decides WHICH build serves.
TABLE_RE = re.compile(r"(?:engram|n-?gram)[-_](.+)\.gguf$", re.IGNORECASE)


def repo_manifest(repo):
    """The committed repo manifest: name -> (oid, size). Absent is an error —
    a curated file without facts cannot be validated or sized."""
    path = MANIFESTS / (repo.replace("/", "--") + ".json")
    try:
        text = path.read_text()
    except FileNotFoundError:
        raise SystemExit(
            f"curated manifest for {repo} has no committed repo manifest ({path.name}); "
            "run uv run llm-local-inference/10-fetch-hf-manifests.py"
        ) from None
    data = json.loads(text)
    return {f["path"]: (f.get("oid"), f.get("size") or 0) for f in data["files"]}


def curated():
    """Every curated manifest, repo-sorted, as the provisioning plan.

    The dir is LISTED, not globbed: a glob over a path that is gone yields the
    empty list, which is indistinguishable from "every manifest was pruned" and
    would provision nothing while reporting success (docs/d228).
    """
    try:
        names = sorted(os.listdir(CURATED))
    except FileNotFoundError:
        raise SystemExit(
            f"{CURATED} is missing — generate it first: "
            "./node-run.sh llm-local-inference/30-curate.mjs"
        ) from None
    return [json.loads((CURATED / name).read_text()) for name in names if name.endswith(".json")]


def hub_cache():
    """The root this run provisions: the same override chain run.py binds.

    Read from HF_HUB_CACHE only — HF_HOME/hub is the same variable spelled
    twice, and a checksum or bind aimed at a different root would provision a
    tree nothing serves (docs/d207).
    """
    home = os.environ.get("HF_HOME") or os.path.join(
        os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), "huggingface"
    )
    return Path(os.environ.get("HF_HUB_CACHE") or os.path.join(home, "hub"))


def stored(root, oid):
    """Whether the blob is already in the content-addressed store."""
    return (root / "blobs" / oid[:2] / oid).is_file() or (root / "blobs" / oid).is_file()


def preflight(root, records):
    """Refuse BEFORE the first byte when the missing set cannot fit.

    The cache is content-addressed, so the bytes still to fetch are the files
    whose oid is absent from the store — not the curated total, which stays
    large while most of it is already cached. This is the guard the naive
    whole-repo pull lacked: it took a 3.7T filesystem to 100% (docs/d212).
    """
    missing = 0
    for rec in records:
        shipped = repo_manifest(rec["repo"])
        for f in rec["files"]:
            oid, size = shipped[f]
            if not oid or not stored(root, oid):
                missing += size
    stat = os.statvfs(root if root.is_dir() else root.parent)
    available = stat.f_bavail * stat.f_frsize
    log.info(
        "provisioning plan",
        root=str(root),
        missingGib=round(missing / GIB, 2),
        availableGib=round(available / GIB, 2),
        marginGib=round(MARGIN / GIB, 2),
    )
    if missing + MARGIN > available:
        log.error(
            "refusing to provision: the missing bytes exceed the free space",
            root=str(root),
            missingGib=round(missing / GIB, 2),
            availableGib=round(available / GIB, 2),
            hint="point HF_HUB_CACHE at a root with room, or curate a smaller set",
        )
        return False
    return True


def served_files():
    """repo -> the GGUF files its entries serve, from 07-model-entries.json."""
    served = {}
    for m in json.loads(ENTRIES.read_text())["models"]:
        served.setdefault(m["hf-repo"].split(":")[0], set()).add(m["model"])
    return served


def weight_shards(repo, filename):
    """The files holding this model's WEIGHTS, in serving order.

    One trailing shard is sometimes published under another name: the DeepSeek
    Coder uploads shard 6 of 6 as `<model>-Engram-IQ4_NL.gguf`, and the Qwen4
    GSQ-RCO uploads ship shard 2 of every quant as
    `ngram/<model>-ngram-<TAG>.gguf`, sometimes in two builds. lib/curation.mjs's
    entryShards applies the same fallback to the serving argv — this is its
    second home because it is a second language, like SHARD_RE's three — and the
    committed manifest is what proves it, so a trailing shard that simply
    vanished is still reported.

    The substitute never enters the group: a lookup table is read from storage,
    not a resident weight, and the `params` this artifact carries sizes VRAM and
    RAM (docs/d276). Its rows cost disk, not the card. WHICH build serves is
    entryShards' decision, so this reports every published table instead of
    duplicating that precedence.
    """
    declared = gguf_header.shard_group(filename)
    if len(declared) < 2:
        return declared
    shipped = repo_manifest(repo)
    absent = [path for path in declared if path not in shipped]
    if not absent:
        return declared
    tables = [
        path
        for path in shipped
        if path.endswith(".gguf") and TABLE_RE.search(os.path.basename(path))
    ]
    if absent != [declared[-1]] or not tables:
        return declared
    log.info(
        "trailing shard is published as the repo's lookup table — served, not counted",
        repo=repo,
        missing=absent[0],
        tables=tables,
    )
    return declared[:-1]


def build_facts():
    """Header facts keyed by repo; a repo whose served files disagree drops to a
    per-file map. Files missing from the cache are left out and REPORTED — the
    artifact is then incomplete, never silently short. The group is the model's
    weight shards (see weight_shards), and a shard that holds no tensor adds zero
    rather than voiding the count."""
    facts, missing = {}, []
    for repo, filenames in sorted(served_files().items()):
        per_file = {}
        for filename in sorted(filenames):
            # A split model's count is the sum over its shards: llama.cpp splits by
            # tensor, so shard 1 alone holds a slice of the weights (lib/gguf_header.py
            # shard_group). A missing shard leaves the count out rather than short.
            group = weight_shards(repo, filename)
            headers = {}
            for shard in group:
                path = gguf_header.cached_file(repo, shard)
                got = gguf_header.header_facts(path) if path else None
                if got is None:
                    missing.append((repo, shard))
                    continue
                headers[shard] = got
            # The model's metadata lives in the group's FIRST shard alone; every
            # later shard is data-only and states just its slice of the count
            # (see gguf_header.header_facts), so reading arch from a later one is
            # not a fallback — a group without its first shard states nothing.
            head = headers.get(group[0])
            if head is None or "arch" not in head:
                continue
            fact = {"arch": head["arch"], "ctx-native": head["ctx-native"]}
            if len(headers) == len(group):
                # A readable shard that states no tensor is the small-first-shard
                # layout (the DeepSeek Coder's shard 1): it holds no weight, so it
                # adds zero. `len(headers) == len(group)` vouches for completeness,
                # not a per-shard count.
                params = sum(h.get("params", 0) for h in headers.values())
                # A zero is not a count: it would read downstream as "no
                # parameters" instead of "not measured" (docs/d170).
                if params:
                    fact["params"] = params
            per_file[filename] = fact
        if not per_file:
            continue
        uniform = len({(v["arch"], v["ctx-native"]) for v in per_file.values()}) == 1
        facts[repo] = next(iter(per_file.values())) if uniform else {"files": per_file}
    return facts, missing


def record_facts():
    """Write lib/gguf-facts.json: pruned to the served set, normalized (sorted
    keys, ints, no timestamp) so a refresh rewrites the same bytes and the diff
    shows only facts that MOVED (docs/d197; the write contract is d050)."""
    facts, missing = build_facts()
    FACTS.write_text(json.dumps(facts, indent="\t", sort_keys=True) + "\n")
    log.info("gguf facts written", path=str(FACTS), repos=len(facts), missing=len(missing))
    for repo, filename in missing:
        log.warn(
            "served file has no readable header — provision it, then rerun",
            repo=repo,
            file=filename,
        )
    return 1 if missing else 0


def main():
    # A tool with no flags must FAIL on arguments: argv is not a comment field,
    # and a stray "--help" running a full provision is how a 115 GiB download
    # landed on a nearly full root (docs/d212).
    if len(sys.argv) > 1:
        print(
            "usage: 40-provision-models.py   # provisions every curated manifest; takes no arguments",
            file=sys.stderr,
        )
        return 64

    records = curated()
    root = hub_cache()
    if not preflight(root, records):
        return 1
    # The facts are the provision's postcondition: the plan is in the cache, and
    # the committed artifact describes those exact bytes (docs/d254). Reading them
    # back HERE is why no separate step exists — and why the number band has no
    # hole between provisioning and verification.
    return provision(records) or record_facts()


def provision(records):

    failures = 0
    file_bytes = 0
    blobs = {}  # oid -> size, the cache's unit of account
    for rec in records:
        repo = rec["repo"]
        shipped = repo_manifest(repo)
        wanted = list(rec["files"])
        optional = list(rec.get("optional", []))

        missing_facts = [f for f in wanted + optional if f not in shipped]
        for f in missing_facts:
            failures += 1
            log.error(
                "curated file is not in the repo manifest",
                repo=repo,
                file=f,
                hint="the curated set is stale — re-run 30-curate.mjs",
            )
        if missing_facts:
            continue

        for f in wanted:
            oid, size = shipped[f]
            blobs[oid] = size
            file_bytes += size

        try:
            folder = snapshot_download(
                repo, revision=REVISION, allow_patterns=wanted + optional
            )
        except Exception as e:  # noqa: BLE001 — per-repo failure logged; the run continues
            failures += len(wanted)
            log.error("download failed", repo=repo, files=len(wanted), error=e)
            continue

        missing = [f for f in wanted if not (Path(folder) / f).is_file()]
        for f in missing:
            failures += 1
            log.error(
                "planned file did not land",
                repo=repo,
                file=f,
                hint="upstream moved — re-run 10-fetch-hf-manifests.py, then 30-curate.mjs",
            )
        log.info(
            "repo ensured",
            repo=repo,
            entries=len(rec["entries"]),
            files=len(wanted) - len(missing),
            gib=round(rec["bytes"] / GIB, 2),
        )

    log.info(
        "done",
        repos=len(records),
        fileGib=round(file_bytes / GIB, 2),
        uniqueGib=round(sum(blobs.values()) / GIB, 2),
        sharedGib=round((file_bytes - sum(blobs.values())) / GIB, 2),
        failures=failures,
    )
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

