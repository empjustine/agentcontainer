---
id: d248
type: module-design
status: done
title: "d248 — tool-owned cleanup findings: Maven's pattern transfers only to bounded native cleans"
parent: cleanup
references: [cleanup, cleanup-design, d113, d139, d151]
tags: ["cleanup", "maven", "reliability", "research"]
---

# d248 — tool-owned cleanup findings

This record answers whether `clean-maven-target.sh`'s native-clean-first, heuristic-fallback pattern extends to the other cleanup modules. It covers the existing engine hook, each cleanup module, and the work an extension requires. It changes no script and adopts no new tool. The finding is that the pattern transfers only where a project marker, a bounded native clean, and a safe direct-removal fallback all exist; Maven is the only module that satisfies all three.

## Status

Investigation closed on 2026-11-27. No source file changed; the cleanup scripts keep their behavior.

## The Maven pattern

`cleanup/clean-maven-target.sh` qualifies a `target/` directory only when a `pom.xml` sits beside it. It prunes nested `target/` directories so a multi-module tree lists each module once.

Availability is a probe, not a PATH lookup. The script resolves `MVN` or `mvn` with `command -v`, then runs `-version`; a mise shim can answer a lookup yet fail to execute (commit f4d65f2).

`consider` in `cleanup/lib/cleanup.sh` applies the git guards before choosing a remover. In `--apply`, a working Maven cleans one project with `mvn -B -q -N -f <pom> clean`. Dry-run lists the same candidates without invoking Maven.

A failed clean emits a warning and falls back to `rm -rf`. A successful clean that leaves the literal `target/` behind also removes it, so a later run reports zero items. A pom may declare another build directory; removing the literal candidate keeps the summary idempotent under the current contract.

## Qualification test

A cleaner adopts a native clean only when every condition holds:

- A canonical project marker maps a candidate to one owning project. A bare artifact-shaped name is not enough.
- The native command deletes only the artifact type that script owns. A generic project script that removes build output, dependency trees, and coverage in one call breaks R1 and double-counts other cleaners.
- The invocation is non-recursive and scoped to that project. A reactor or workspace command must not clean children that the tree also discovers.
- The executable is optional and probeable. No dependency is added to the tree, and no install or network step is introduced. The probe stays read-only in dry-run.
- Direct removal remains a valid fallback for hosts without the tool and for a clean that fails. The same git guards run before either path.
- The event names, summary fields, CLI, and exit statuses in `cleanup/DESIGN.md` stay unchanged.

## Module verdicts

| Module                     | Native candidate                            | Verdict                                                                                                                                                                             |
| -------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clean-maven-target.sh`    | `mvn clean`                                 | Qualified. `pom.xml` is the marker; fallback removal is direct.                                                                                                                     |
| `clean-pnpm-store.sh`      | `pnpm store prune`                          | Rejected under the current contract. The command targets the global store, which the non-goals assign to host maintenance. Adoption requires an explicitly pinned local store path. |
| `clean-js-builds.sh`       | `tsc --build --clean`                       | Conditional. A TypeScript build config can own a candidate, but a generic `npm run clean` is operator-defined and may delete unrelated types.                                       |
| `clean-coverage.sh`        | `coverage erase`                            | Rejected. It clears the `.coverage` data file, not `coverage/`, `htmlcov/`, or nyc output. Two removal paths would split one artifact type.                                         |
| `clean-python.sh`          | no universal command                        | Rejected. A helper such as `pyclean` adds an unvetted dependency; the filesystem heuristic remains the contract.                                                                    |
| `clean-venvs.sh`           | `uv venv --clear`, `python -m venv --clear` | Rejected. These recreate the virtualenv and are not cleanup operations.                                                                                                             |
| `clean-node-modules.sh`    | `npm ci`, `pnpm install`, `yarn install`    | Rejected. Reinstall commands resolve packages and write state; they are the inverse of cleaning.                                                                                    |
| `clean-os-junk.sh`         | none                                        | Rejected. Names are the only signal.                                                                                                                                                |
| `clean-zone-identifier.sh` | none                                        | Rejected. Names are the only signal.                                                                                                                                                |
| `git-gc.sh`                | `git gc`                                    | Already native-only. No artifact-shaped heuristic or direct fallback is appropriate for object maintenance.                                                                         |

## Work required

1. Add the qualification test to `cleanup/DESIGN.md` before adopting another native path. The rule belongs in the contract, not in a per-script comment.
2. Factor the executable probe into `cleanup/lib/cleanup.sh` only when a second caller exists. `consider <path> [remover]` already provides the delegation hook.
3. Keep each adopting script's marker, environment override, flags, and remover beside its own candidate discovery. A central tool registry would couple independent artifact types.
4. Preserve the `[--apply] [root]` CLI. A tool override uses an environment variable, as `MVN` does, and does not add a flag.
5. Extend `cleanup/tests/cleaners.test.sh` with a stub per adopted tool. Cover a working tool, a missing tool, a failing tool, dry-run with no tool call, one non-recursive call per project, guards that prevent the call, fallback removal, and an idempotent second run.
6. Update `cleanup/README.md`'s inventory and tool section, `cleanup/DESIGN.md`'s requirements, safety invariants, logging, tests, acceptance and rationale, then run `./test.sh`, `./lint.sh`, and `./node-run.sh docs/spec-check.mjs`. `cleanup/run-all.sh` keeps its glob and membership.

## Safety boundary

The git guards protect the discovered candidate, not every path a delegated tool may delete. Maven's clean plugin can delete filesets declared outside `target/`; the current contract accepts that risk after the guard on `target/` and relies on dry-run review. A command whose deletion set cannot be bounded must stay outside `consider`, or run as an explicit operator action outside `run-all.sh`.

## Verification status

- The assessment reads `cleanup/README.md`, `cleanup/DESIGN.md`, every `clean-*.sh`, `cleanup/lib/cleanup.sh`, `cleanup/run-all.sh`, `cleanup/git-gc.sh`, and `cleanup/tests/cleaners.test.sh`.
- The Maven tests already exercise the stub CLI, the no-Maven heuristic, a failing clean, the pom boundary, nested targets, and `run-all.sh` membership.
- No external tool was installed or benchmarked. The module verdicts are contract-level findings, not performance measurements.
