---
id: d256
type: module-design
status: draft
title: "d256 — androidfied-bazzite: ephemeral workload isolation, and the persistence boundary"
parent: androidfied-bazzite
depends-on: [d252]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d129,
    d257,
    d046,
    self-hosted-workload-identity,
    d250,
    d258,
  ]
tags: ["androidfied-bazzite", "isolation", "object-storage", "secrets", "systemd", "profiles"]
---

# d256 — androidfied-bazzite: ephemeral workload isolation, and the persistence boundary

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

**The other side is workload persistence, and it is juntapanelas'.** Every
property of durable state — where it lives, how many copies, when it is reclaimed,
what it costs — belongs to that unit. Encryption and re-keying are a separate
layer, gocryptfs-wire, and workload identity and keys are the workload manager's.
This module neither implements nor scopes any of them. The units are this
repository's rather than outside services: they moved here from the dotfiles
repository, where a store holding a workload's state sat beside code that maintains
dotfiles instead of beside the code that manages workloads, and each unit's own
records settle its properties.

What crosses the boundary, concretely:

- **Nothing is ambient: persistence is a capability, and its subject is an
  identity.** A workload is born with no bucket, no key and no mount. What it may
  reach arrives as a secret issued against that workload's identity, and issuing
  secrets from an identity — not a group, a path, a host, or a mount the host
  mounts for it — is the whole mechanism the module is built on. That is what makes
  the remaining problem small: there is no ambient access to withdraw.
- **A capability is how a workload reaches its own bucket.** The secret the store
  accepts carries that workload's bucket and no other workload's, so the same
  mechanism that scopes persistence also scopes the POSIX view that comes with it.
  The secret arrives over a root-owned socket that answers only for the connecting
  uid ([d257](d257-workload-attestation-and-issuance.md)), which makes the channel
  as narrow as the grant.
- **Conditional writes, bucket lifecycle, reclamation and size reporting are
  juntapanelas'; encryption shape and re-keying are gocryptfs-wire's.** A workload
  that needs create-if-absent or update-if-not-changed asks the API, not the view.
- **The view comes with the capability, not with the account.** gocryptfs-wire
  supplies a POSIX-compatible FUSE view over juntapanelas, belonging to the
  workload's own user, slow on purpose: compatibility over speed, and no host-wide grant or
  `allow_other` question because the host mounts nothing for anybody.
- **The workload's own home is a small per-user tmpfs, nested under a real
  holder.** systemd sizes only `$XDG_RUNTIME_DIR`, so the home is a mount the
  workload manager makes before `user@<uid>.service` runs, with the user manager
  ordered behind it ([d258](d258-workload-manager.md)). Android's depth is kept: a
  real root-owned holder per Android user
  (`/var/home/u0`) that stores nothing and is writable by nobody, and the workload's
  tmpfs leaf beneath it (`/var/home/u0/a301`). Nesting is the point rather than
  decoration — the home and the runtime dir stay on separate filesystems with
  separate size and inode budgets, so a full home cannot starve the user manager's
  own sockets and the runtime dir cannot be exhausted through the home. Fast, small,
  gone on reboot: a checkout lives there and is disposable, and a working tree that
  does not fit is out of scope for this side rather than a spill to disk.
- **A workload is a systemd user unit of its profile** — a container or a VM —
  running under `user@<uid>.service` because lingering made that manager exist,
  not because anyone logged in. An interactive `sudo machinectl shell` stays
  available as a debugging act and stops being the start path.
- **Simplification outranks performance.** A workload that would want a device
  group, a capability or a privileged device does not get one, and a raw disk, a
  GPU and hardware virtualization are all the same kind of thing: privileges that
  change what a workload can do to the host. A VM therefore runs without hardware
  acceleration, and a build-heavy checkout runs on a small tmpfs. How such a
  privilege would be granted is undefined and outside this record and the
  contract it produces — not deferred work whose shape is known, but a decision
  nobody has made.
- **No schedule reclaims anything, and no quota is enforced.** Reclamation is not
  this side's act at all: it is the store's, on whatever terms that task sets.
- **An unreachable store is a denial of service.** There is no buffer, no pause,
  no local copy that pretends to survive: a store outage stops persistence, and
  the workload fails. Accepted, not mitigated.

## What is not isolation yet

The channel is scoped before the vault's contents are. A workload proves itself by
connecting to its own root-owned socket, and the issuer resolves `uid → workload`
itself, so no workload reaches another's secret through the one path secrets are
handed out ([d257](d257-workload-attestation-and-issuance.md)). What remains mixed
is what the vault holds and how broadly it answers: the vault task
([d129](d129-agent-vault-2.md), [d046](d046-infisical-run.md)) owes a per-workload
scope, and until it answers narrowly the issuer has nothing narrow to relay.

The same pending work supplies the second half of a sessionless unit's
environment. A per-user tmpfs answers the runtime directory and `HOME`; the bus
address a unit would use answers to a workload identity, so it arrives with the
vault's work rather than before it.

Sequencing within the vault is its own to decide. One part of that work is still
research rather than a chosen shape: how to prevent both an evil-maid tamper and
whole-system theft from leaking credentials. Until that research answers, the
vault owes no narrow answer and this record fixes that no part of the module
claims a secret boundary it does not have.

## Consequences

- **The project's promise narrows to what it can hold**: an ephemeral workload is
  isolated by the kernel's user separation, its state is the store's problem, and
  its secrets are safe when the vault says they are.
- **The module's own work is one mechanism deep.** With persistence and privileges
  both expressed as capabilities, what remains is identity plus issuance: create an
  account, let a secret be issued against it, start a unit. The host side performs
  those as four root-owned verbs in one component
  ([d258](d258-workload-manager.md)) — the account, the leaf mount, the user unit,
  the socket — which is small enough to review as a whole, and it is why the
  undefined privileged layer for a _workload_ does not make the contract
  incomplete.
- Performance has no escalation path inside the contract. The three capabilities
  that would buy it — a raw disk, a GPU, a hardware-assisted VM — are all
  privileges the module does not grant, so a workload that needs one is slow or
  impossible here by design rather than by accident.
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

- **Build the encryption or mount layer here.** Three units owning one format and
  one view; gocryptfs-wire owns the crypto and the view, juntapanelas owns the
  bytes, and this module never needs a view of its own.
- **Give the profile a disk-backed home.** A larger working tree at the price of
  a reclaim story, a quota story and a size report — three problems the tmpfs
  deletes.
- **Buffer into the local home while the store is unreachable.** Turns a denial of
  service into silent data loss against a disk that is wiped on reboot.
- **Share one bucket across workloads.** Persistence-side sharing, out of scope,
  and it would blur what the per-workload identity is for.
- **Let the account carry persistence instead of an identity.** A key in a home, a
  mount in a unit file, a group on a path: each makes access ambient, and ambient
  access is exactly what there is then no way to withdraw.
- **Report and reclaim storage from this module.** Duplicates the store's own
  accounting and puts the decision about durable data in the folder that has
  promised to keep none.
- **An interactive shell as the start path.** Leaves no unit to observe, restart
  or stop.
- **Grant the device group to keep full speed.** A group on an otherwise empty
  account, or a capability on top of it, against a design whose first casualty is
  allowed to be performance.
- **Claim secret isolation until the vault provides workload identities.** The
  claim would be false, and nothing would force the vault work to land.

## Verification

Nothing is verified: no helper exists, no unit has been started, and no mount has
been reached. The first confirmations are the host's own inventory and whether a
lingering user manager starts the units at all; both are measurements, not code.
