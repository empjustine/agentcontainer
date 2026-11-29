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
    d255,
    d250,
    workload-sandboxing-prior-art,
  ]
tags: ["isolation", "bazzite", "profiles", "podman", "object-storage", "tpm", "systemd", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts through **dedicated non-wheel
user profiles** rather than rootless-container mount shenanigans. Each workload
class gets its own unprivileged account — the kernel's user separation does the
isolating, and rootless podman runs inside the profile for the container-shaped
parts. A workload's home is a fast local directory that is disposable; its
durable state lives in its own object-store bucket, reached through an API under
that workload's own secret; and it runs as a systemd user unit, not as a shell.
This page is the folder's front door and its status; it is not the contract,
which is [DESIGN.md](DESIGN.md).

## Status

Draft, and no helper is implemented. The contract exists and states the
requirements with `(unconfirmed)` where a mechanism has not been measured;
[OPEN-POINTS.md](OPEN-POINTS.md) ranks what blocks, most blocking first, and
[SPIKES.md](SPIKES.md) carries the measurements that remain, none of them run.
A reader can build against the contract today and cannot exercise it on a host
until the store's owner confirms the three properties the contract assumes.

## Why

The container launcher's mount manifest grew into the hardest problem the tree
owns: every harness dir is a bind to spell and relabel, and the read-only-parent
shapes crun cannot mount into (d250's amendment records that failure).
Android solved this same problem at the OS level years ago — one UID per app,
scoped storage, runtime permissions — on hardware far weaker than a workstation,
with a far more hostile app population. This project copies those concepts onto
the hosts the fleet already runs.

## What lives here

- [DESIGN.md](DESIGN.md) — the contract: what a profile is, where its state
  lives, how a workload starts and reaches its data, the host family, the four
  cases that must work, the acceptance checks.
- [OPEN-POINTS.md](OPEN-POINTS.md) — what the contract cannot answer yet, ranked
  by what blocks the most, each entry naming what would settle it.
- [SPIKES.md](SPIKES.md) — the measurements that remain, each with the pass
  criterion it is judged by, and the questions a decision has retired.
- [d252](../docs/d252-androidfied-bazzite.md) — the decision to start, the trust
  position, the Android concepts that decided something, the rejected
  alternatives.
- [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md) — the storage,
  secret and unit decisions, the deliberate machine-bound seal, and the envelope
  that makes keys portable and re-keying cheap.

A helper lands in this folder as one script with its own `lib/` copy of the
shared kernels it uses, and its tests in `tests/`. Nothing here is a resident
service: profiles hand each other data through the store's API, not calls.

## Boundary

The module owns the profile lifecycle and the per-workload secret's delivery —
and with it the one helper surface left, since a workload runs as its own user
unit. It does not own the workload API
([workload-api](../docs/container-tooling.md)), the object store or its encryption
layer, or the container launchers that consume it: a launcher migrates into a
profile and keeps its own contract, which is why every migration deletes a slice
of the mount manifest rather than rewriting the launcher.
