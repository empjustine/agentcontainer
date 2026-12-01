#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["gguf"]
# ///
"""gguf_context_length.py — print the header scalars of one or more GGUFs.

The read-only preview: `general.architecture`, `general.name` and
`<arch>.context_length`, memory-mapped, with no weights loaded. This is what a
promotion reads to judge a model before it is served, and `--repo` resolves the
file from the host cache.

WHY it does not write `lib/gguf-facts.json` any more (docs/d254): the artifact is
recorded by `40-provision-models.py`, from the bytes that step just provisioned.
A fact can only be written by a step that also made sure the file is there, so
the ordering is structural instead of a runbook instruction.

Usage:
    uv run llm-local-inference/gguf_context_length.py PATH [PATH ...]
    uv run llm-local-inference/gguf_context_length.py --repo unsloth/Qwen3.8-27B-GGUF
"""
import argparse
import glob
import os

# Structured logging (JSON lines on stderr; see lib/log.py) — stdout stays
# reserved for machine-consumed output.
import pathlib as _pl
import sys

sys.path.insert(0, str(_pl.Path(__file__).resolve().parent / "lib"))
import dep_log
import gguf_header
import log

log.set_tool("llm-local-inference/gguf-context-length")
# This script prints its payload (table/list/report) on stdout — logs go to
# stderr so the two never interleave (docs/d045).
log.set_stream(sys.stderr)
dep_log.install()


def first_cached(repo):
    """The first cached GGUF of a repo — the preview's own resolution, because it
    asks "what is in the cache", not "which file does this entry serve"."""
    pat = os.path.join(
        gguf_header.cache_root(),
        "models--" + repo.replace("/", "--"),
        "snapshots",
        "*",
        "*.gguf",
    )
    hits = sorted(glob.glob(pat))
    return hits[0] if hits else None


def show(path):
    try:
        arch, name, ctx = gguf_header.read_header(path)
    except Exception as e:  # noqa: BLE001 — unreadable headers are skipped with a note; that IS the scan
        print(f"FILE: {path}\n   (skipped: not a readable GGUF header: {e})\n")
        return
    print(f"FILE: {path}")
    print(f"   general.architecture = {arch}")
    print(f"   general.name         = {name}")
    if arch:
        print(f"   {arch}.context_length = {ctx}")
    print()


def main():
    ap = argparse.ArgumentParser(description="Read a GGUF header's context_length")
    ap.add_argument("paths", nargs="*", help="GGUF file path(s) / glob(s)")
    ap.add_argument("--repo", help="resolve first cached GGUF for org/repo")
    a = ap.parse_args()

    files = list(a.paths)
    if a.repo:
        p = first_cached(a.repo)
        if not p:
            log.warn("no cached GGUF found", repo=a.repo)
            sys.exit(2)
        files.append(p)

    if not files:
        ap.print_help()
        sys.exit(1)

    for pat in files:
        hits = glob.glob(pat)
        if not hits:
            log.warn("no match for pattern", pattern=pat)
            continue
        show(hits[0])  # first shard carries the header; later shards are data-only


if __name__ == "__main__":
    main()
