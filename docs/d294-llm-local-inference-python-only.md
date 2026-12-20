---
id: d294
type: module-design
status: active
title: "d294 — llm-local-inference is Python-only: the deferred generator and build pass lands"
parent: llm-local-inference
depends-on: [d170, d212, d254, d276, d280, d292]
references: [d045, d050, d113, d151, d225, d279]
tags: [llm-local-inference, python, migration, generator, build]
---

# d294 — llm-local-inference is Python-only

d170 made Python the stack's language and deferred the generator and build
pass. d212 kept the Node generator family and rejected a Python port while the
curated artifact was the live boundary. This record closes that deferral: the
remaining JavaScript tools in `llm-local-inference/` move to Python, and the unit
carries no JavaScript entry points, libraries or tests.

## Status

Active. The port replaces `20-propose-entries.mjs`, `30-curate.mjs`,
`80-generate-config.mjs` and `build.mjs` with Python scripts, ports the shared
rules into `lib/*.py` modules, and moves the unit's tests to the repo's Python
test leg. The language rule in d212 and the deferred pass in d170 are amended
here; every other decision in those records stays in force.

## Problem

The unit was split across two runtimes for a boundary that had already moved.
After the curation/rendering split (d254), the remaining JavaScript was:

- the three numbered entry points `20`, `30` and `80`;
- the unit build entry `build.mjs`;
- the shared rules in `lib/curation.mjs`, `lib/model-entries.mjs`,
  `lib/reasoning.mjs`, `lib/artifact.mjs`, `lib/canonical-json.mjs`,
  `lib/failure.mjs`, `lib/host-capabilities.mjs` and `lib/log.mjs`;
- the JS test suites.

Every neighbouring tool was already Python. Keeping the generator in Node meant
the same GGUF vocabulary lived in Python and JavaScript, `log.mjs` had to stay
beside `log.py` for output parity, and a Python port of the d212 boundary would
still have to preserve two deterministic-artifact writers and two copies of the
host endpoint gate.

## Decision

### Python owns the whole unit

The unit's entry points, library modules and tests are Python. The four JS entry
points become:

- `20-propose-entries.py`
- `30-curate.py`
- `80-generate-config.py`
- `build.py`

Their contracts do not change: the numbered order, no-argument exit 64, stdout
versus stderr streams, the `deps.endpoint` port for `80`, the hub-visibility
exit 95, the endpoint gate exit 94 and the build entry's endpoint gate all stay
as the records named above define them.

### The shared rules move once, into Python

`lib/curation.py` owns the display thresholds, projector and shard resolution,
GGUF-fact lookup and parameter estimate; `lib/model_entries.py` owns the
filename, shard, quant and sidecar vocabulary; `lib/reasoning.py` owns the
per-family wire facts; `lib/artifact.py` and `lib/canonical_json.py` own the
atomic and canonical write contracts; `lib/failure.py` owns the exit-code
carrying failure; `lib/host_capabilities.py` owns the endpoint probes shared by
`build.py` and `80-generate-config.py`.

The Python rule files are the single home for that vocabulary. The rules in
`_serving_set.py`, `_hf_cache.py`, `gguf_header.py` and
`10-fetch-hf-manifests.py` that previously said they mirrored the JS modules now
name their Python siblings, so the same folder no longer carries a
cross-language mirror.

### The language and port clauses of the earlier records are amended

d212's “Language follows age, not taste” bullet and its rejected “A Python port
of `generate.mjs`” alternative do not survive. The reason that rejection gave —
that porting would split capability probes and create a second deterministic
writer — was a consequence of porting only the generator. Porting the unit's
build entry and shared libraries together dissolves it. The rest of d212
(closed scope, curated manifests, one tool per job, blob accounting) stands.

d170's Decision 7 deferred “the generator and build pass”; that deferral is
closed by this record. Its “new and rewritten stack code is Python” rule is now
the unit-wide rule rather than a forward-looking statement.

### Repository gates and docs name the Python files

The lint and test sweeps must discover the Python suites: `unit.sh` and
`test.sh` gain a `*_test.py` leg (colocated by d297), and the existing shell/Python suites
stay until their coverage is folded. `knip.jsonc`, `biome.jsonc`, `run_all.py`,
the living architecture docs and the manifest-refresh runbook name the `.py`
paths. `run_all.py` drops its `.mjs` numbered-step branch, and the roofline
tooling is folded into `llm-local-inference/roofline/` as Python (its collector is
`extract.py`), so this unit's numbered and roofline steps are `.py`. The journey
bench in `llm-local-bench/` is ported under d296.

## Consequences

- The unit needs no Node runtime on an inference host: operators run `uv run`
  for the numbered steps and `build.py`, and `node-run.sh` is not part of its
  invocation path.
- The artifact bytes, log records and emitted config stay byte-for-byte
  equivalent; the port's tests pin the committed catalog and curated plans as
  before.
- The Python test leg becomes part of the repo sweep, so a future Python test in
  any unit is not silently invisible.
- Other units keep their Node build/generate entries; the per-unit build rule
  in d113 still names `build.mjs` for those units, while this Python-only unit's
  entry is `build.py`.

## Alternatives rejected

**Keep `build.mjs` and port only the generator.** That preserves the shared
host-capability split this record removes, and leaves an inference host needing
Node for one image pull.

**Rewrite the curation rules from scratch in Python without parity checks.**
The curated manifests and generated layers are committed artifacts pinned by
the test suites; a clean-room rewrite would hide drift behind a regenerated
diff. The port keeps the old implementation until byte parity is proven, then
deletes it.

**Add a second Python test runner beside the existing globs.** A test file the
sweep cannot see is a blind spot with a green gate; Python discovery belongs in
`unit.sh` and `test.sh`, not in a private helper.
