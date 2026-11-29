---
id: androidfied-bazzite
type: module-design
status: draft
title: "androidfied-bazzite — workload isolation as Android-style profiles on Fedora Atomic"
parent: architecture
references: [workload-sandboxing-prior-art, sandbox-helper-env-analysis, d250]
tags: ["isolation", "bazzite", "profiles", "podman", "fuse", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts (Bazzite / Silverblue) through
**dedicated non-wheel user profiles** instead of rootless-container
shenanigans. Each workload class gets its own unprivileged account — the
kernel's existing user separation does the isolation, and podman rootless
runs inside each profile for the container-shaped parts. The helpers this
folder ships create profiles, run sessions in them, and share folders across
them through explicit, revocable grants.

**Status: draft.** The design record is
[d252](../docs/d252-androidfied-bazzite.md) — the goal, the Android concepts
this borrows, the helper inventory and the host-mechanics constraints live
there. No helper is implemented yet.

## Why

The container launcher's mount manifest grew into the hardest problem the
tree owns: every harness dir is a bind to spell and relabel, and the
read-only-parent shapes crun cannot mount into (d250's amendment records the
latest failure). Android solved this same problem at the OS level years ago —
one UID per app, scoped storage, runtime permissions — on hardware far weaker
than a workstation, with a far more hostile app population. This project
copies those concepts onto the hosts the fleet already runs.
