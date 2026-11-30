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
    d256,
    d257,
    d258,
    d250,
    d255,
    vault,
    workload-sandboxing-prior-art,
  ]
tags: ["isolation", "bazzite", "profiles", "systemd", "ephemeral", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts through **dedicated non-wheel
user profiles** rather than rootless-container mount shenanigans: an ephemeral
workload isolation helper for applications that are not completely trustworthy.
Each class gets its own unprivileged account — the kernel's user separation does
the isolating, and rootless podman runs inside the profile for the
container-shaped parts — with a small per-user tmpfs for a home at Android's depth
(real holder `/var/home/u0`, tmpfs leaf `/var/home/u0/a301`, so a full home cannot
starve the user manager's own runtime directory), a bucket in
object storage reached by a secret issued against that workload's identity (nothing
is ambient: a workload with no capability reaches no store) and a slow
POSIX-compatible mount, and a systemd user unit as the start path rather than a
shell. Isolation is this side's; persistence is juntapanelas', and crypto is gocryptfs-wire's — units of this tree, not
an outside service — and persistence is a capability rather than a default. Performance
is not handed out at all: a raw disk,
a GPU and hardware virtualization are privileges the contract does not grant. The
privilege the module does hold sits on the host side: one root-owned manager creates
the account, mounts the home, starts the unit and owns the identity socket, and
nothing it starts is privileged.
This page is the folder's front door and its status; it is not the contract, which
is [DESIGN.md](DESIGN.md).

## Status

Draft, and no helper is implemented. The contract exists and states the
requirements with `(unconfirmed)` where a mechanism has not been measured;
[OPEN-POINTS.md](OPEN-POINTS.md) ranks what blocks, most blocking first, and
[SPIKES.md](SPIKES.md) carries the three measurements that remain, none of them
run. One limitation is stated where it stands rather than left implicit: a workload
proves which workload it is over its own root-owned socket
([d257](../docs/d257-workload-attestation-and-issuance.md)), so the channel cannot
be turned on another workload — but what the vault holds is still mixed, and until
it answers narrowly the module buys user separation and not secret isolation.

## Why

The container launcher's mount manifest grew into the hardest problem the tree
owns: every harness dir is a bind to spell and relabel, and the read-only-parent
shapes crun cannot mount into (d250's amendment records that failure).
Android solved this same problem at the OS level years ago — one UID per app,
scoped storage, runtime permissions — on hardware far weaker than a workstation,
with a far more hostile app population. This project copies those concepts onto
the hosts the fleet already runs.

## What lives here

- [DESIGN.md](DESIGN.md) — the contract: what a profile is, what a workload gets,
  where the boundary to persistence runs, the host family, the case that must
  work, the acceptance checks.
- [OPEN-POINTS.md](OPEN-POINTS.md) — what the contract cannot answer yet, ranked
  by what blocks the most, each entry naming what would settle it.
- [SPIKES.md](SPIKES.md) — the measurements that remain, each with the pass
  criterion it is judged by, and the questions a decision has retired.
- [d252](../docs/d252-androidfied-bazzite.md) — the decision to start, the trust
  position, the Android concepts that decided something, the rejected
  alternatives.
- [d256](../docs/d256-androidfied-bazzite-storage-and-sessions.md) — the rulings:
  isolation here and persistence there, a tmpfs home, one key per workload and
  one crypto view per workload, workloads as user units, and what is not isolation
  yet.

A helper lands in this folder as one script with its own `lib/` copy of the
shared kernels it uses, and its tests in `tests/`. Nothing here is a resident
service: profiles hand each other data through the store's API, not calls.

## What arrived with the split

The dotfiles tree's DR-061 moved the workload and pool corpus here, and it is
filed by subject rather than in this folder: `quadronegro/` owns the legacy Btrfs
pool being drained, its declaration, renderer, root deploy and the containers
that write into it; `juntapanelas/` owns the byte-transparent object-storage
layer (multipathing and several disks, not availability zones);
`gocryptfs-wire/` owns the separable crypto layer; `workload-manager/` carries
the proposed manager, attestation and workload identity. This folder keeps the
isolation contract and owns no persistence.

## Boundary

The module owns the profile lifecycle: create a workload, start its unit, delete
it, and nothing that outlives it. It owns no persistence — the bucket, its
encryption, its re-keying, its reclamation and its size are juntapanelas', the
object-store unit, whose own records settle them — and it owns the workload's side of
the secret boundary rather than the vault's: the socket answers for the connecting
uid ([d257](../docs/d257-workload-attestation-and-issuance.md)), while what the
credential is comes from the vault unit ([vault](../vault/README.md),
[d255](../docs/d255-vault-unit.md)), whose narrow answer is the first open point. It
also owns none of
the workload API ([workload-api](../docs/container-tooling.md)) or the container
launchers that consume it: a launcher migrates into a profile and keeps its own
contract, which is why every migration deletes a slice of the mount manifest
rather than rewriting the launcher.
