"""_serving_set.py — the cache files this unit is allowed to keep.

Shared by the two snapshot tools: 60-audit-snapshots.py reports, 70-prune-cache.py
removes. The classification lives here so the report and the deletion can never
disagree about what "declared" means (the drift class the retired scanners kept
paying for).

The serving set is the union of:
  - lib/curated/<org>--<repo>.json   what is served AND provisioned (docs/d212),
  - the model manifest rows          every declared quant, shards expanded from
                                     the committed repo manifest,
  - each curated "optional"          the split index when the repo ships one,
  - every projector a repo ships     the mmproj files of any repo in the set, so
                                     a projector is never prunable (docs/d218).

A repo 05-repos.json lists without entries is a CANDIDATE: nothing declares its
file set, so the whole repo is kept until a promotion decision lands (docs/d254).

The repo manifests under lib/hf-manifests/ are NOT part of this: they are
committed facts (kilobytes each) and never live in the HF cache, so an
incorrectly fetched GGUF outweighs the whole manifest set by orders of
magnitude. Pruning is about weights.
"""

import json
import os
import re
from pathlib import Path

HERE = Path(__file__).parent
LIB = HERE / "lib"
SPLIT_RE = re.compile(r"-\d{5}-of-\d{5}\.gguf$")
INDEX_SUFFIX = ".gguf.index.json"
# The same vocabulary lib/curation.mjs's repoMmproj uses, on purpose: one word
# for "projector" across both languages, so a file this keeps cannot be one the
# generator would never serve, or the reverse.
PROJECTOR_RE = re.compile(r"(?:^|/)mmproj-.*\.gguf$", re.IGNORECASE)


def hub_cache() -> Path:
    """The root this unit serves from: the same override chain run.py binds."""
    home = os.environ.get("HF_HOME") or os.path.join(
        os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), "huggingface"
    )
    return Path(os.environ.get("HF_HUB_CACHE") or os.path.join(home, "hub"))


def repos() -> set:
    """Every repo 05-repos.json keeps (docs/d254)."""
    declared = json.loads((HERE / "05-repos.json").read_text())
    return set(declared["repos"])


def curated() -> dict:
    """repo -> curated record written by 30-curate.mjs."""
    out = {}
    for path in sorted((LIB / "curated").glob("*.json")):
        rec = json.loads(path.read_text())
        out[rec["repo"]] = rec
    return out


def repo_manifest(repo: str):
    """repo -> {path: (oid, size)} from the committed repo manifest, or None."""
    path = LIB / "hf-manifests" / (repo.replace("/", "--") + ".json")
    try:
        text = path.read_text()
    except FileNotFoundError:
        # None is "no committed manifest for this repo", and the read's own
        # errno is what says so (docs/d228).
        return None
    data = json.loads(text)
    return {f["path"]: (f.get("oid"), f.get("size") or 0) for f in data["files"]}


def shards(repo: str, name: str) -> list:
    """Every uploaded shard of a sharded name, from that repo's manifest.

    A row names ONE shard; the siblings are facts of the repo manifest, so
    expanding through it keeps a sharded model whole instead of leaving shard 1
    beside a pruned 00002. The row's own name is de-sharded before the lookup —
    the comparison is against the group, not against the first shard, or a row
    naming `-00002-of-` would match nothing and the pruner would erase the rest.
    Mirrors lib/curation.mjs's entryShards, which 80-generate-config.mjs emits
    --shard from.
    """
    manifest = repo_manifest(repo)
    if manifest is None or not SPLIT_RE.search(name):
        return [name]
    group = SPLIT_RE.sub(".gguf", name)
    matched = [p for p in manifest if SPLIT_RE.sub(".gguf", p) == group]
    return matched or [name]


def serving_set() -> dict:
    """repo -> set(path) that must stay in the cache."""
    wanted = {}
    for repo, rec in curated().items():
        wanted.setdefault(repo, set()).update(rec["files"])
        wanted[repo].update(rec.get("optional", []))
    rows = json.loads((HERE / "07-model-entries.json").read_text())["models"]
    for row in rows:
        repo = row["hf-repo"].split(":")[0]
        keep = wanted.setdefault(repo, set())
        keep.update(shards(repo, row["model"]))
        if row.get("mmproj"):
            keep.add(row["mmproj"])
        if row.get("model-draft"):
            keep.update(shards(repo, row["model-draft"]))
    # Projectors are a REPO fact, and every one a repo in the set ships stays:
    # the BF16-over-F16 preference is curation's display choice, not a keep
    # choice, and resolving it here would be a second copy of that rule in
    # another language. They are tiny next to the re-download a curation change
    # would otherwise force, so keeping all of them costs nothing and makes
    # pruning independent of whether curation has run yet (docs/d218).
    for repo, keep in wanted.items():
        keep.update(path for path in repo_manifest(repo) or {} if PROJECTOR_RE.search(path))
    return wanted


def classify(repo: str, path: str, wanted: dict, listed: set):
    """Why a cached file is not part of the serving set, or None when it is.

    `path` is repo-relative, NOT the cache scanner's basename: curated rows and
    entries name files under quant/ngram/drafter subdirectories, so comparing a
    basename drops every nested shard from the keep set (docs/d218).

    Reasons are the audit's vocabulary and the pruner's log labels:
      unlisted            the repo has no 05-repos.json entry at all
      not-declared        a GGUF the model entries do not name
      not-gguf            not something llama.cpp can be pointed at

    A listed repo the entries do not serve is a CANDIDATE and keeps everything
    cached under it: nothing declares its file set, so any subset rule would be
    a guess (docs/d254).
    """
    if repo not in wanted:
        return None if repo in listed else "unlisted"
    if path in wanted[repo]:
        return None
    if path.endswith((".gguf", INDEX_SUFFIX)):
        return "not-declared"
    return "not-gguf"


def cached_files(root: Path) -> list:
    """(repo, repo-relative path, CachedFileInfo) for every cached file.

    scan_cache_dir owns the layout (shared content-addressed store, per-repo
    blob entries, refs). Hand-walking snapshots would re-implement it and get
    refcounts wrong, which is how a cache loses a blob another repo still uses.
    The relative path is derived from snapshot_path because CachedFileInfo
    carries only the basename (docs/d218).
    """
    from huggingface_hub import scan_cache_dir

    info = scan_cache_dir(str(root))
    return [
        (
            repo.repo_id,
            cached_file.file_path.relative_to(revision.snapshot_path).as_posix(),
            cached_file,
        )
        for repo in info.repos
        if repo.repo_type == "model"
        for revision in repo.revisions
        for cached_file in revision.files
    ]

