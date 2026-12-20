---
id: d297
type: architecture-design
status: active
title: "d297 — tests sit beside their subject, named for their language"
parent: architecture
depends-on: [d113, d279, d294, d296]
references: [d113, d138, d279, d294, d296, d295]
tags: ["tests", "layout", "copy-unit", "gates"]
---

# d297 — colocated tests

Tests are no longer collected in a separate `<unit>/tests/` folder. Each test
lives beside the code it exercises, with a language-idiomatic suffix:
`*.test.mjs` for Node, `*_test.py` for Python, and `*.test.sh` for shell. The
sweeps discover those names recursively under the repo root, pruning
tool-owned directories. This removes the `parent.parent` path climb the
Python tests needed and aligns Python with Go's existing in-package
`*_test.go` convention.

## Decision

- **Placement.** A test sits in the folder of its subject: a unit test at the
  unit root, a nested copy-unit test inside that nested folder, a roofline test
  under `llm-local-inference/roofline/`. There is no `tests/` directory.
- **Names.** `*.test.mjs` (Node), `*_test.py` (Python), `*.test.sh` (shell).
  Test support modules (`harness.mjs`, `fake-webext.mjs`, `slurp-contract.mjs`)
  and fixtures (`expect-run-dirs.txt`, roofline `snapshots/`) travel with the
  tests beside their unit.
- **Discovery.** `unit.sh` and `test.sh` match the three suffixes at the unit
  and nested-unit depths rather than looking in a `tests/` folder. The
  `# sweep-class: host` marker stays on the shell test's own header.
- **Imports and paths.** A colocated Node test imports its unit's modules and
  lib with `./...`; a colocated Python test derives `Path(__file__).resolve().parent`
  and adds `<unit>/lib` only when needed. No test climbs to the repo root.
- **Package scripts.** Each JS package's `test` script runs `node --test *.test.mjs`
  (plus nested patterns where a nested copy unit has tests). Package `lint`,
  `typecheck`, and `knip` scripts stay as d295 defines them.
- **Gates and overrides.** Test-file lint overrides match the colocated test
  names instead of `**/tests/**`. The retired-root-lib gate checks source and
  tests alike: a colocated test's own lib is `./lib`, while `../lib/` or a
  Python `parent.parent` climb is a finding.

## Consequences

- Copy units keep their tests inside the folder that is copied out, with no
  separate directory to carry.
- Python tests no longer need `parent.parent` to find their unit root, so the
  retired-root-lib gate passes without a test-path exemption.
- Test points in the TAP census are named by the new paths; the count is
  unchanged.
- Unit docs and the folder map name the colocated filenames rather than a
  `tests/` directory.

## Verification status

- `./unit.sh` and `./test.sh` pass with the flattened names; node package
  `test` scripts, Python suites, and shell tests all run from their units.
- `./lint.sh` package scripts and text gates report no retired-root-lib
  findings.
