---
id: d263
type: module-design
status: draft
title: "d263 — juntapanelas: byte-transparent object storage, straight copies, multipath and several disks"
parent: juntapanelas
references: [juntapanelas, storage-overlay, sharing-and-durability, quadronegro-gap-register, d264]
tags: ["storage", "object-storage", "durability", "multipath", "s3"]
---

# d263 — juntapanelas

This record fixes the storage core's shape: an object store called `juntapanelas`
that takes opaque bytes, spreads copies over several disks using object-storage
operations, and exposes an S3 facade; "distributed" means multipathing and
several disks, not availability zones. It was written as DR-057 in the dotfiles
tree and reworked here: the crypto layer left the object format, the key daemon
left the storage layer, and the distributed claim narrowed. It does not decide
the crypto placement ([d264](d264-gocryptfs-wire-is-a-separable-layer.md) does)
or the write path and per-folder markers — [file-level sharing and
durability](../juntapanelas/sharing-and-durability.md) owns those. Read it
before reserving a manifest field, because every later layer has to fit behind
the fields the consequences enumerate.

## Status

Proposed, and nothing it describes exists. The Btrfs pool stays as it is until
the new schema drains it; that pool is the legacy system being drained — its
notes are in this unit, from the [design](../juntapanelas/quadronegro-at-home-design.md)
to the [gap register](../juntapanelas/quadronegro-gap-register.md) — with its own
boot/shutdown chain, and this layer has no such chain at all.

## Decision

**Byte transparency is the contract.** The store takes opaque bytes and makes
straight verified copies, counted by distinct declared domain. It never parses an
object, so plaintext, archive bytes and ciphertext are the same problem and no
layer above has to share a format with it.

**Distribution is multipathing plus several disks.** One host, several devices,
one object namespace; a `data_dir` is one device-level domain, and an object is
reachable through more than one path. There is no cluster, no shared filesystem,
no availability-zone model, and no HA claim. Garage is prior art only, not the model: its placement is informative, but it
never detects or prevents corrupted data from being served, so the durability
layer needs an underlayer that does — LUKS or Btrfs data checksums — and it
verifies each object's digest before it replicates or repairs it. Surplus copies
are kept, a copy is deleted only after the destination is acked and named, and
the scrub owns too few, too many and unbalanced. Two
disks in one hub count 1.5 effective copies under the shared-tag rule, not 2.

**The consumer interface is an S3 facade.** Objects go in and out over S3; the
SigV4 subset is ours because `rclone serve s3` is Experimental. A POSIX view is
not this layer's: a workload that needs a path mounts a front of its own, which
is where the [crypto layer](../gocryptfs-wire/README.md) or a plain FUSE adapter
sits.

**Key handling is not storage's.** The store holds no key daemon and no volume
key: keys are issued against a workload identity ([workload-manager](../workload-manager/README.md)),
and the durability layer never needs them.

**Crypto is not a required part of the object format.** An optional ciphertext
slot and a sidecar manifest stay reserved — carrying crypto inside the format is
an optimization, not a constraint — and a store with no crypto at all is valid.
The separable layer is [d264](d264-gocryptfs-wire-is-a-separable-layer.md).

## Consequences

The layers are now independently replaceable: `juntapanelas` (bytes, copies,
scrub, S3), `gocryptfs-wire` (crypto), an optional metadata layer, and the
deferred POSIX compatibility layer. The manifest reserves version, root,
signature, domain, endpoint, medium, weight/effective count, digest, parity,
ack, complete, surplus and epoch, so a later layer can be added without a format
change. The first build target is the copy engine plus scrub; a scrub failure is
reported, never hidden. No boot/shutdown chain is inherited from the Btrfs pool:
the object store is reached over its API, and a write is committed when the
manifest entry lands.

## Untested

No daemon, scrub, domain map or facade exists. The PAR2 limits, Garage rebalance
behaviour, composefs shape and rclone command statuses were checked against
upstream sources; no host was queried, and no second host exists.
