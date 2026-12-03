---
id: d282
type: module-design
status: active
title: "d282 — a generator's output stays out of git: coding-agent ships no committed layer, models.json or opencode overlay"
parent: coding-agent
depends-on: [coding-agent]
references: [d050, d065, d070, d072, d108, d190, d191, d227, d228, d254, d273]
tags: ["generators", "artifacts", "git", "review", "opencode", "models.json"]
---

# d282 — a generator's output stays out of git

## Status

Implemented and verified by the offline gates (`./lint.sh`, `./test.sh`, the
unit's `node --test`). The generators' first live run on a container host is
the one check this pass could not make; that run is the remaining verification,
not an open decision.

## Problem

`coding-agent/` committed nine files its own generators write: seven
`model-*.json` layers, the merged `models.json` and `opencode.jsonc`. Three
costs came with them, and none was worth what the copy bought.

- **The copy was a stale second opinion.** A host installed the file it
  generated; the repo kept another file that claimed to be the same thing and
  was refreshed only by whoever ran the generator last. Nothing compared the
  two, so a review read a snapshot that could be months behind the host it
  described.
- **The seed kept retired providers alive.** `generate.mjs` seeded each run's
  layer dir from the committed layers "so a layer the generator writes nothing
  for still merges the set the reviewed snapshot describes". Every layer is
  written on every run (a failed stage aborts the run, and a resolved-empty
  lineup is written as `{}` on purpose), so the seed contributed exactly one
  thing: a provider deleted from the fact table kept its row, because the run
  merged the committed file it had copied in.
- **A generated JSON diff is not a review.** Nine files of two-space-indented
  provider rows made every regeneration a large, mechanical diff in which the
  one line that mattered was invisible.

## Decision

The unit generates into a per-run output dir (d072) and installs to the host
dir the launcher uses. Nothing is copied back:

- the six pi layers and `models.json` live in `$RUN_DIR/<run>` for the length
  of one generation and are then removed with the run dir;
- `generate-opencode.mjs` takes its output path as a required argument (a
  default beside the sources would recreate the very file this record retires)
  and installs that file to `$OPENCODE_CONFIG_DIR`;
- `generate.mjs` no longer seeds the layer dir, so the layers it merges are
  exactly the ones this run wrote;
- `biome.jsonc` drops the three exclusions that existed to skip the generated
  files: with no committed output, a `coding-agent/models.json` would be
  hand-written and the gate should see it.

The claim this makes true is d273's headline — no unit ships a generated
artifact. `coding-agent` was the last exception and the only one whose output
is host state rather than repository content.

## What replaced the guards

- `tests/committed-manifests.test.mjs` (d050's canonicity guard) is deleted with
  its subject. Canonical serialization keeps its own coverage in
  `tests/canonical-json.test.mjs`, and `writeJsonArtifact` is still the single
  write path.
- `tests/artifact-urls.test.mjs` keeps the detector's regression set and loses
  the loop over the nine files. `check-canonical-artifacts.mjs` remains usable
  on any file an operator names (`node check-canonical-artifacts.mjs <file>`);
  it was never a launch gate (d227), so no behaviour changes there.
- `tests/pi-cost.test.mjs` keeps the cost-block rules at the projection
  (`piCost`/`piModel`) and loses the scan over the committed artifacts. The
  scan asserted a property of files that no longer exist; asserting it again
  would need a live generation, which is the host's job, not the gate's.

## Consequences

- A provider removed from the fact table disappears on the next generation.
  Before, it survived through the seed (see **Problem**).
- The record of what a host runs is the host's own file. A maintainer who wants
  to see a generation's output reads it there, or regenerates — the repository
  no longer answers that question, and pretending otherwise was the drift.
- d050's committed-manifest canonicity half is superseded for this unit;
  determinism itself stands and is what `canonical-json.mjs` implements.
- d065's "unlike pi's committed snapshot, the opencode config refreshes on
  every host" loses its contrast: both are now only what the host installed.
- A future unit that ships a generated artifact is now a deliberate exception
  that must name this record, not the default it inherits.

## Alternatives rejected

**Keep committing `models.json` only, for review.** It is the one file whose
diff reads as a provider list, and the drift it causes is the same drift: a
maintainer reviews rows the host may not run, because the host's capabilities
decide what its own generation emits. The honest review surface for a
capability-gated generation is the fact table and the generator, both of which
are source.

**A `--check` drift gate against the working tree.** It would need the network
and a working tailnet (the same reason d122 keeps `coding-agent` out of the
freshness sweep), and it would compare a host-specific artifact against a
repository-wide file — a comparison only one host can pass.
