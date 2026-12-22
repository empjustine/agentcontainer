---
id: git
type: module-design
status: active
title: "git — the host-side reference farm: bare mirrors, their upkeep, and search over them"
parent: architecture
references:
  [
    git-non-bare-issues,
    d043,
    d044,
    d062,
    d075,
    d076,
    d089,
    d099,
    d113,
    d121,
    d164,
    d166,
    d229,
    d253,
    d302,
  ]
tags: ["mirrors", "search", "host-side", "tooling"]
---

# git

This folder is the **reference farm's tooling**: the machinery that turns every
upstream repository an agent might need to read into a bare mirror on the host,
keeps those mirrors healthy, and answers code searches against them. It is not
part of any container image and it is not on any unit's generate/build path
path — it runs on the host, against the host's disk, before a workload exists.

The farm itself is data, not code: `~/reference` and the work machine's mirror
roots hold `host/owner/repo` bare repositories, plus the SMB and non-NTFS roots
d044 and d062 brought in. Nothing in this folder owns that layout; it is
discovered on every run (`lib/git-core.mjs`), because the farm is not a clean tree —
an owner directory can be a repository that wraps further clones, and stored
paths can disagree with the origins they point at (`non-bare-issues.md`).

## Boundary

- **Host-side only.** No runner, container image, or build target
  depends on this folder. The read path is a host loopback façade (d099), never
  something a workload reaches directly.
- **Owns its `lib/`, and it is a core library** (docs/d121). `lib/` holds the
  shared floor (`git-core.mjs`, `forge-remotes.mjs`), the plumbing every entry
  parses and reports through (`cli.mjs`, `retry.mjs`, `farm-lock.mjs`,
  `farm-posture.mjs`), and this folder's own hand copies of the kernels
  (docs/d113) — `log.mjs`, `canonical-json.mjs`. Pruned to what the farm uses:
  the shell logger went when its last shell consumer did, and the node runner
  is the repo-root one (docs/d138).
- **Shell exists only for what node cannot express.** The entries are `.mjs`
  started through the repo-root `./node-run.sh` (docs/d138: no per-entry shims,
  one runner copy in the tree); the surviving `.sh` files are the farm `flock`
  pair, whose fd mode keeps the lock in the caller's own process (docs/d121)
  and whose guard is one step of each entry rather than the whole command
  (docs/d166). d302 moves lock ownership into the MCP server; that pair retires
  when the server lands.
- **Reads upstreams, never writes them.** Every mutation is local to the mirror
  (fetch, repack, commit-graph, hardlink or redownload). Nothing here pushes.
- **The colocated `*.test.mjs` files exercise the helpers, not the farm.** The pacer, the two glob
  matchers, argv parsing, retry policy and the lock probe are unit-tested; the
  ports are covered end to end against throwaway fixture farms and manifests
  (`git-farm-tool.test.mjs`, `git-vbs-mirror.test.mjs`) — those
  replaced the shell they came from, so the tests are the parity evidence.

## The pieces

Four jobs, and each job's entry point is the one to read:

