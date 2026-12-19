#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["huggingface_hub>=0.23.0"]
# ///
"""HuggingFace model-cache upkeep: list, pull newer revisions, prune, verify.

Drop-in replacement for the retired llm-local-inference/upkeep.sh, using huggingface_hub
directly (no podman, no `hf` CLI, no jq). Runs the full pipeline by default:

  1. list cached model repos
  2. pull newer revisions of tracked refs (network)
  3. prune detached revisions + orphan blobs
  4. verify each model repo (fail on corrupted / missing)

The pull happens BEFORE the prune on purpose: pruning stale revisions first
could race an interrupted pull and delete the only complete revision behind a
ref (see main() below).

Env: HF_HUB_CACHE, HF_HOME, HF_TOKEN (see hf-cache-upkeep.md).
"""
import os

# Structured logging (JSON lines on stderr; see lib/log.py) — stdout stays
# reserved for machine-consumed output.
import pathlib as _pl
import sys

sys.path.insert(0, str(_pl.Path(__file__).resolve().parent / "lib"))
import dep_log
import log

log.set_tool("llm-local-inference/upkeep")
# This script prints its payload (table/list/report) on stdout — logs go to
# stderr so the two never interleave (docs/d045).
log.set_stream(sys.stderr)

from huggingface_hub import (
    HfApi,
    scan_cache_dir,
    snapshot_download,
)
from huggingface_hub.utils import disable_progress_bars

# tqdm writes to stderr, the same stream as these JSON lines (docs/d045).
disable_progress_bars()
dep_log.install()


def _cache_dir() -> str:
    home = os.environ.get("HF_HOME") or os.path.join(
        os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")),
        "huggingface",
    )
    return os.environ.get("HF_HUB_CACHE") or os.path.join(home, "hub")


def _commit(ref) -> str | None:
    # GitRefInfo carries the target commit in `.target_commit`; `.ref` is the
    # ref *path* (e.g. "refs/heads/main"), not a commit hash.
    return getattr(ref, "target_commit", None) or getattr(ref, "ref", None)


def prune(cache_info) -> None:
    """Prune detached (unreferenced) revisions and their orphan blobs (see
    hf-cache-upkeep.md for the 0.23+ GC semantics)."""
    detached = {
        rev.commit_hash
        for repo in cache_info.repos
        for rev in repo.revisions
        if not rev.refs
    }
    if not detached:
        return
    for commit in sorted(detached):
        log.info("pruning detached revision", commit=commit[:8])
    cache_info.delete_revisions(*detached).execute()


def pull_newer(cache_dir: str) -> None:
    """Download newer revisions for each tracked ref of each cached model."""
    api = HfApi()
    info = scan_cache_dir(cache_dir)
    for repo in info.repos:
        if repo.repo_type != "model":
            continue
        try:
            refs = api.list_repo_refs(repo_id=repo.repo_id, repo_type="model")
        except Exception as e:  # noqa: BLE001 — remote-ref failure skips the repo; the next sweep retries
            log.warn("cannot read remote refs; skipping", repo=repo.repo_id, error=e)
            continue
        remote = {r.name: _commit(r) for r in refs.branches}
        for name, revision in repo.refs.items():
            local_commit = revision.commit_hash
            remote_commit = remote.get(name)
            if not remote_commit or remote_commit == local_commit:
                continue
            # Refresh only the weights already in the cache (e.g. the single GGUF
            # quant an engine serves), not the whole repo at the new revision.
            # Repo-relative, not basename: nested quant subdirs are where several
            # repos file their shards, and a basename allow_pattern matches nothing.
            wanted = sorted(
                f.file_path.relative_to(revision.snapshot_path).as_posix()
                for f in revision.files
            )
            log.info("pulling newer revision", repo=repo.repo_id, ref=name,
                     local=local_commit[:8], remote=remote_commit[:8],
                     cachedFiles=len(wanted))
            try:
                snapshot_download(
                    repo.repo_id,
                    repo_type="model",
                    revision=name,
                    allow_patterns=wanted,
                )
                # GGUF repos also carry small index/metadata files the loader
                # resolves on first use; pre-fetch those too, skipping the other
                # (unused) heavy .gguf quants.
                if any(f.file_name.endswith(".gguf") for f in revision.files):
                    snapshot_download(
                        repo.repo_id,
                        repo_type="model",
                        revision=name,
                        ignore_patterns=["*.gguf"],
                    )
            except Exception as e:  # noqa: BLE001 — pull failure logged; the next sweep retries
                log.warn("pull failed", repo=repo.repo_id, error=e)


def main() -> int:
    # d215: a tool with no accepted arguments fails closed on argv, because
    # ignoring it would run the tool's full effect anyway.
    if len(sys.argv) > 1:
        print("usage: upkeep.py   # takes no arguments", file=sys.stderr)
        return 64

    cache_dir = _cache_dir()

    # 1. list model repos
    info = scan_cache_dir(cache_dir)
    for repo in info.repos:
        if repo.repo_type == "model":
            print(repo.repo_id)

    # 2. pull newer revisions of tracked refs (network) FIRST, so each ref points
    #    at a fully-downloaded revision before anything is removed. Pruning before
    #    pulling risks a race: an interrupted pull can leave a ref pointing at an
    #    incomplete revision while the only usable revision (now detached) gets
    #    deleted, leaving no reasonable revision behind.
    pull_newer(cache_dir)

    # 3. prune detached (stale) revisions + orphan blobs, now that pulls have
    #    landed and moved refs onto complete revisions.
    prune(scan_cache_dir(cache_dir))

    # 4. verify each model repo (fail on corrupted / missing)
    # scan_cache_dir reports structural problems (missing blobs, broken symlinks,
    # dangling refs) as CorruptedCacheException entries in HFCacheInfo.warnings.
    rc = 0
    info = scan_cache_dir(cache_dir)
    for repo in info.repos:
        if repo.repo_type != "model":
            continue
        log.info("repo ok", repo=repo.repo_id, files=repo.nb_files,
                 sizeOnDisk=repo.size_on_disk_str)

    for w in info.warnings:
        rc = 1
        log.error("corrupted", detail=str(w))

    for f in getattr(info, "incomplete_files", frozenset()):
        log.error("incomplete", path=f.file_path)

    return rc


if __name__ == "__main__":
    raise SystemExit(main())
