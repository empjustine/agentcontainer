---
id: d252
type: module-design
status: draft
title: "d252 — androidfied-bazzite: profiles as isolation, grants as storage"
parent: androidfied-bazzite
depends-on: [d250]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-spikes,
    workload-sandboxing-prior-art,
    workload-api,
    d020,
  ]
tags: ["androidfied-bazzite", "isolation", "profiles", "podman", "fuse", "grants"]
---

# d252 — androidfied-bazzite: profiles as isolation, grants as storage

This record starts the project that replaces the fleet's rootless-container
isolation workarounds with OS-level workload profiles on the Fedora Atomic
hosts. It carries the decision, the goal it serves, the trust position it is
built on, and the alternatives it rejected. The rules the helpers obey live in
[androidfied-bazzite/DESIGN.md](../androidfied-bazzite/DESIGN.md) and the
measurements that still decide their mechanisms in
[androidfied-bazzite/SPIKES.md](../androidfied-bazzite/SPIKES.md); this record
does not restate either.

## Status

Draft. The project has a contract and a measurement plan; no helper is
implemented, so nothing in the contract has been exercised on a host. The
requirements and the spike plan are the whole of what exists.
[androidfied-bazzite/README.md](../androidfied-bazzite/README.md) is the
module's front door.

## Decision

One Fedora Atomic host carries N isolated workload profiles. A profile is a
dedicated unprivileged account; the kernel's user separation — the same
separation Android uses between apps — is the isolation boundary. Container
shaped workloads run under podman rootless inside the profile; everything else
runs directly. Folders cross profile boundaries only through explicit,
revocable grants, enforced by the kernel rather than by the workload.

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
  through a view that carries only the granted mode. This is the shape grants
  copy, and it is where the open question sits: Android's FUSE layer runs
  per-app inside the app's own mount namespace, which no first draft of this
  design had. S1 in [SPIKES.md](../androidfied-bazzite/SPIKES.md) measures what
  a host can do with the same shape.
- **Runtime permissions.** Grant, revoke and re-prompt are operations on named
  state, and a revoked permission stops working. Grants copy the operations;
  what "stops working" means for a session already holding one is S4's subject.

Android's IPC layer is deliberately not copied. There is no binder equivalent
between profiles: a profile hands data to another through a granted folder —
files, not calls — which keeps every helper a one-shot script instead of a
resident service.

## Consequences

- The container launchers keep their mounts until a workload migrates; each
  migration deletes a slice of the manifest. The end state for a migrated
  workload is a launcher with no home-spelled mounts at all: the profile's home
  is the state.
- The d250 amendment's accepted silent-loss trade — a missed mount writes into
  an ephemeral rootfs — dissolves for migrated workloads, because the missed
  write lands in the profile's real home.
- Credential separation becomes structural: one profile's leaked environment
  cannot read another's, because it cannot read another's home at all.
- Every profile costs a real account on the host: disk for its home and its
  image store, and an identity the operator can no longer treat as their own.

## Alternatives rejected

- **Deepen the container mount manifest** (d250's shape). The manifest is the
  mechanism this project replaces: its per-mount spelling and relabel costs grow
  with every harness dir, and its read-only-parent shapes fail inside crun
  (d250's amendment).
- **A microVM per workload** (d020's ladder). Stronger boundary, an order of
  magnitude more operational weight, and the fleet's threat model — accidents,
  not adversaries — does not pay for it.
- **Flatpak-style portals.** The right interface shape, but it presumes an app
  packaging ecosystem this fleet does not have; the grant table is the portal
  idea reduced to files and mounts.
- **Name the mechanisms in this record.** An early draft of this record fixed
  the elevation helper, the FUSE binary and the grant bookkeeping before any
  host was measured, and two of the three then contradicted the requirements
  they were there to serve. Mechanisms now enter only through a measurement
  record; the requirements they serve stay mechanism-neutral.

## Verification

Nothing is verified: no helper exists, so no acceptance check in
[DESIGN.md](../androidfied-bazzite/DESIGN.md) has run. The five measurements
that decide the open requirements are S1–S5 in
[SPIKES.md](../androidfied-bazzite/SPIKES.md), each with its pass criterion
written before it runs; each result lands as its own decision record.
