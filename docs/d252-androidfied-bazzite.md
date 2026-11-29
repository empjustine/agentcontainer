---
id: d252
type: module-design
status: draft
title: "d252 — androidfied-bazzite: profiles as isolation, object storage as state"
parent: androidfied-bazzite
depends-on: [d250]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d255,
    workload-sandboxing-prior-art,
    workload-api,
    d020,
    d253,
  ]
tags: ["androidfied-bazzite", "isolation", "profiles", "podman", "object-storage"]
---

# d252 — androidfied-bazzite: profiles as isolation, object storage as state

This record starts the project that replaces the fleet's rootless-container
isolation workarounds with OS-level workload profiles on the Fedora Atomic
hosts. It carries the decision, the goal it serves, the trust position it is
built on, and the alternatives it rejected. The rules the helpers obey live in
[androidfied-bazzite/DESIGN.md](../androidfied-bazzite/DESIGN.md), the
measurements that still decide their mechanisms in
[androidfied-bazzite/SPIKES.md](../androidfied-bazzite/SPIKES.md), and what
blocks next in
[androidfied-bazzite/OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md);
this record does not restate any of them. The storage, credential and unit
questions it left to measurement are settled in
[d255](d255-androidfied-bazzite-storage-and-sessions.md).

## Status

Draft. The project has a contract, a ranked list of what blocks, and a
measurement plan; no helper is implemented, so nothing in the contract has been
exercised on a host. Storage, sessions and the account were decided after the
first draft, and this record carries those decisions rather than the draft's.
[androidfied-bazzite/README.md](../androidfied-bazzite/README.md) is the
module's front door.

## Decision

One Fedora Atomic host carries N isolated workload profiles. A profile is a
dedicated unprivileged account; the kernel's user separation — the same
separation Android uses between apps — is the isolation boundary. Container
shaped workloads run under podman rootless inside the profile; everything else
runs directly. Nothing crosses a profile boundary by default. Where a profile's
state lives, how its credential is held and how a workload is started were
settled after this record was written, in
[d255](d255-androidfied-bazzite-storage-and-sessions.md); this record keeps the
decision to start, and that one carries the storage, credential and unit model.

The family the decision covers is every Fedora Atomic host the fleet runs, not
one machine: the Bazzite deck/desk host that also serves as
`local-inference-host`, and each further Atomic node as it joins. The contracts
the helpers hold are in [DESIGN.md](../androidfied-bazzite/DESIGN.md).

## Trust position

The position is the fleet's, stated once in
[workload-sandboxing-prior-art.md](workload-sandboxing-prior-art.md) and only
applied here: the host is trusted, the workloads are not adversarial by intent,
and the boundary exists for accidents. Profiles raise the cost of a mistaken
write or a prompt-injected script browsing the wrong tree; they are not a
defense against a determined attacker, and no document in this module claims
they are.

## Goal

A workload's home is its own real home. The container launcher's mount manifest
(d250) is the symptom this project treats: every host home path a sandbox must
reach had to become a bind with a relabeled source, a container-side spelling,
and a denylist — and the shapes that got simplest to reason about, a read-only
parent above all, are the ones crun cannot mount into. In a profile there is
nothing to manifest, nothing to relabel, and nothing to spell twice.

## The Android concepts that decided something

Three of Android's mechanisms shaped this decision; the rest of the platform's
storage story is context rather than a source of requirements.

- **One UID per app.** Android's app sandbox is a UID, and user separation is
  the boundary no app is trusted to keep. Profiles copy the mechanism, not the
  metaphor: no container is needed for the plain parts of a workload.
- **Scoped storage behind a FUSE view.** A shared tree surfaces to one app
  through a view that carries only the granted mode. Android runs that view
  per-app, inside the app's own mount namespace — and that placement, not the
  view, is the mechanism adopted: a workload that needs filesystem semantics
  mounts its own view of the store from inside its profile, while the host
  mounts nothing for anybody. A host-side view was the first draft's shape and
  it cannot be scoped: FUSE serves one account or, with `allow_other`, every
  account on the host.
