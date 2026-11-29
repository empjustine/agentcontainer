---
id: d259
type: module-design
status: draft
title: "d259 — storage core: gocryptfs wire format, straight copies, degraded domains, an S3 facade"
parent: androidfied-bazzite
references: [sharing-and-durability, storage-overlay, quadronegro-gap-register]
tags: ["storage", "gocryptfs", "durability", "s3", "garage"]
---

# d259 — storage core: gocryptfs, straight copies, degraded domains

This record fixes three inseparable choices of the storage core: the
gocryptfs wire format for the crypto layer, straight verified copies counted by
distinct declared domain for durability, and a K-of-N engine whose
primary/secondary rebalance is Garage's, with an S3 facade over it. It was
written as DR-057 in the dotfiles tree and is still proposed — nothing it
describes exists, and the Btrfs pool stays as it is until the new schema drains
it. It does not decide the POSIX view a container payload sees where one is
needed, or the write path and per-folder markers that decide what is shared —
[file-level sharing and durability
markers](../androidfied-bazzite/sharing-and-durability.md) and [the smallest
single-node storage system](../androidfied-bazzite/storage-overlay.md) own
those; read it before reserving a manifest field, because every later layer has
to fit behind the fields the consequences enumerate.

## Status

Proposed on 2026-11-28 and not in force. No daemon, scrub, domain map or facade
exists.

## Context

The storage research had converged on a gocryptfs-shaped crypto layer but still
carried two incompatible object formats, per-copy nonces justified by
anti-dedupe, HA-style failure domains, a SQLar metadata record, and an
rclone-backend facade. The pool is one host with a Btrfs filesystem, not a set
of independent Garage nodes.

## Decision

The crypto layer is gocryptfs wire-compatible: 18-byte header, 4 KiB blocks with
stored per-block nonces, AAD binding block number and file id, a volume-level
cipher, and the gocryptfs name transform. Version, Merkle root, signature and
policy live in a sidecar manifest. Durability takes opaque bytes, makes straight
verified copies counted by distinct declared domain, and uses Garage-style
primary/secondary rebalance: keep surplus copies, delete only after the
destination is acked and named, and let the scrub own too few, too many and
unbalanced. Domains are S3-compatible endpoints: one per single-disk device, or
per-disk for direct sync plus a combined endpoint for consumers, as two separate
S3 services: an internal sync/repair service for peers and an external consumer
service for workloads. The current Btrfs pool stays as-is and is slowly drained
into the new schema; the Btrfs drain mechanics are out of scope. Separated hosts
are being provisioned but do not exist yet. Independence is graded by an
operator tag rule: shared tags between selected `data_dir`s multiply each
locator by `0.75 ^ shared_tag_count`, so two disks in one hub count 1.5
effective copies, not 2. Production expects that 1.5 tier today; fake
`data_dir`s on lesser devices are for tests and are tagged `test`. This is a
permanently degraded Garage: a single device loss must not lose data when K >=
2; `-single` and `-ack1` are the explicit exceptions; host loss is not covered.
Metadata, if enabled, is a composefs-shaped object committed through the same
ack barrier, deliberately slow, with POSIX metadata compatibility intentionally
discouraged. The facade is S3 over durability, with rclone as the mature client;
`rclone serve s3` is Experimental, so the small SigV4 subset is ours.

## Consequences

The K-of-N engine and scrub become the first build target; crypto, archive and
metadata can be bolted on later only if the manifest already reserves version,
root, signature, domain, endpoint, medium, weight/effective count, digest,
parity, ack, complete, surplus and epoch fields. `effective_target` may be
declared below `copies`; 1.5 is a degraded tier, not `-c2`. No HA is claimed.
Two directories in the current Btrfs pool are one domain, and reaching 2.0
effective copies needs a provisioned host or remote provider.

## Untested

No daemon, scrub, domain map or facade exists. The gocryptfs format, PAR2
limits, Garage rebalance behaviour, composefs shape and rclone command statuses
were checked against upstream sources; no host was queried.
