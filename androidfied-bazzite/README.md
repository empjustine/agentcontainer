---
id: androidfied-bazzite
type: module-design
status: draft
title: "androidfied-bazzite — workload isolation as Android-style profiles on Fedora Atomic"
parent: architecture
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-spikes,
    d252,
    d250,
    workload-sandboxing-prior-art,
  ]
tags: ["isolation", "bazzite", "profiles", "podman", "fuse", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts through **dedicated non-wheel
user profiles** rather than rootless-container mount shenanigans. Each workload
class gets its own unprivileged account — the kernel's user separation does the
isolating, and rootless podman runs inside the profile for the container-shaped
parts. The helpers this folder ships create profiles, run sessions in them, and
share folders across them through explicit, revocable grants. This page is the
folder's front door and its status; it is not the contract, which is
[DESIGN.md](DESIGN.md).

## Status

Draft, and no helper is implemented. The contract exists and states the
requirements with `(unconfirmed)` where a mechanism has not been measured; the
measurements themselves are [SPIKES.md](SPIKES.md), none of them run. A reader
can build against the contract today and cannot exercise it on a host until S1
and S2 land.

## Why

The container launcher's mount manifest grew into the hardest problem the tree
owns: every harness dir is a bind to spell and relabel, and the read-only-parent
shapes crun cannot mount into (d250's amendment records that failure).
Android solved this same problem at the OS level years ago — one UID per app,
scoped storage, runtime permissions — on hardware far weaker than a workstation,
with a far more hostile app population. This project copies those concepts onto
the hosts the fleet already runs.

## What lives here

- [DESIGN.md](DESIGN.md) — the contract: what a profile and a grant are, the
  host family, the four cases that must work, the acceptance checks.
- [SPIKES.md](SPIKES.md) — the five measurements that decide the unconfirmed
  requirements, each with the pass criterion it is judged by.
- [d252](../docs/d252-androidfied-bazzite.md) — the decision to start, the trust
  position, the Android concepts that decided something, the rejected
  alternatives.

A helper lands in this folder as one script with its own `lib/` copy of the
shared kernels it uses, and its tests in `tests/`. Nothing here is a resident
service: profiles hand each other files through grants, not calls.

## Boundary

The module owns the profile lifecycle, the session boundary and the grant
machinery. It does not own the workload API
([workload-api](../docs/container-tooling.md)) or the container launchers that
consume it: a launcher migrates into a profile and keeps its own contract,
which is why every migration deletes a slice of the mount manifest rather than
rewriting the launcher.
