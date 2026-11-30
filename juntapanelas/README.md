---
id: juntapanelas
type: module-design
status: draft
title: "juntapanelas — byte-transparent object storage over several disks"
parent: architecture
references: [storage-overlay, sharing-and-durability, files-and-volumes, d263, d264, d265]
tags: ["storage", "object-storage", "replication", "multipath", "draft"]
---

# juntapanelas

`juntapanelas` is the object-storage layer: it takes **opaque bytes**, stores them
as objects, and distributes copies across several disks using object-storage
operations (put, get, copy, delete, list). "Distributed" here means multipathing
and several disks, not availability zones and not a shared filesystem: one host,
several devices, one namespace served over an object API. It is byte
transparent — it never parses an object, so the same layer serves plaintext, an
archive, or ciphertext.

It does not own encryption ([gocryptfs-wire](../gocryptfs-wire/README.md)), does
not own workload identity or keys ([workload-manager](../workload-manager/README.md)),
and does not own the legacy Btrfs pool being drained; its reference notes live
here, from the [design](quadronegro-at-home-design.md) to the
[gap register](quadronegro-gap-register.md).
The reader is whoever builds, operates or restores the store; why it exists at all
is [d265](../docs/d265-juntapanelas-exists-because-quadronegro-could-not-compose.md),
and the shape is [d263](../docs/d263-juntapanelas-is-byte-transparent-object-storage.md).

## Status

Draft, and nothing is built. There is no daemon, scrub, domain map or S3 facade
yet; the Btrfs pool stays as it is until this layer can drain it. It is a
standalone copy unit here — its own folder and node — and whether it should
become its own repository is an open question. The design is
in [the smallest single-node storage
system](storage-overlay.md) and [file-level sharing and per-folder durability
markers](sharing-and-durability.md); the prior art it earned is in
[files, mounts and volumes](files-and-volumes.md).

## Why byte transparency is the contract

Two properties follow from taking bytes and nothing else, and both are load
bearing:

- **Crypto can be placed above the store without touching it.** A ciphertext
  object is an object; a plaintext object is an object. That is what makes the
  [gocryptfs-wire](../gocryptfs-wire/README.md) layer separable, and what lets the
  interim be real gocryptfs while the layer is built. The below-store placement is
  the risk case a later measurement decides.
- **Durability never needs a key.** Straight verified copies, a scrub and a
  repair all run on bytes, so a restorer holding only ciphertext and the manifest
  can still tell whether a copy is intact.

The risk case is crypto below the store (in front of the disks): gocryptfs is a
FUSE filesystem, not an object store, and it does not carry the object identity or
scrub/parity semantics durability needs; it is a hypothesis to verify later, not a
measured impossibility. See
[d264](../docs/d264-gocryptfs-wire-is-a-separable-layer.md).

## Shape

One process boundary, four optional fronts:

| piece         | job                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| object format | one object is bytes plus the optional sidecar manifest; no required header                                           |
| index         | resolve object, copies, state; a SQLite cache over manifests, rebuildable                                            |
| backends      | one `data_dir` per disk, plus a provider class for cold media                                                        |
| durability    | straight verified copies by declared domain, parity over the ciphertext where a folder asks for it, scrub and repair |
| fronts        | the S3 facade for consumers; a POSIX view is a crypto/front layer's job, not this one                                |

The engine never learns what the bytes mean, which is why encryption, archive,
metadata and the POSIX compatibility layer can each land later without a format
change.
