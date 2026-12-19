---
id: d296
type: module-design
status: active
title: "d296 — llm-local-bench is Python-only, and its roofline moved to llm-local-inference"
parent: llm-local-bench
depends-on: [d201, d294]
references: [d113, d045, d151]
tags: ["llm-local-bench", "python", "migration", "roofline"]
---

# d296 — llm-local-bench is Python-only

The journey bench and its scorer are Python now. The roofline calculator that
lived beside them in the same folder was folded into `llm-local-inference/`
under d294, where the GGUF rules and the serving host live; `llm-local-bench/`
keeps only the bench that d201 describes.

## Status

Active. `episode.py`, `score.py` and `bench.py` replace the `.mjs` files and
their Node test suites; `test_episode.py`, `test_score.py` and `test_bench.py`
run under the repo's Python test leg. The roofline facts, estimator, report and
snapshots live at `llm-local-inference/roofline/` as `extract.py`,
`estimate.py` and `report.py`.

## Decision

- **The bench is pure Python.** The generated scene keeps its benchmark content
  verbatim (the sample repository's `pipeline.mjs`/`test.mjs` strings are data,
  not tooling); generation, scoring, the journal runner and the repair pass are
  Python. The line protocol, shell-command launch, detached process-group kill
  and per-step deadline contract stay as d201 states them.
- **The roofline belongs to the inference unit.** Its only host input is the
  model cache llm-local-inference provisions, and its rules are the GGUF
  shard/lookup-table rules that unit owns. Folding removes the cross-unit
  `extract.mjs` invocation from `run_all.py`; the collector is local
  `roofline/extract.py`, and `estimate.py`/`report.py` keep their table,
  NDJSON and CSV contracts.
- **The Python test leg discovers both.** `unit.sh` and `test.sh` already carry
  the `*/tests/test_*.py` glob; the moved roofline suite at
  `llm-local-inference/roofline/tests/` matches the two-depth glob.

## Consequences

- `llm-local-bench/` carries no Node runtime path, no package manifest and no
  shell test; its README commands are `uv run`.
- `llm-local-inference/roofline/` is part of the inference unit's copy surface:
  its facts artifact, estimator, report and tests travel with the unit.
- The decision record `d294` owns the inference-unit Python conversion; this
  record owns the bench conversion and the roofline move.
