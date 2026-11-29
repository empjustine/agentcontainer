---
id: vault
type: module-design
status: active
title: "vault — where a secret comes from: the CLI, the pinned identity, the one loader, and the sealed store to come"
parent: architecture
references: [d046, d059, d113, d139, d226, d228, d255]
tags: [secrets, infisical, tpm, termux]
---

# vault

**Status:** the chain and the CLI path are implemented and tested. The
TPM-sealed store is planned — see [What is not built](#what-is-not-built), and
docs/d255 for the decision.

This unit owns the answer to "where does a secret come from". It is a copy unit
(docs/d113): its own `lib/` copy, its own build entry, its own tests, and no
reach into a sibling. Every other unit is a CONSUMER — it is exec'd through the
loader, reads plain env, and never loads a secret itself.

## What is here

| file                     | what it answers                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `environment.sh`         | the one loader: `infisical run` fetches the vault, then `exec` the target with it as plain env |
| `provision-infisical.sh` | how a host with no release binary gets the CLI (Termux: clone/pull + `go build`)               |
| `build.mjs`              | the unit's build entry: target `infisical`, registered on Termux only                          |
| `lib/log.sh`             | this unit's pruned copy of the shell log kernel (docs/d151)                                    |
| `tests/`                 | the chain's contract, driven through a stub CLI (no vault, no network)                         |

## Running it

```sh
./vault/environment.sh ./node-run.sh coding-agent/run.mjs     # a script, with the vault
./vault/environment.sh pi                                     # a bare PATH command
./node-run.sh vault/build.mjs                                 # provision the device (Termux)
```

The target is resolved BEFORE the vault round-trip, so a bad path or command
costs nothing: exit 91 covers "not a file and not on PATH", exit 95 covers "no
infisical binary anywhere", and a vault failure is the CLI's own status.

## Pinned identity

`INFISICAL_API_URL`, `INFISICAL_PROJECT_ID` and the `/inference` path are ROUTING, not
secrets, and they are this unit's parameters: a change to them is a change to
secrets management, not to any consumer. `INFISICAL_ENV` picks the vault
environment (default `prod`), `INFISICAL_BIN` names an explicit binary.

## What is not built

**The sealed store.** Secrets that must survive a reboot without the vault
holding them — a TPM-sealed file, unsealed at chain time — belong to the same
owner as the fetched ones, which is why this unit exists before that code does.
It is not written: a module with no caller is indirection kept for later
(docs/d255's Direct-priority argument). The first consumer extends this folder.

## Tests

```sh
sh vault/tests/environment.test.sh      # also picked up by ./test.sh
```

A stub `infisical` records the argv and execs the target, so the pinned call
(`--env`, `--path`, `--projectId`, `--expand=false`, `--silent`, `--`), the resolution
order, and the exit-status pass-through are all asserted without a vault.
