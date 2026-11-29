---
id: androidfied-bazzite
type: module-design
status: draft
title: "androidfied-bazzite — workload isolation as Android-style profiles on Fedora Atomic"
parent: architecture
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d252,
    d250,
    workload-sandboxing-prior-art,
  ]
tags: ["isolation", "bazzite", "profiles", "podman", "object-storage", "fuse", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts through **dedicated non-wheel
user profiles** rather than rootless-container mount shenanigans. Each workload
class gets its own unprivileged account — the kernel's user separation does the
isolating, and rootless podman runs inside the profile for the container-shaped
parts. Durable state lives in object storage, reached through its S3 API; a host
location becomes reachable only through a group the operator adds. This page is
the folder's front door and its status; it is not the contract, which is
[DESIGN.md](DESIGN.md).

## Status

Draft, and no helper is implemented. The contract exists and states the
requirements with `(unconfirmed)` where a mechanism has not been measured;
[OPEN-POINTS.md](OPEN-POINTS.md) ranks what blocks, most blocking first, and
[SPIKES.md](SPIKES.md) carries the measurements that remain, none of them run.
A reader can build against the contract today and cannot exercise it on a host
until the three entries at the top of that ranking are settled.

## Why

The container launcher's mount manifest grew into the hardest problem the tree
owns: every harness dir is a bind to spell and relabel, and the read-only-parent
shapes crun cannot mount into (d250's amendment records that failure).
Android solved this same problem at the OS level years ago — one UID per app,
scoped storage, runtime permissions — on hardware far weaker than a workstation,
with a far more hostile app population. This project copies those concepts onto
the hosts the fleet already runs.

## What lives here

- [DESIGN.md](DESIGN.md) — the contract: what a profile is, where durable state
  lives, how a profile reaches anything outside its home, the host family, the
  four cases that must work, the acceptance checks.
- [OPEN-POINTS.md](OPEN-POINTS.md) — what the contract cannot answer yet, ranked
  by what blocks the most, each entry naming what would settle it.
- [SPIKES.md](SPIKES.md) — the measurements that remain, each with the pass
  criterion it is judged by, and the three questions a decision has retired.
- [d252](../docs/d252-androidfied-bazzite.md) — the decision to start, the trust
  position, the Android concepts that decided something, the rejected
  alternatives.

A helper lands in this folder as one script with its own `lib/` copy of the
shared kernels it uses, and its tests in `tests/`. Nothing here is a resident
service: profiles hand each other files, not calls.

## Boundary

The module owns the profile lifecycle and the catalogue of groups that make a
host location reachable — and with it the one helper surface left, since running
a workload as a profile is the operator's own command. It does not own the
workload API ([workload-api](../docs/container-tooling.md)), the object store, or
the container launchers that consume it: a launcher migrates into a profile and
keeps its own contract, which is why every migration deletes a slice of the
mount manifest rather than rewriting the launcher.
