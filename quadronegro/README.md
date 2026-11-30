---
id: quadronegro
type: module-design
status: draft
title: "quadronegro — the legacy Btrfs pool, its declaration, renderer and containers"
parent: architecture
references:
  [
    d260,
    d261,
    quadronegro-at-home-design,
    quadronegro-gap-register,
    multi-uid-data-access,
    juntapanelas,
    d263,
  ]
tags: ["storage", "pool", "systemd", "luks", "legacy"]
---

# quadronegro

`quadronegro` is the **legacy pool**: one Btrfs filesystem inside three LUKS
members, mounted continuously and parked by an ordered stop event. This unit owns
the pool's declaration and renderer, the root deploy and its harness, the
containers and volumes that arrived with it (including the rootful probe), and the
research and records that describe it. The
pool is a system being drained, not the foundation: the replacement is
[juntapanelas](../juntapanelas/README.md), which has no boot/shutdown chain at all.

This unit does not own the new object store ([juntapanelas](../juntapanelas/README.md)),
the crypto layer ([gocryptfs-wire](../gocryptfs-wire/README.md)), or workload
isolation ([androidfied-bazzite](../androidfied-bazzite/README.md)). The reader is
whoever operates or drains the current pool; the name is [d260](../docs/d260-pool-is-named-quadronegro.md)'s
and the idmapped views are [d261](../docs/d261-idmapped-views-are-root-owned.md)'s.

## Status

Draft, and live on the host: the declaration is the source of the current units,
while the pool's boot and shutdown chain runs in the dotfiles tree's allocator
(`config/upkeep/quadronegro.json`) until the data is drained. The gap register
([quadronegro-gap-register.md](quadronegro-gap-register.md)) is the open list —
read it before acting on any other file here, because most of its entries stop
short on purpose.

## Shape

| path                       | what it is                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `config/pool.json`         | the one declaration: mount point, filesystem UUID, LUKS members, payload users                                                  |
| `config/README.md`         | the operational front door: derive every value, render, apply                                                                   |
| `quadronegro-render.py`    | validates the declaration and renders the mount/unlock units, both state targets, the close pass and the drop-ins               |
| `deploy-system.sh`         | the root half: renders and re-installs every file this unit owns under `/etc`, merges the managed blocks, seeds the probe token |
| `config/quadlet/`          | the container and volume units that write into the pool (reference copies unless installed)                                     |
| `config/globalping-probe/` | the rootful probe's token shape                                                                                                 |
| `tests/deploy-system.sh`   | the deploy harness: staged prefix, fake system tools, 60 checks                                                                 |

The pool publishes a mountpoint; the replacement does not. Workloads that need a
path mount it themselves, which is why the per-uid access rules in
[multi-uid-data-access.md](multi-uid-data-access.md) describe the legacy pool and
not the object store.
