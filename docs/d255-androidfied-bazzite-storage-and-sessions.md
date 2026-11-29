---
id: d255
type: module-design
status: draft
title: "d255 — androidfied-bazzite: ephemeral workload isolation, and the persistence boundary"
parent: androidfied-bazzite
depends-on: [d252]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d129,
    d046,
    self-hosted-workload-identity,
    d250,
  ]
tags: ["androidfied-bazzite", "isolation", "object-storage", "secrets", "systemd", "profiles"]
---

# d255 — androidfied-bazzite: ephemeral workload isolation, and the persistence boundary

This record settles what [d252](d252-androidfied-bazzite.md) left to measurement:
what a profile is for, where the boundary to persistence runs, what a workload
gets without a session, and how it starts. The contract those decisions produce is
[androidfied-bazzite/DESIGN.md](../androidfied-bazzite/DESIGN.md); what is still
open is [androidfied-bazzite/OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md).

## Status

Draft. The rulings are the operator's; nothing has been exercised on a host and no
helper exists. One thing this record states plainly rather than promising: while
workload secrets are mixed, the module's isolation claim is partial.

## Decision

Two sides, and each side owns its own problems.

**This side is workload isolation.** The module is an ephemeral workload isolation
helper for not completely trustworthy applications: it creates workloads and
deletes them, and it manages nothing that survives them.

**The other side is workload persistence, and it is quadronegro's.** Every
property of durable state — where it lives, how it is encrypted, what re-keying
means, when it is reclaimed, what it costs — belongs to that task. This module
neither implements nor scopes any of it.

What crosses the boundary, concretely:

- **Each workload has a key for its own bucket.** The user the workload runs as
  receives the key it needs to reach that bucket, and no other workload's.
- **Each workload gets a slow but POSIX-compatible FUSE mountpoint.** The store
  provides it; the mount belongs to the workload's own user, so no host-wide
  grant or `allow_other` question arises. It is slow on purpose: compatibility
  over speed.
- **Conditional writes, encryption shape, re-keying, bucket lifecycle,
  reclamation and size reporting are all the store's.** A workload that needs
  create-if-absent or update-if-not-changed asks the API, not the mount.
- **The workload's own home is a small per-user tmpfs.** The user manager gives
  each account a runtime directory and a `HOME` on a per-user tmpfs mount: fast,
  small, gone on reboot. A checkout lives there and is disposable; a working tree
  that does not fit is out of scope for this side rather than a spill to disk.
- **A workload is a systemd user unit of its profile** — a container or a VM —
  running under `user@<uid>.service` because lingering made that manager exist,
  not because anyone logged in. An interactive `sudo machinectl shell` stays
  available as a debugging act and stops being the start path.
- **Simplification outranks performance.** A workload that would want a device
  group to run faster does not get one; a VM runs without hardware acceleration
  rather than adding `kvm` to an otherwise empty account.
- **No schedule reclaims anything, and no quota is enforced.** Reclamation is not
  this side's act at all: it is the store's, on whatever terms that task sets.
- **An unreachable store is a denial of service.** There is no buffer, no pause,
  no local copy that pretends to survive: a store outage stops persistence, and
  the workload fails. Accepted, not mitigated.

## What is not isolation yet

Workload secrets are, for the moment, more or less mixed, and mixed secrets are
not isolation. The fix belongs to the vault task
([d129](d129-agent-vault-2.md), [d046](d046-infisical-run.md)): workload
identities are one of its responsibilities, and until it carries them the module
buys user separation and nothing about who can read whose secret.

The same pending work supplies the second half of a sessionless unit's
environment. A per-user tmpfs answers the runtime directory and `HOME`; the bus
address a unit would use answers to a workload identity, so it arrives with the
vault's work rather than before it.

Sequencing within the vault is its own to decide. What this record fixes is that
no part of the module claims a secret boundary it does not have.

## Consequences

- The project's promise narrows to what it can hold: an ephemeral workload is
  isolated by the kernel's user separation, its state is the store's problem, and
  its secrets are safe when the vault says they are.
- The checkout case is bounded by memory. A small tmpfs is enough for editing a
  repository and not enough for a heavy build tree, and that is a stated
  operating limit rather than a tuning problem.
- Losing a workload's home on reboot is free rather than costly: nothing was
  durable there, and nothing has to be cleaned up.
- The missing FUSE performance makes the API the path for anything that needs to
  be correct under concurrency, which is a conversation with the store rather
  than a workaround here.
- A repo that grows a persistence feature — listing buckets, reporting sizes,
  sweeping old workloads — is doing the other side's work in the wrong folder.
- While secrets are mixed, a compromised workload of one class can reach another
  class's store, and the module's write-up says so instead of implying otherwise.

## Alternatives rejected

- **Build the encryption or mount layer here.** Two units owning one format and
  one mount; the store's task owns both, and its FUSE view means this module never
  needs a view of its own.
- **Give the profile a disk-backed home.** A larger working tree at the price of
  a reclaim story, a quota story and a size report — three problems the tmpfs
  deletes.
- **Buffer into the local home while the store is unreachable.** Turns a denial of
  service into silent data loss against a disk that is wiped on reboot.
- **Share one bucket across workloads.** Persistence-side sharing, out of scope,
  and it would blur what the per-workload key is for.
- **Report and reclaim storage from this module.** Duplicates the store's own
  accounting and puts the decision about durable data in the folder that has
  promised to keep none.
- **An interactive shell as the start path.** Leaves no unit to observe, restart
  or stop.
- **Grant the device group to keep full speed.** A group on an otherwise empty
  account, against a design whose first casualty is allowed to be performance.
- **Claim secret isolation until the vault provides workload identities.** The
  claim would be false, and nothing would force the vault work to land.

## Verification

Nothing is verified: no helper exists, no unit has been started, and no mount has
been reached. The first confirmations are the host's own inventory and whether a
lingering user manager starts the units at all; both are measurements, not code.
