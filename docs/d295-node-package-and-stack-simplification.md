---
id: d295
type: architecture-design
status: active
title: "d295 — per-folder pnpm packages, language-SDK tooling, and a narrower shell/data stack"
parent: architecture
depends-on: [d107, d113, d138, d139, d226, d243, d244, d245]
references: [d122, d226, d244, d245, d279, d287, d293]
tags: ["stack", "pnpm", "toolchain", "shell", "gates", "node"]
---

# d295 — per-folder packages and a narrower stack

This record settles the node packaging, static-gate placement, and stack
simplification questions left open by d244 and d226. Node packages live per
folder with pnpm locks, language package managers own their dev tools wherever
they can, and `dev-tools.sh` keeps only the tools that have no language-SDK
home. The record also fixes the first porting wave that removes shell and
duplicate runtime stacks without changing the serving or packaging contracts.

## Decision

### Packages and locks

- **pnpm is the JS package manager.** It is pinned in `dev-tools.sh` on a dev
  host and supplied by the host package on Termux, so it needs no new
  acquisition path.
- **Each JS subproject owns its manifest and lock.** A folder that runs Node
  code or JS dev tools carries its own `package.json` and `pnpm-lock.yaml`; the
  repo root carries no package manifest and no lockfile. `.pnpm-store/` remains
  the shared content-addressed store at the root, and every folder stays a copy
  unit under d113.
- **Node code adds no non-stdlib runtime dependency.** The current tree uses
  built-ins (`node:fs`, `node:child_process`, `node:sqlite`, `node:zlib` zstd,
  `fetch`, `node:test`). `coding-agent` keeps its existing OTel SDK dependency
  until a separate decision replaces or removes it; any new package needs the
  admission gate described below.
- **A package's scripts are its entry points and its gate surface.** Existing
  `test` scripts stay; each JS/TS package carries `lint`, `typecheck`, and
  `knip` scripts that run its own installed tools, with a local `knip.json`
  only where entries need declaring. `docs/package.json` owns the documentation
  checks (`spec-check.mjs`, `code-check.mjs`) and the repo-wide markdown
  formatter (`oxfmt`).
- **Shared gate configuration stays at the root where it is a rule set.**
  `biome.jsonc`, `.oxlintrc.json`, and a `tsconfig.base.json` remain the
  cross-repo policy; each package's `tsconfig.json` extends the base and its
  scripts invoke the locally installed tool. Copies of the rule set are not
  forked per package.

### Static gates

`lint.sh` is the one root static gate. It discovers every subpackage carrying a
`package.json`, ensures that package's dependencies from its own lock with the
stamped pnpm install (`pnpm install --frozen-lockfile --ignore-scripts`), and
runs the package's `lint`, `typecheck`, and `knip` scripts. The docs package's
scripts carry the repo-wide markdown, spec-graph, and documentation-code legs;
the root script owns orchestration and the non-language legs (shellcheck,
shfmt, Go, Java, Python, text gates). No shared root JS tool installation
exists.

`npm-tools.sh` is absorbed into `lint.sh`, and `check-types.sh` is absorbed as
the typecheck leg of `lint.sh`; both files are retired. Their install and probe
behavior survives inside the one static gate. `lint.sh [path]` keeps its
directory scope for per-file legs, while package scripts always check the
package that declares them.

### Tool roles and `dev-tools.sh`

Tooling folds back to the language SDK whenever that SDK can own the version:

- **Node/JS** tools belong in pnpm `devDependencies` and `pnpm-lock.yaml`
  (`biome`, `oxlint`, `oxlint-tsgolint`, `typescript`, `@types/node`, `knip`,
  `oxfmt`).
- **Python** packages belong in `pyproject.toml`/PEP 723/`uv.lock`; `ruff` and
  `ty` are candidates for the Python gate environment rather than mise pins.
- **Go** modules belong in `go.mod`/`go.sum`, and **Java** dependencies and
  analyzers belong in the Maven POM.
