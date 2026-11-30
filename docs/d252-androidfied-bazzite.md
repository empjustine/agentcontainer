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
    d256,
    d257,
    d258,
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
[d256](d256-androidfied-bazzite-storage-and-sessions.md).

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
[d256](d256-androidfied-bazzite-storage-and-sessions.md); this record keeps the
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
  view, is the mechanism adopted: the crypto layer supplies each workload a
  POSIX-compatible view over the store that belongs to the workload's own user, so the host
  mounts nothing on anybody's behalf. A host-side view was the first draft's
  shape and it cannot be scoped: FUSE serves one account or, with `allow_other`,
  every account on the host.
- **Runtime permissions.** Grant and revoke are operations on named, kernel-held
  state, and a revoked permission stops working. Profiles keep the separation
  and drop the table: what a workload may reach is the key it was given for its
  own bucket, and no table sits between. That the key is one workload's rather
  than a mixed secret is the vault's work, and it is the first entry in
  [OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md) for exactly that
  reason; how the key reaches the workload is decided
  ([d257](d257-workload-attestation-and-issuance.md)).

Android's IPC layer is not copied between profiles. A profile hands data to
another through the store — files, not calls — so no profile talks to another. The
exceptions are host-side and privileged: a workload asks a root-owned issuer for
the secret of its own identity over a local socket, and the kernel's statement of
which uid connected is the whole authentication
([d257](d257-workload-attestation-and-issuance.md)); and the workload manager — the
one component that runs as root — creates the account, mounts the home, starts the
unit and owns that socket ([d258](d258-workload-manager.md)).

## Consequences

- The container launchers keep their mounts until a workload migrates; each
  migration deletes a slice of the manifest. The end state for a migrated
  workload is a launcher with no home-spelled mounts at all: the profile runs as
  an account and the workload's own view, if it needs one, is its own.
- The d250 amendment's accepted silent-loss trade — a missed mount writes into
  an ephemeral rootfs — dissolves for migrated workloads, because the missed
  write lands in the profile's real home. That home is a small per-user tmpfs and
  disposable by decision, so the trade does not vanish, it moves: uncommitted
  work is lost on a reboot or a delete, and the module says so rather than
  pretending otherwise.
- Durable state has exactly one place to be. A profile's home is memory-backed
  and emptied by a reboot, so a profile cannot accidentally treat its home as the
  store — which also means every workload's persistence path is
  object-storage-shaped, and the mechanics of that side are juntapanelas' and gocryptfs-wire's.
- File separation is structural: one profile's leaked environment cannot read
  another's, because it cannot read another's home. Secret separation is structural
  on the read path — a workload asks over its own socket and the issuer resolves the
  asking uid itself, so no request reaches another workload's secret — and what is
  not structural yet is the vault's contents: workload secrets stay mixed until the
  vault scopes an answer to one workload, and the module states that instead of
  letting the file separation imply more.
- Every profile costs a real account on the host and a slice of host memory: an
  identity the operator does not treat as their own.

## Alternatives rejected

- **Deepen the container mount manifest** (d250's shape). The manifest is the
  mechanism this project replaces: its per-mount spelling and relabel costs grow
  with every harness dir, and its read-only-parent shapes fail inside crun
  (d250's amendment).
- **A microVM per workload** (d020's ladder). Stronger boundary, an order of
  magnitude more operational weight, and the fleet's threat model — accidents,
  not adversaries — does not pay for it.
- **Flatpak-style portals.** The right interface shape, but it presumes an app
  packaging ecosystem this fleet does not have; a bucket, a key and a mount per
  workload is the portal idea reduced to what the store already provides.
- **A host-side FUSE view per grant.** The first draft's mechanism: one FUSE
  mount per grant, made by the operator and recorded as a systemd mount unit.
  It is defeated by its own mount option — FUSE serves a single account unless
  `allow_other` widens it to every account on the host, and the widened form is
  the only one a second profile can read. It also forces a global
  `/etc/fuse.conf` edit and a unit per grant to achieve what one key and one
  mount already achieve. The crypto layer supplies that view; the host mounts nothing.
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
[d256](d256-androidfied-bazzite-storage-and-sessions.md) or stood down, and the
measurements that remain are M1–M3 in
[SPIKES.md](../androidfied-bazzite/SPIKES.md), each with its pass criterion
written before it runs. No requirement marked `(unconfirmed)` has a measured
mechanism behind it.
