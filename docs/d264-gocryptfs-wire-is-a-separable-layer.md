---
id: d264
type: module-design
status: draft
title: "d264 — the gocryptfs-wire layer is separable, and above the object store is the supported placement"
parent: gocryptfs-wire
references: [gocryptfs-wire, juntapanelas, d263, workload-manager, sharing-and-durability]
tags: ["storage", "crypto", "gocryptfs", "encryption", "placement"]
---

# d264 — the crypto layer is separable

This record moves encryption out of the object format and out of the durability
layer: the crypto transform is its own layer, it speaks the gocryptfs wire
format so upstream gocryptfs can stand in for it, and the supported placement is
**above** the object store. It does not decide the key's custody — keys are
issued against a workload identity — and it does not change the store's byte
transparency ([d263](d263-juntapanelas-is-byte-transparent-object-storage.md)).

## Status

Proposed, and no implementation exists. The interim is upstream gocryptfs. The
placement is a hypothesis: it follows from byte transparency, but it is not
measured until the store and the crypto layer exist.

## Context

d263 as first written put the gocryptfs wire format _inside_ the object format
and a key daemon inside the storage core, which conflated three subjects: the
byte store, the crypto transform, and workload identity. It also assumed a FUSE
mountpoint published by the store, which the object-first design cannot provide
without a front. The owner's rulings separate them: the replication layer is
byte transparent, the crypto layer is separable, and the key daemon is workload
identity rather than persistence.

Two placements are possible because the store takes opaque bytes. Putting crypto
**above** the store means gocryptfs writes ciphertext objects that the store
replicates without parsing them. Putting crypto **below** the store means the
store would sit over a gocryptfs FUSE filesystem, i.e. over a mutable filesystem
with no object identity, scrub or parity semantics. The second is not merely
slower: the durability layer could no longer verify a copy byte for byte, so the
product's central guarantee would be a claim.

## Decision

- **The crypto layer is separate.** Its contract is the gocryptfs wire format:
  18-byte header, 4 KiB blocks with stored per-block nonces, AAD binding block
  number and file id, a volume-level cipher, and the gocryptfs name transform. A
  sidecar manifest carries version, Merkle root, signature and policy.
- **Wire compatibility is the point.** Real gocryptfs can be used as the interim
  implementation, and a replacement that reads and writes the same format
  inherits the data. The layer can be built, tested and swapped without changing
  the store.
- **Above the store is the working hypothesis; below it is the risk case.** The
  store replicates ciphertext objects in the supported placement. Below the
  store, gocryptfs does not respect the durability concerns the store exists to
  serve, so the store would be asked to verify a filesystem it cannot see
  through. That is a hypothesis to verify with a pilot when both layers exist,
  not a measured impossibility.
- **Crypto inside the object format is an optimization, not a requirement.** The
  manifest reserves an optional ciphertext slot and a crypto-version field; a
  store with no crypto at all is valid, and a layer that adds crypto later does
  not force a format change.
- **Key custody is not this layer's and not the store's.** Keys are issued
  against a workload identity by the [workload manager](../workload-manager/README.md);
  neither the crypto layer nor the durability layer holds a key daemon.

## Consequences

The store can be built and verified with plaintext first, and the crypto layer
can land after it. The durability layer never needs a key, so a restorer holding
only ciphertext and the manifest can still verify a copy. The manifest fields
d263 reserves stay useful: the optional ciphertext slot is where the optimization
lands, and the sidecar's version/root/signature are the crypto layer's, not the
store's. Placing crypto below the store would need its own record and a measurement;
this record treats it as the risk case, not a settled impossibility.
