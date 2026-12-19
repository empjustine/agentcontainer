#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "opentelemetry-api>=1.30",
#     "opentelemetry-sdk>=1.30",
#     "opentelemetry-exporter-otlp-proto-grpc>=1.30",
# ]
# ///
"""run_all.py — the cache pipeline, in the order its filenames state.

The numbered files ARE the order (docs/d213, d254): this driver reads them
instead of restating the sequence, so its prose cannot disagree with its run. It
did, and the pipeline curated from yesterday's repo manifests for as long as it
did. A number that is neither automatic nor exempt stops the driver, so adding a
step forces that decision instead of inheriting "yes" or "silently skipped".

Automatic: 10-fetch-hf-manifests.py, 30-curate.mjs, 40-provision-models.py,
80-generate-config.mjs.
Exempt: 20-propose-entries.mjs (the promotion is a human's decision),
50-verify-cache.py (checksum verification reads the whole cache; a separate
operator command, not every run's common path),
60-audit-snapshots.py (reports nonzero by design when anything is prunable),
70-prune-cache.py (destructive: the operator asks for it).

`upkeep.py` follows the chain as a side task: d213 keeps it out of the numbering
for exactly that reason.

A host-side extra step follows the chain when the sibling unit is present:
`llm-local-bench/roofline/extract.mjs` records the per-layer and expert bytes the
roofline estimator reads, from the same rendered layer and hub cache (docs/d113
keeps the collector in the unit that consumes it; this driver only invokes it).

Every step is idempotent, so a rerun is the recovery path — there is no
subset/step argument (a mode would be a flag in disguise, docs/d212). Exit code
is the failing step's own code.

Secrets (HF_TOKEN) arrive as plain environment through the explicit chain:
./vault/environment.sh uv run llm-local-inference/run_all.py. Nothing is fatal on a
missing token: gated repos log a warning and the sweep continues.

Usage: uv run llm-local-inference/run_all.py
"""

# Structured logging (JSON lines on stderr; see lib/log.py) — stdout stays
# reserved for machine-consumed output.
import pathlib as _pl
import re
import subprocess
import sys

sys.path.insert(0, str(_pl.Path(__file__).resolve().parent / "lib"))
import log
import otel

log.set_tool("llm-local-inference/run-all")
log.set_stream(sys.stderr)

HERE = _pl.Path(__file__).resolve().parent
REPO_ROOT = HERE.parent

# The numbers this driver runs, and the ones it refuses to run for a stated
# reason. A number in neither table stops the run (see main).
RUN = ("10", "30", "40", "80")
SKIP = {
    "20": "the promotion decision is a human's",
    "50": "checksum verification reads the whole cache; run it separately",
    "60": "reports nonzero by design when anything is prunable",
    "70": "destructive: the operator asks for it",
}


def die(code, message, **fields):
    log.error(message, **fields)
    raise SystemExit(code)


def run(label, argv):
    log.info("step start", step=label)
    with otel.span(label, step=label):
        completed = subprocess.run(argv, cwd=HERE, check=False)
        if completed.returncode != 0:
            die(completed.returncode, "step failed", step=label)


def numbered():
    """number -> filename: the step files at the top level, as the folder states them."""
    found = {}
    for path in sorted(HERE.iterdir()):
        if not path.is_file():
            continue
        match = re.match(r"(\d\d)-.+\.(?:py|mjs)$", path.name)
        if match:
            found[match.group(1)] = path.name
    return found


def argv_for(name):
    """The interpreter a step's extension asks for; generation shares build.mjs's probes (d041).

    The script path is ABSOLUTE because run() sets cwd to this folder: a
    repo-relative "llm-local-inference/<name>" resolved against that cwd and
    asked node for llm-local-inference/llm-local-inference/<name>, so no .mjs
    step ever started.
    """
    script = str(HERE / name)
    if name.endswith(".mjs"):
        return [str(REPO_ROOT / "node-run.sh"), script]
    return ["uv", "run", "--quiet", "--script", script]


def _main() -> int:
    # No arguments: a pipeline with selectable steps is a dispatcher with
    # implicit modes; every step is idempotent, so the whole run is the command.
    if len(sys.argv) > 1:
        print("usage: run_all.py   # runs every step; takes no arguments", file=sys.stderr)
        return 64

    found = numbered()
    unclassified = sorted(set(found) - set(RUN) - set(SKIP))
    if unclassified:
        die(
            94,
            "a numbered step is neither automatic nor exempt — classify it in run_all.py",
            steps=unclassified,
        )
    absent = sorted(set(RUN) - set(found))
    if absent:
        die(94, "a declared automatic step is missing from this folder", steps=absent)

    for number in sorted(found):
        if number in SKIP:
            log.info("step skipped", step=found[number], why=SKIP[number])
            continue
        run(found[number], argv_for(found[number]))

    # Host-side extra step: the roofline collector reads config.d/ (just rendered)
    # and the same hub cache, and writes its own unit artifact. It lives beside
    # this unit, not inside it (d113), so a standalone copy skips it instead of
    # failing; invoking another unit's host-side entry is a subprocess, like
    # node-run.sh itself.
    roofline = REPO_ROOT / "llm-local-bench" / "roofline" / "extract.mjs"
    if roofline.is_file():
        run(str(roofline), [str(REPO_ROOT / "node-run.sh"), str(roofline)])
    else:
        log.info(
            "step skipped",
            step="llm-local-bench/roofline/extract.mjs",
            why="the sibling unit is not beside this one",
        )

    # The side task: not part of the chain, so d213 leaves it unnumbered.
    run("upkeep.py", ["uv", "run", "--quiet", "--script", str(HERE / "upkeep.py")])
    log.info("all done")
    return 0


def main() -> int:
    otel.init_otel("llm-local-inference/run-all")
    otel.install_log_bridge()
    try:
        return _main()
    finally:
        otel.shutdown_otel()


if __name__ == "__main__":
    raise SystemExit(main())
