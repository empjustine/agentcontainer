---
id: d255
type: architecture-design
status: active
title: "d255 — a vault unit owns the secret chain: the CLI, the pinned identity, the loader, and the sealed store still to come"
parent: architecture
depends-on: [d046, d113, d139]
references: [d041, d059, d060, d226, d228]
tags: [secrets, infisical, tpm, termux, copy-unit]
---

# d255 — a vault unit owns the secret chain

**Status:** the chain and the CLI path are implemented and tested; the
TPM-sealed store is planned, not built (see "What is not built").

## Problem

Three files described one subject and owned it nowhere:

- `environment.sh` sat at the repo root — the one loader every secret-taking
  command runs through (d046) — with no unit answerable for it.
- `provision-termux.sh` sat beside it: how a host with no release binary
  gets the CLI that loader runs.
- The pinned identity (`INFISICAL_API_URL`, `INFISICAL_PROJECT_ID`, the
  `/inference` path) was hardcoded in that loader and duplicated in the
  units' `workload-runtime.sh` copies.

Because none of it had an owner, `estige/build.mjs` did the provisioning: a
binary's build entry ran the repo root's script first on Termux, so building an
estige artifact installed a CLI estige never reads. d113 forbids a unit
provisioning another unit's dependencies; this was that rule with the
dependency half unstated.

## Decision

**A `vault/` unit owns where a secret comes from.** One subject, one folder,
the ordinary copy-unit shape (d113): its own `lib/log.sh` copy, its own build
entry, its own tests, no reach into a sibling.

| owns             | file                           | contract                                                                                                                                                       |
| ---------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the loader       | `vault/environment.sh`         | one `infisical run`, then `exec` the target with the vault as plain env (d046). Exit 91 = bad target, 95 = no CLI                                              |
| the CLI          | `vault/provision-infisical.sh` | clone/pull + `go build` with the Android link flags, or `pkg` for the device's `node`/`jq`; idempotent, no flags                                               |
| the build entry  | `vault/build.mjs`              | target `infisical`, registered on Termux only; exit 91 where the host has no work, 94 for an unknown target                                                    |
| the identity     | in `environment.sh`            | routing pins, NOT secrets (`INFISICAL_API_URL`, `INFISICAL_PROJECT_ID`; fetch folder defaults to `/inference`, overridden by a host's `INFISICAL_SECRET_PATH`) |
| the sealed store | planned                        | see "What is not built"                                                                                                                                        |

Consumers do not change: they are exec'd through the loader, read plain env and
never load a secret themselves. What changes is that a second acquisition path
can now be added in one folder instead of in every consumer.

**estige's build stops provisioning.** `estige/build.mjs` loses the
`termux-provisioning` stage and its special-casing in the target selection;
device provisioning is `./node-run.sh vault/build.mjs`, run when the device needs
it rather than as a side effect of building something else.

## What is not built

**The sealed store.** The unit is the place for it, and the reason to have the
unit now: secrets that must survive a reboot without the vault holding them — a
TPM-sealed file, unsealed at chain time — belong to the same owner as the
fetched ones. Writing `vault/secrets.mjs` before there is a caller would be the
indirection the repo's Direct priority forbids, so it is not there. What the
record fixes is the OWNER, so the first consumer extends this unit instead of
inventing a fourth place for `INFISICAL_*` parameters.

## Consequences

- The root surface shrinks by two files. What stays at the root is what no unit
  may import (d113): the runners, the shell logger, the dev toolchain and the
  QA sweep.
- Every documented command line moved: `./vault/environment.sh <cmd>`. The
  mechanical rewrite touched living docs and records alike — a path that is
  wrong is wrong in both — and `docs/archive/` keeps its historical spelling.
- `vault/tests/environment.test.sh` pins the chain without a vault: a stub CLI
  records the argv and execs the target, so the pinned call
  (`--env`, `--path`, `--projectId`, `--expand=false`, `--silent`, `--`), the resolution
  order (a bad target never costs a CLI call) and the exit-status pass-through
  are all asserted.

## Alternatives rejected

- **Keep the loader at the root and document the owner in a doc.** The root
  holds what no unit may import; the loader is the opposite — a thing every
  consumer runs and that must grow a second path. A doc does not give it a
  folder to grow in.
- **Leave provisioning in `estige/build.mjs` and call it "shared setup".** That is
  the shape d113 retired: one unit's build mutating state another unit owns.
- **Write the TPM store now, empty.** A module with no caller is indirection
  kept for later, which the Direct priority forbids; the record carries the
  intent instead.
