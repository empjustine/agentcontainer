---
id: gocryptfs-wire
type: module-design
status: draft
title: "gocryptfs-wire — the separable crypto layer"
parent: architecture
references: [d264, juntapanelas, d263, workload-manager, sharing-and-durability]
tags: ["storage", "crypto", "gocryptfs", "encryption", "draft"]
---

# gocryptfs-wire

`gocryptfs-wire` is the crypto layer as a **separate transform**: it seals bytes
into the gocryptfs wire format, so a volume written by it can be opened by
gocryptfs itself, and real gocryptfs can stand in for it while the layer is being
built. It is not part of the object store's format as a requirement — an object
store that stores plaintext is valid — and it does not own replication, keys or
identity.

It does not decide durability or distribution ([juntapanelas](../juntapanelas/README.md)),
workload identity or the key daemon ([workload-manager](../workload-manager/README.md)),
or the legacy pool ([quadronegro](../quadronegro/README.md)). The reader is
whoever builds or replaces the crypto layer; the decision that fixes this shape is
[d264](../docs/d264-gocryptfs-wire-is-a-separable-layer.md).

## Status

Draft. Nothing is implemented. The interim is upstream gocryptfs: the layer's
value is that the wire format, not an implementation, is the contract.

## Placement

The store is byte transparent, so the crypto layer can sit on either side of it —
but only one side is supported:

| placement       | path                                           | verdict                                                                                                                                                                                                                                                                          |
| --------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| above the store | application → gocryptfs → juntapanelas → disks | **supported**: the store replicates ciphertext objects, which are opaque to it                                                                                                                                                                                                   |
| below the store | application → juntapanelas → gocryptfs → disks | **risk case**: gocryptfs is a FUSE filesystem, not an object store; it carries no object identity, scrub or parity semantics, so the durability layer would be replicating a mutable filesystem it cannot verify across domains — a hypothesis to measure when both layers exist |

The distinction matters because durability is the product: a copy that cannot be
verified is a claim, not a copy. The working placement keeps the store's
verify/repair loop on ciphertext it can compare byte for byte; the other side is
not built, and the experiment that would decide it is part of the later work.

## What the layer owns

- The gocryptfs wire format: 18-byte header, 4 KiB blocks with stored per-block
  nonces, AAD binding block number and file id, a volume-level cipher, and the
  gocryptfs name transform.
- A sidecar manifest carrying version, Merkle root, signature and policy.
- An optional ciphertext slot in the object format — an optimization, never a
  requirement for the store.

It does not own the volume key's custody: keys are issued against a workload
identity, and the durability layer never needs one.
