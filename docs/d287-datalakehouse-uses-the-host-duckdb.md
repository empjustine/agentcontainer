---
id: d287
type: module-design
status: active
title: "d287 — datalakehouse uses the host's duckdb; the client version gate is retired"
parent: datalakehouse
depends-on: [d139, d226, d243]
references: [d046, d178, d203, d205, d217, d221, d275]
tags: [datalakehouse, duckdb, motherduck, termux, toolchain]
---

# d287 — the host's duckdb, not a pinned client

## Problem

MotherDuck's extension once refused every DuckDB client outside v1.4–v1.5, and
three datalakehouse scripts turned that into a local gate: a `duckdb --version`
case that exited 69, plus a `duckdb` entry in `dev-tools.sh` so
`./dev-tools.sh duckdb` could install the version the gate accepted.

The gate made the client the repository's business. A host with a working
duckdb 2.0.1 was refused before the extension could accept it, and a Termux
host on bioniclibc had no mise build to satisfy the pin in the first place. The
extension's own load error was the authority on compatibility; the local range
was a second copy of that answer, free to drift.

## Decision

The datalakehouse scripts invoke `duckdb` from `PATH` and apply no version
gate. Acquisition belongs to the host package manager, as it does for `jq`;
compatibility belongs to MotherDuck's extension, which reports an unsupported
client when it loads. The dev-tools pin and mise-installed duckdb are deleted,
and exit code 69 leaves the interface with them.

The gate environment in `pyproject.toml` keeps a `duckdb` dependency so ty can
resolve the elt scripts' import, but no version specifier: the resolved package
in `uv.lock` is a type-checking copy, not a runtime client.

## Consequences

- `atuin-warehouse-sync.sh`, `agent-warehouse-spool-send.sh`,
  `agent-warehouse-sync.sh` and `cold-export.sh` run the host's binary.
- `./dev-tools.sh duckdb` no longer exists. `duckdb` stays runtime tooling in
  d226's list, acquired by the host package manager rather than mise.
- A Termux/bioniclibc host runs its own duckdb build; a dev host runs whatever
  its package manager or PATH provides.
- The tests stage `command -v duckdb` instead of `dev_tool_bin duckdb`, so a
  host without the CLI skips the real-engine legs loudly rather than meeting a
  pin error.
- A client the extension rejects surfaces at load. No local table can disagree
  with MotherDuck's support policy.

## Alternatives rejected

- **Keep a floor of 2.0.1 and reject older clients.** That is the same gate with
  a new number: a host-provided 1.x build that still works for the unit's SQL
  is refused, and the repository owns a fact MotherDuck already reports.
- **Keep the pin and add a Termux exemption.** The exemption would be a second
  version policy, and only a running host can answer which branch it is on.
- **Vendor or build a duckdb for each target.** The unit runs SQL through a CLI;
  it does not need to become a binary distributor.

## Verification status

- `shellcheck -x` on the four scripts and the three datalakehouse tests: clean.
- `datalakehouse/tests/sync-sources.sh` and `spool-send.sh`: pass; the sender's
  real-engine leg skips loudly on a host with no duckdb.
- `uv lock --upgrade-package duckdb`: the unpinned gate dependency resolves
  DuckDB 2.0.1, and the lock diff changes only that package and its metadata.