- **`dev-tools.sh` keeps the residual host tools and the language runners**:
  `node`, `pnpm`, `go`, `JDK`, `Maven`, `uv`, `shellcheck`, `shfmt`, `jq`,
  `git`, `flock`, `duckdb`, the container runtime, and `infisical` where a unit
  needs them. Each pin carries a role (`runtime`, `development-only`, or both)
  and the profile/entry points derive from that role rather than one flat
  alphabet. A unit's runtime requirements are stated in its own docs (d226 R2).

### Deprecated node entry and freshness stubs

- `npm-run.sh` is retired. Node entries are invoked directly through
  `./node-run.sh <unit>/<entry>.mjs`, or through a package's pnpm script where
  the package declares one.
- The `generate` scripts that only printed “nothing to generate” in the `pi-*`
  packages are removed, and the `freshness.sh` loop that discovered and skipped
  them is removed with them. The freshness gate keeps the offline HF manifest
  audit for `llm-local-inference`. `docs/package.json` carries the docs checks
  that replace the remaining documentation-side references.

### Porting wave and residual shell

The first stack-simplification wave moves shell to Node where the work is
ordinary orchestration, filesystem, JSON, HTTP, or SQLite:

- delete the `managed-ingest-daemon.sh` and `browse-daemon.sh` shims and point
  callers at the real entries;
- port `cleanup/` to Node with `node:test`, keeping `git` and optional `mvn`;
- port the four `datalakehouse` data-plane scripts
  (`managed-warehouse-fold.mjs`, `harness-warehouse-sync.mjs`,
  `atuin-warehouse-sync.mjs`, `cold-export.mjs`) to Node ESM, keeping `duckdb` as
  the host subprocess (d287), replacing `jq`/`curl` with built-ins, and keeping
  the existing lock fallback or a retained lock helper;
- keep the Python pieces (`browse-daemon.py`, `cannon.py`, `elt/*.py`,
  `warehouse-pg.py`) until the PDF/Postgres dependency question has a vetted
  answer, so `uv`/Python remains runtime for those units.

The following shell stays by contract or bootstrap: the root runners and QA
bootstrap (`node-run.sh`, `dev-tools.sh`, `lint.sh`, `test.sh`, `unit.sh`,
`freshness.sh`, `vm-bench.sh`), `vault/environment.sh` and
`vault/provision-infisical.sh`, the git farm lock and wrappers (`farm-lock.sh`,
`maintain.sh`, `-forge-mirror.sh`) with `flock` as a runtime requirement,
`sbex/run.test.sh` for now, and RPM/Termux packaging scriptlets.

The target stack is Node for orchestration and data-plane tooling, Python for
the retained datalakehouse/Python-tool units, Go for the two static services,
and Java for `sbex`; no unit is rewritten merely to remove a deliberate
deployment boundary.

## Consequences

- A package copy out of the tree keeps its own lock and manifest, while the
  root keeps only rule sets, the shared pnpm store, and the QA orchestrator.
- Gate-tool versions are repeated across package locks; a root lint check can
  enforce agreement of shared tool versions without reintroducing a root
  manifest.
- First runs install per package, but subsequent runs use the same stamped
  no-op check the `pi-*` packages already use.
- Removing `npm-run.sh`, `npm-tools.sh`, `check-types.sh`, the pi `generate`
  stubs, and the freshness discovery loop shrinks the entry surface and removes
  one shell trampoline class.
- `d244`'s open questions are closed; `d226`'s R5 has a mechanism (language
  manifests plus role-tagged residual tool pins) instead of prose only.

## Verification status

- Decision recorded; the package-and-lint wave has landed.
- The datalakehouse data-plane wave has landed: `atuin-warehouse-sync.mjs`,
  `harness-warehouse-sync.mjs`, `managed-warehouse-fold.mjs` and
  `cold-export.mjs` replace the four bash/jq scripts, with `duckdb` still the
  host subprocess (d287) and the shell test suites driven through the new
  entries.
- `./node-run.sh docs/spec-check.mjs`, `oxfmt --check`, and the unit test
  sweeps verify this record's frontmatter, prose and the converted entries.
