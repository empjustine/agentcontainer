---
id: d302
type: module-design
status: active
title: "d302 — one farm MCP surface: server-owned lock, append-only maintenance, busybox client"
parent: git
depends-on: [d043, d061, d089, d099, d121, d160, d161, d164, d166]
references: [git, d060, d091, d115, d138, d149, d150, d301]
tags: ["git", "mcp", "surface", "lock", "maintenance", "multicall"]
---

# d302 — one farm MCP surface

This record freezes the git farm's MCP surface: one server, one lock, two
visibility tiers. It does not implement the server or its client. Patch
transport, VBS/HAR, migration and fold-back stay host CLI work (d301 owns the
last of those). The reader is whoever builds the server and the busybox client,
and the operator invoking that client. The decisions are the tool table, the
meaning of append-only maintenance, lock ownership, and the transport order.

## Status

The surface is in force as a design; the server, the client and the verification
are outstanding. This record supersedes d099's rule that maintenance verbs wrap
operator scripts, d099's cross-process lock half, d166's shell-owned flock, and
d121's "what stays shell". Those records keep their numbers and their history.

## Scope

The surface covers the farm lifecycle: acquisition, alignment, compaction,
opt-in indexing, and reports over the mirrors. It excludes patch export/apply,
VBS/HAR acquisition, `migrate-to-bare.mjs` and `fold-back.mjs`. Excluded work
keeps its existing entries and gains no MCP tool and no client subtool.

The server is one program in `git/`, beside the discovery and filter language it
uses (d099's placement rule). The client is a thin dispatcher in the same unit:
it carries no git mechanics, no posture rules and no lock.

## The closed table

The server registers exactly these tools. _Accepted_ tools are declared to the
model; _operator_ tools are registered but hidden from it, callable only by the
client speaking MCP directly (d149's `hidden` exposure is a declaration rule,
not a reachability rule for a separate client).

| tier     | tools                                                                                                                                          | contract                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| accepted | `list_repos`, `list_refs`, `search_code`, `search_paths`, `read_file`, `search_history`, `diff`, `repo_info`, `list_tree`, `path_info`, `grep` | the d099 read surface: capped, offline, SHA-pinned, no network, no mutex                   |
| accepted | `audit`, `local-changes`, `maintenance_status`                                                                                                 | reports over farm ids only; arbitrary `--repo`/`--root` paths stay CLI                     |
| accepted | `upsert_repo`                                                                                                                                  | add a mirror, or align an existing one without pruning; joins the mutex                    |
| accepted | `compact_repo`                                                                                                                                 | optimize only: repack plus commit-graph; no deep pass, no fetch, no prune; joins the mutex |
| accepted | `index_repos`                                                                                                                                  | opt-in Zoekt shards, `--only`/`--all` and branch scope; joins the mutex                    |
| accepted | `alias_check`                                                                                                                                  | read-only verdict from d160's aliases                                                      |
| operator | `alias_apply`                                                                                                                                  | creates or re-points the d160 links; never trades a real mirror for a link                 |

Full maintenance — the align rung with `--prune`, d089's `--deep-optimize`, and
the whole-farm sweep — is CLI-tool-only. It has no entry in this table. A new
verb needs an amendment to this table first; the mutation surface is closed.

## Append-only maintenance

No MCP tool exposes `--prune` or `--deep-optimize`. An MCP align uses
`git remote update --no-prune`: mirror remotes prune by default, so the flag
must be explicit for the promise to hold. `compact_repo` accepts one mode,
`optimize`, and runs d089's repack and commit-graph sequence without fetch and
without `gc --aggressive`.

The promise is about facts, not pack bytes. Repacking rewrites a packfile with
git's own crash-safe primitives; no tool deletes a mirror, a ref or an object.
A retired upstream keeps its mirror and its d161 sidecar verdict, and a renamed
upstream keeps its d160 symlink. Pruning and deep gc remain available to the
operator through the CLI, where the operator owns the consequence.

## Lock ownership

The server owns one in-process semaphore, held for the whole of `upsert_repo`,
`compact_repo` and `index_repos`. Reads never take it. One server process per
host is an invariant: every front and every client reaches that process, so two
callers cannot each hold a private mutex.

d166's wait policy survives the change of mechanism: a ten-second default,
`--lock-timeout` as the only spelling, exit 75 `EX_TEMPFAIL` on expiry, a
heartbeat every thirty seconds, a visible holder and queue through
`maintenance_status`, and d164's step-boundary signal contract. With no shell
entry taking a lock, `git/farm-lock.sh`, the flock probe in
`git/lib/farm-lock.mjs`, and the status-file bridge retire together. The server
keeps the status shape that `maintenance_status` reports, sourced from the
semaphore's own state rather than a file's existence.

## Client and transport

The client's argv is verb-first: `<client> <subtool> <subtoolargv…>`. That is
`git/farm-tool.mjs`'s existing shape, so a call recorded by the client can be
replayed against the CLI and compared field by field (d121's parity method).
The client maps one call to one MCP call and prints the envelope unchanged.

stdio is the first transport: a host operator starts the client, and the server
speaks MCP over that pair of pipes. Loopback HTTP is the expected second front,
served by the same process and the same semaphore; the container agent reaches
it through `workload_network host` (d043). A public HTTP front needs its own
record with an authenticated front (d091) or a tailnet ACL; d099's loopback
boundary holds until then.

## Consequences

- The operator surface is append-only and hidden; the agent sees the accepted
  tier only. Hiding a tool withdraws its declaration and not the client's path
  to it (d150's rule about hiding and authorization).
- One home for each mechanic: the logic moves into the server and its `lib/`
  modules. The CLI keeps its entries but loses the maintenance logic they used
  to wrap (d113's copy unit stays intact — nothing reaches into a sibling unit).
- Before the surface can run: pin the MCP SDK, settle the typed error envelope
  d121 left open, build the worker pool with per-call deadlines and
  cancellation, wire the Zoekt wide-search rung, and pass d099's seven
  verification checks plus CLI/server envelope parity.
- The status pointers in d099, d166, d121, d164 and `git/README.md` name this
  record; d061's staged registration applies when the first front is stable.
