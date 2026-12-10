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

`INFISICAL_API_URL`, `INFISICAL_PROJECT_ID` and the fetch folder (default
`/inference`) are ROUTING, not secrets, and they are this unit's parameters: a
change to them is a change to secrets management, not to any consumer.
`INFISICAL_ENVIRONMENT` picks the vault environment (default `prod`; the
CLI's own name for that choice, so a host's ambient setting for direct CLI use
now reaches the chain too), `INFISICAL_BIN` names an explicit binary.
`INFISICAL_ENV` — the shorter name this loader used before 2026-12-03 — is
inert here: the flag is always passed, so this unit's parameter is the one
that decides.

One folder answers every consumer; the loader's default for it is
`/inference`, and a host's non-empty `INFISICAL_SECRET_PATH` overrides that
default — the same class of override as the identity above, so a host can move
the chain without editing this folder. The CLI can take `--path` more than
once: repeated values merge their folders into one child environment — one
fetch per folder, and a name that exists in several resolves to the **last**
`--path`. A folder that cannot be read aborts the run before the target
starts, so a consumer never sees a half-vault. The env var carries a single
folder, so it can select but never merge — that needs the flag repeated, which
is a change to this loader, not an env change. `--recursive` is the other way
to widen a single path, and it pulls every subfolder of it.

## Upstream reference

`https://infisical.com/docs/mcp` is Infisical's documentation MCP server: an
HTTP MCP endpoint over the published docs (search, plus a read-only virtual
filesystem holding the doc pages and OpenAPI specs), and the fastest way for an
agent asked to change this folder to read the vendor's current text. It is a
docs reader and nothing else — it cannot fetch a secret — so it never appears in
the chain. It is registered on this host as a user-level MCP server
(`infisical-docs` in `~/.pi/agent/mcp.json`), so an agent can search the docs
without leaving the harness. The CLI reference the pinned argv was written
against is
`https://infisical.com/docs/cli/reference-agents`, which is also the source of
the two limits that surprise a consumer: the CLI refuses to inject secrets named
`HOME`, `PATH`, `PWD`, `SHELL`, `TERM` and a short list beside them, or starting
with `XDG_` or `LC_`, and it injects imported secrets by default
(`--include-imports`).

A page read from it is scratch, not a file this folder keeps: a vendor page in
the tree would be a second version of the CLI contract.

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
