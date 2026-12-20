---
id: d113
type: architecture-design
status: active
title: "d113 — retire the shared lib/ and the root orchestrators: a folder is a copy unit"
parent: architecture
depends-on: [d024, d039, d041, d082, d083, d086, d101, d102, d107, d108]
references: [d025, d032, d042, d050, d087]
tags: [architecture, copy-unit, lib, builders, generators, tests]
---

# d113 — retire the shared lib/ and the root orchestrators

> **Amended by d297.** Tests are colocated beside their subject as
> `*.test.mjs`, `*_test.py` or `*.test.sh`; the `<unit>/tests/` folder is gone.

## Problem

> Narrowed by [d138](d138-sh-interpreter-trampolines.md): the interpreter
> runners (`node-run.sh`, `npm-run.sh`, `node-run.ps1`) are one copy each at
> the repo root, executed by every unit's shim. Copy-unit applies to a unit's
> _code_; a pin is a single fact, not a per-folder artifact.

The tree was organised as **`folder + ../lib`**: a unit's folder carried its
own code, and everything it shared — loggers, the artifact standard, the
workload API, the provider fact tables, `node-run.sh`, the model manifest —
was read out of the repo-level `lib/` by relative path. That was coherent
while `lib/` had five-plus consumers and while one root `build.sh`/`generate.sh`
sequenced every unit's work.

Both premises expired:

- `lib/`'s consumer set collapsed. `docs/d039` folded the single-consumer node
  modules back into `coding-agent/`, `docs/d101`/`docs/d102` moved the proxy's
  fact table into the estige unit's own Go-readable JSON, and `docs/d108`
  deleted the allowlist edge and its generator outright — which deleted the
  proxy's only fact-table consumer, leaving the table shared with nobody.
  What remained "shared" were modules read by two or three folders that
  happened to need slightly different rows of the same table (`lib/fact-table.mjs`,
  `docs/d086`, has one consumer and belongs to it).
- `estige/` is becoming its own repository (`docs/d082`). A folder that must be
  copyable out whole cannot depend on a parent directory one level up, and
  `git filter-repo` cannot carry `../lib` with it.

The deeper problem was the copy unit itself. `folder + ../lib` meant the unit
of reuse was _the repository_: you could not take `coding-agent/` anywhere,
`lib/` could not be pruned because every row had some consumer, and the fact
table forced every unit to ship every provider's credentials vocabulary even
where it served one provider. The root `build.mjs`/`generate.mjs` compounded
it — they were the only entrypoints, so a folder alone had no way to build or
regenerate itself (`docs/d083` had already re-added per-unit `build.sh` shims
as a workaround).

## Decision

### A folder is a copy unit

The copy unit is **one folder, alone**. Each unit carries its own `lib/` — a
hand copy of the modules and fact tables it actually uses — and nothing outside
the folder is implied by it. `lib/` at the repo root is deleted.

- **Hand copies, ownership transfer.** A copy is not a vendored dependency and
  there is no sync step, no `lib/` hash gate, and no "update all copies" tool.
  Each unit owns its copy outright: it may rename a function, prune a branch,
  or pin a different default without touching its siblings. Divergence between
  copies is ownership, not drift.
- **Inline first; re-split only on proven repetition.** A unit's `lib/` is a
  staging post, not the destination. The destination is the module having no
  `lib/` at all where it can: the code a unit actually uses lives in that
  unit's own sources, so the folder is standalone in the strongest sense — it
  keeps working when copied out whole, which is the whole point of the copy
  unit (and the reason a unit that is heading for its own repository benefits
  most). A shared module is then created the other way round: only once the
  unit uses it _many_ times, or several units genuinely need the same
  behaviour, is it extracted into a real library with a real public surface —
  one that would make sense to a reader who has never heard of this repo.
  `estige/lib/log.mjs` is the worked example: its one consumer needed four
  functions, so they were inlined into `build.mjs` and the copy was deleted
  rather than pruned to a smaller copy.

  WHY the direction matters: a copy that exists "because it was convenient in
  the overall project" ages into a copy nobody dares change, and it drags the
  parent tree's concerns into a unit meant to stand alone. Inlining costs a few
  duplicated lines today and buys a unit that has no library at all until it
  has earned one. The trigger to re-split is repetition inside the unit or a
  second genuine consumer — never tidiness, and never "the other units have a
  `lib/` too".

- **Pruning is the point**, not an accident of the copy. `cloud-providers.mjs`
  / `cloud-providers.json` copies carry only the rows that unit serves:
  `coding-agent/` holds the full table because it is the reference vocabulary
  `docs/d032` writes its checklist against,
  each `pi-*` extension holds exactly the one row it pins, and
  `llm-local-inference/` carries no `cloud-providers.*` at all — it serves no
  cloud provider. `estige/` carries none either: with `docs/d108`, the
  allowlist edge is gone, so the unit that was the table's second consumer
  serves no provider route and reads no provider row.