| job                 | entry point                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | why it is shaped that way                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Get a repo in**   | `./git/-forge-mirror.sh` (any forge, idempotent; a batch clones before any align waits on the farm `flock`, which the align step alone takes — the entry carries that wait, so it is not a shim), `./node-run.sh git/vbs-mirror-all.mjs` + `./node-run.sh git/vbs-har.mjs` (a whole VBS tenant from a captured HAR — no live session, no rolling token)                                                                                                                                                            | d099 for the locking, d044 for the HAR extraction path; the tenant exposes one repository under three URLs, normalized in `lib/forge-remotes.mjs`                                                                                                                     |
| **Keep it healthy** | `migrate-to-bare.mjs` (full clone → bare, local hardlink or redownload), `fold-back.mjs` (verify a full clone against its mirror: prune clean contained clones, point clean non-mirrored clones at an orphan empty commit, leave uncommitted work), `maintain-mirrors.mjs` (align + repack/commit-graph; `--deep-optimize` adds `gc --aggressive`), `audit.mjs` (report anomalies before migrating), `local-changes.mjs` (everything a repo holds that its remotes do not — the check before anything is archived) | d044's "why bare", d089's maintenance passes, d076's one-job-per-host scheduler, d062's Windows port (its ps1 entries deleted per d162; the POSIX-separator-free `lib/git-core.mjs` remains), d075's non-interactive git environment, d301's fold-back classification |
| **Search it**       | `./node-run.sh git/farm-tool.mjs` (+ `lib/farm-posture.mjs`) — the d099 tool surface as positional-argv CLI, one JSON object per call; `./node-run.sh git/search-references.mjs` for the wide cross-repo/cross-branch Zoekt container                                                                                                                                                                                                                                                                              | d099 (capped reads, allowlisted plumbing verbs, scrubbed git env so repository config can execute nothing) and d043 (Zoekt for wide queries; `git grep` for scoped ones)                                                                                              |
| **Get work out**    | `export-patches.mjs` + `apply-patches.mjs` (the commits a branch carries and its upstream does not, as git's own email-shaped patch series — `git am --empty=keep <dir>/*.git.patch` rebuilds the branch, and the apply rolls back rather than leave a half-patched one; `local-changes.mjs` says what would be lost, these hand it over)                                                                                                                                                                          | d229: the format is `git format-patch`/`git am`, the name carries ordinal + hash, the series is published by rename and applied under d228's transaction rules                                                                                                        |

`lib/git-core.mjs` is the shared floor under all four: how to run git without
throwing a run away, how to discover a repository under a reference root, and
the exact optimization sequence that makes pickaxe over deep history fast.
`lib/cli.mjs` is the floor under every _entry_: the flag table, the one
unknown-flag error, and the report tail (docs/d121).

The d099 MCP façade is the one piece still missing: the CLI surface it will
wrap already exists, so it lands here beside the discovery it needs rather than
as a new module. d302 freezes its closed tool table, moves lock ownership into
the server, and makes the operator client a thin multi-call dispatcher.

## What the storage layer actually costs

d253 carries the measurements behind d089's deep rung and the format questions
that follow it. Metadata — trees and commits — is 4% to 20% of a mirror's bytes;
a columnar encoding of it is 2.9× smaller but has no git reader; a raw-blob
store with rolling-hash dedup and zstd is 79% larger than the pack at 128× the
write cost; and a pack is already nearly range-readable, since the median object
needs one to three KiB and 89% to 92% of delta bases sit within 64 KiB of the
object they serve. The record keeps packs as the store and names the one
artifact object storage would need — a per-object chain sidecar beside the
existing `.idx`, `.rev` and `commit-graph`.

## Working in this folder

- A new farm operation is a `.mjs`, documented by the record that motivated it
  and listed in this folder's row in the README folder map. It needs no shim
  (docs/d138): `./node-run.sh <unit>/<entry>.mjs` is how it is started, and a
  `.sh` here is only justified by behavior node cannot express — the farm
  `flock` is that behavior (docs/d166).
- Never interpolate into a shell string: positional argv, `--end-of-options`,
  `grep -e`, `--literal-pathspecs` (d099). Farm data includes repository names
  nobody in this repo chose.
- The farm `flock` guards the mutations of mirrors the farm already holds: an
  acquisition's align of an existing mirror, and the maintenance sweep
  (docs/d166). A wait defaults to 10 seconds and gives up with exit 75 rather
  than holding an operator; the align is the exception that queues (1800
  seconds), and `--lock-timeout SECONDS` on either lock-taking entry (where
  `0` waits indefinitely) raises a wait. The flag is the only spelling: the
  variable behind it is a shell-internal value each entry assigns from its own
  argv (docs/d060). A wait that does not resolve prints who holds the lock and
  what that holder describes — its job, its pid, since when — plus the way to
  reach `maintenance_status` or to unlock; every wait ends by saying how long
  it held the caller back. Anything that fetches goes through the by-host pacing
  gate, because the software-forge tenant rate-limits concurrent requests
  (d076, d044).