- **Runtime permissions.** Grant and revoke are operations on named, kernel-held
  state, and a revoked permission stops working. Profiles keep the operations
  and drop the table: the named state is a group membership on the location, so
  revoking is removal from the group and nothing caches it. What a profile may do
  in the object store is the credential question that
  [OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md) ranks second.

Android's IPC layer is deliberately not copied. There is no binder equivalent
between profiles: a profile hands data to another through the store or through a
group on a host directory — files, not calls — which keeps every helper a
one-shot script instead of a resident service.

## Consequences

- The container launchers keep their mounts until a workload migrates; each
  migration deletes a slice of the manifest. The end state for a migrated
  workload is a launcher with no home-spelled mounts at all: the profile runs as
  an account and the workload's own view, if it needs one, is its own.
- The d250 amendment's accepted silent-loss trade — a missed mount writes into
  an ephemeral rootfs — dissolves for migrated workloads, because the missed
  write lands in the profile's real home. The disk it lands on is disposable by
  decision, so the trade does not vanish, it moves: the loss is now bounded by a
  wipe rule instead of by a missing bind, and that rule is the storage open
  point.
- Durable state has exactly one place to be. `/var/home` is shared, expensive and
  ephemeral, so a profile cannot accidentally treat its home as the store — which
  also means every workload's persistence path is object-storage-shaped, and the
  workloads whose shape is not are the open question ranked first.
- Credential separation becomes structural: one profile's leaked environment
  cannot read another's, because it cannot read another's home. The same
  separation has to be re-earned at the store, since a credential cannot rest in
  a home that is wiped.
- Every profile costs a real account on the host and a slice of a shared disk:
  an identity the operator does not treat as their own.

## Alternatives rejected

- **Deepen the container mount manifest** (d250's shape). The manifest is the
  mechanism this project replaces: its per-mount spelling and relabel costs grow
  with every harness dir, and its read-only-parent shapes fail inside crun
  (d250's amendment).
- **A microVM per workload** (d020's ladder). Stronger boundary, an order of
  magnitude more operational weight, and the fleet's threat model — accidents,
  not adversaries — does not pay for it.
- **Flatpak-style portals.** The right interface shape, but it presumes an app
  packaging ecosystem this fleet does not have; a group on a directory is the
  portal idea reduced to what the kernel already enforces.
- **A host-side FUSE view per grant.** The first draft's mechanism: one FUSE
  mount per grant, made by the operator and recorded as a systemd mount unit.
  It is defeated by its own mount option — FUSE serves a single account unless
  `allow_other` widens it to every account on the host, and the widened form is
  the only one a second profile can read. It also forces a global
  `/etc/fuse.conf` edit and a unit per grant to achieve what one group
  membership achieves. The workload now mounts its own view, and the host mounts
  nothing.
- **A session helper.** A setuid or polkit-guarded command to start a workload
  as a profile. The operator's own `sudo machinectl shell` does the job, so the
  helper would have been an elevation surface with no contract behind it.
- **Name the mechanisms in this record.** An early draft of this record fixed
  the elevation helper, the FUSE binary and the grant bookkeeping before any
  host was measured, and two of the three then contradicted the requirements
  they were there to serve. Mechanisms now enter only through a measurement
  record; the requirements they serve stay mechanism-neutral.

## Verification

Nothing is verified: no helper exists, so no acceptance check in
[DESIGN.md](../androidfied-bazzite/DESIGN.md) has run. The questions this record
left to measurement were settled by decision in
[d255](d255-androidfied-bazzite-storage-and-sessions.md) or stood down, and the
measurements that remain are M1–M6 in
[SPIKES.md](../androidfied-bazzite/SPIKES.md), each with its pass criterion
written before it runs. No requirement marked `(unconfirmed)` has a measured
mechanism behind it.