- **Tests travel with their subject.** Each `colocated beside the unit code` exercises that
  unit's code and runs standalone from the folder, reading only its own copy of
  whatever it needs. Nothing is left at the repo root: the one guard that first
  seemed to need it (`docs/d050`'s committed-manifest canonicity check) followed
  its manifests into `coding-agent/`, because after `docs/d108` deleted
  `estige/estige.json` every file it asserts on belonged to that single unit.

### The root keeps operator files and the QA sweep, nothing importable

The repo root is **not a unit** and no unit imports from it:

- `vault/environment.sh` stays because there is exactly one vault loader per repo —
  duplicating it would multiply the secret-handling surface.
  `vault/provision-infisical.sh`, `log.sh` and `node-run.sh` stay because the operator
  scripts and the sweep below invoke them.
- `lint.sh`, `check-types.sh`, `test.sh` and `vm-bench.sh` stay because QA is
  the maintainer's view _across_ units. The sweep is allowed to read unit files
  (it is a harness); it is not a unit's dependency, and `tests/` is documented
  as the one test directory whose subject is the whole set.

### Per-unit entrypoints only

The root `build.mjs`, `build.sh`, `generate.mjs` and `generate.sh` are deleted.
Each folder owns its entrypoints — `./estige/build.sh`,
`./coding-agent/build.sh` + `./coding-agent/generate.sh`,
`./llm-local-inference/build.sh` + `./llm-local-inference/generate.sh`, and
`./pi-*/generate.sh` — and each `build.mjs` carries the capability gates its
targets already had (`docs/d087`: the llama-swap pull needs an inference
endpoint; coding-agent's image build is ungated; estige's container targets
register only while outbound cloud networking is reachable, its native target
always). `docs/d083`'s per-unit shims become the only entrypoints rather than a
selection layer over a root builder. A unit with nothing to generate has no
`generate.sh` (`pi-opencode/`, `pi-mistral/`), and `estige/` has none since
`docs/d108` deleted `estige generate` with the allowlist.

### Consequences for the playbooks and the docs

- **`docs/d024`'s one-edit law is retired.** "Adding a provider is one row in
  one fact table" was the property `lib/` existed to buy. The price of a copy
  unit is that the same row is written into each unit that serves that
  provider; `docs/d032`'s checklist gains that step. The rows stay
  byte-comparable (same canonical serialization, `docs/d050`) so they can be
  diffed by eye.
- **Census of what moved.** The retirement was a full sweep, not a partial one:
  `estige/`, `coding-agent/`, the four `pi-*` units, `git/`,
  `llm-local-inference/` and the root all in one landing, with `lib/` deleted
  in that landing rather than kept as a compatibility shim.
- **The `local-llm/` folder folds flat** into `llm-local-inference/`, which is
  its only consumer: the HF-cache pipeline was already documented as belonging
  to the serving unit, and "the tooling next to the thing it provisions" is what
  the copy-unit rule asks for. Its `DESIGN.md` became
  `llm-local-inference/CACHE-DESIGN.md` (spec id `llm-local-inference-cache`).
- **Spec ids were re-pointed, not deleted**: the `lib` node is now
  `workload-api` (same doc, `docs/container-tooling.md`) and `local-llm` is now
  `llm-local-inference-cache`, so every existing `depends-on`/`parent` edge
  keeps pointing at a real node.
- **Prose law.** A unit's copy is described as "this folder's own `lib/`" —
  never `../lib`, never "the shared lib". The retired builders are described as
  "this folder's own `build.mjs` (`docs/d083`/`docs/d113`)".

### What each unit ended up carrying

The copies are pruned per consumer, so the inventory is part of the decision —
it is the answer to "why does this folder have a `lib/` at all?":

| Unit                                                                                             | Its own `lib/`                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coding-agent/`                                                                                  | `workload-runtime.sh` + `workload-*.jq`, `node-run.sh`, `log.mjs`/`log.sh`, `artifact.mjs`, `canonical-json.mjs`, `fact-table.mjs`, `host-capabilities.mjs`, `cloud-providers.mjs`+`.json` (the full table), `models.dev.api.json`, `catwalk-facts.json` |
| `estige/`                                                                                        | `workload-runtime.sh` + `workload-*.jq`, `node-run.sh`, `log.mjs`/`log.sh`, `go-build.mjs`, `host-capabilities.mjs`                                                                                                                                      |
| `llm-local-inference/`                                                                           | `workload-runtime.sh` + `workload-*.jq`, `node-run.sh`, `log.mjs`/`log.sh`/`log.py`, `artifact.mjs`, `canonical-json.mjs`, `host-capabilities.mjs`, `llamacpp-model-data.json`, `hf-manifests/`                                                          |
| `pi-cline-pass-provider/`, `pi-hyper-provider/`, `pi-synthetic-provider/`, `pi-verboo-provider/` | `cloud-providers.mjs`+`.json` (its one row), `canonical-json.mjs`, `artifact.mjs`, `log.mjs`, `node-run.sh`                                                                                                                                              |
| `pi-opencode/`, `pi-mistral/`                                                                    | `cloud-providers.mjs`+`.json` (its rows), `node-run.sh`                                                                                                                                                                                                  |
| `git/`                                                                                           | `log.mjs`/`log.sh`, `artifact.mjs`, `canonical-json.mjs`, `node-run.sh`, `node-run.ps1` (`docs/d062`)                                                                                                                                                    |
| repo root                                                                                        | nothing importable: `log.sh`, `node-run.sh`, `npm-tools.sh` (`docs/d107`) + the QA sweep                                                                                                                                                                 |

This table is the state d113 landed. Two later records thin it further without
reopening the copy-unit rule: `docs/d118` deletes the `pi-*` family's `lib/`
entirely (folder-root modules, the fact row as a literal, `package.json` as the
entrypoint table) and adds the root `npm-run.sh`; `docs/d119` replaces
`coding-agent/`'s shell workload runtime with `lib/workload-runtime.mjs`, which
retires its `workload-*.jq` filters and makes `jq` no longer a host
prerequisite for that unit; `docs/d120` does the same to `estige/`'s row by
retiring the shell runtime entirely behind a packaged service, leaving that
`lib/` build-only (`go-build.mjs`, `host-capabilities.mjs`). A unit's `lib/` is
still its own — what changed is how much of one it needs, and the inline-first
rule above pushes that down further: `log.mjs` left estige's `lib/` entirely,
inlined into its single consumer (`build.mjs`) rather than pruned in place.

## Alternatives rejected

- **Vendor `lib/` as a submodule or a published package.** Turns a copy-unit
  problem into a versioning problem: estige's split would need the package
  released before the repo, and the pruning above (one provider row per
  extension) is impossible against a single upstream table.
- **Keep `lib/` with a generated sync step.** A sync step is the stale gate the
  copies exist to avoid, and it would still leave `../lib` in every path.
- **A `lib/` hash gate that flags divergence between copies** (re-proposed
  after this record landed, from an observed comment-only divergence in
  `log.mjs`/`canonical-json.mjs`). Rejected on the same ground as the sync
  step, restated because the proposal recurs: a unit that is about to live in
  its own repository must be free to evolve a copy until it no longer resembles
  its sibling. That is the copy unit working, not drift, and the alternative
  (make them agree) is exactly the coupling this record deleted. The remedy for
  "this copy carries more than it needs" is **inlining**, not a gate that
  keeps the extra copies honest.
- **Keep the root sequencer but per-unit-ify the builders.** The sequencer is
  precisely the root dependency a folder cannot carry; `docs/d083` had already
  shown the per-unit entrypoint is what operators actually reach for.
- **Copy modules but keep one shared `cloud-providers.json`.** The fact table is
  where pruning pays: it carries credential vocabulary per provider, and a unit
  that serves one provider should not ship a table naming eleven.

## Verification

- **Generated bytes**: `./pi-cline-pass-provider/generate.sh` and `./pi-hyper-provider/generate.sh`
  leave `git diff` empty. `./pi-synthetic-provider/generate.sh` reproduces exactly the
  same live-catalog drift `main`'s own regeneration produces (the provider
  dropped a model since the snapshot — one diff, same 108 lines, on both
  trees), so the move changed no bytes of its own; `./pi-verboo-provider/generate.sh`
  fails closed on an unkeyed listing with the committed artifacts untouched
  (its documented behaviour). The coding-agent
  run reproduces `main`'s own regeneration drift **file for file** — the live
  catalogs have moved since the committed snapshots — with the one intended
  difference that the refreshed `catwalk-facts.json` / `models.dev.api.json`
  land in `coding-agent/lib/` instead of the deleted root `lib/`. `estige` has
  no generator to diff since `docs/d108`.
- **Tests**: `./test.sh` (161 tests, plus every `*/*.test.sh`) passes, each
  unit's own `tests/` passes standalone from its folder, `git` and the six
  `pi-*` units included.
- **Gates**: `./lint.sh` (biome + knip + jq + the capability-URL pattern) and
  `./check-types.sh` are green.
- **estige**: `./estige/build.sh` builds the native binary;
  `go test ./...` has one **pre-existing** failure (`TestEgressFromEnv`) that
  reproduces unchanged on `main`. _(Since fixed, and the suite is now part of
  `./test.sh` — docs/d122.)_
- **Search gate**: no `../lib/` reference remains outside `docs/archive/` and
  the per-unit `lib/` itself.
