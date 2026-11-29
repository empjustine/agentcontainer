---
id: d255
type: module-design
status: draft
title: "d255 — androidfied-bazzite: local-disk homes, one bucket per workload, TPM-sealed split keys, and workloads as user units"
parent: androidfied-bazzite
depends-on: [d252]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d223,
    self-hosted-workload-identity,
    android-private-storage-research-plan,
    d020,
    d250,
  ]
tags:
  ["androidfied-bazzite", "storage", "object-storage", "tpm", "encryption", "systemd", "profiles"]
---

# d255 — androidfied-bazzite: local-disk homes, one bucket per workload, TPM-sealed split keys, and workloads as user units

This record settles the questions [d252](d252-androidfied-bazzite.md) left to
measurement, and answers the conditional-write question that decides whether the
answers can stand. It carries the decisions, the evidence behind the one finding
that is a measurement rather than a ruling, and the alternatives rejected. The
contract those decisions produce is
[androidfied-bazzite/DESIGN.md](../androidfied-bazzite/DESIGN.md); what is still
open is
[androidfied-bazzite/OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md).

## Status

Draft. The rulings are the operator's; none has been exercised on a host, and no
helper exists. The conditional-write finding below rests on published upstream
documentation and on [d223](d223-mailbox-profile-nncp-over-object-storage.md)'s
reading of the fleet's store, not on a probe — the probe is M5.

## Decision

- **The workload home is local disk, and it is not an archive.** A profile's
  home sits on the host's local disk, reasonably fast, disposable. Nothing there
  is promised to survive. Operating expectation, stated so it is not
  rediscovered as a failure: an agent does not pull a whole mirror farm into it.
  Anything meant to last lives in object storage.
- **One bucket per workload.** Each workload owns its own bucket in quadronegro
  object storage. Buckets are not shared between workloads, and sharing is out
  of scope rather than merely unimplemented.
- **Credentials are TPM-sealed and split.** A workload's key exists as a
  host-generic prefix plus a workload suffix, and the workload's half reaches it
  as an environment value sealed to the host's TPM. Material that leaks off the
  host — a copied profile home, a stolen env dump, the bucket's ciphertext —
  does not decrypt the store. The main credential owner is the TPM; the backup
  owner is the operator's password manager, for workload data worth keeping.
- **Reclaim is an operator act.** Storage is reclaimed when the operator decides
  to wipe, never on a schedule. Quotas are supported by the filesystem and are
  expensive to enforce, so nothing is enforced; the accepted consequence is that
  a profile can fill shared disk.
- **A workload is a systemd user unit in its profile** — a container or a VM —
  not a shell and not something typed at the operator's terminal. An interactive
  `sudo machinectl shell` stays available as a debugging act, and stops being the
  start path.
- **Naming follows Android.** A profile account is spelled Android's way
  (`u0_a301`), not after the workload class.

## The conditional-write finding

The question asked was whether create-if-absent and update-if-not-changed are
obtainable through gocryptfs or through the fleet's object store. They are
obtainable from the store's API, and not from a filesystem layer above it.

- **The S3 API itself carries both.** `PutObject` takes `If-None-Match` (whose
  only useful value is `*`) for create-if-absent and `If-Match` with an ETag for
  update-if-not-changed; AWS shipped the first in August 2024 and extended
  conditional writes to copy operations in October 2025, and these are ordinary
  request headers rather than a vendor extension.
- **The fleet's documented store has them natively and not through its shim.**
  [d223](d223-mailbox-profile-nncp-over-object-storage.md) records the store's
  native API carrying `if-match` and `if-none-match`, and the S3-compatibility
  subset carrying only Put, Get, Head, Delete and multipart. Through the shim
  both properties are unavailable; that is the difference between a claim
  protocol and a guess.
- **gocryptfs cannot supply them.** It is a FUSE overlay that translates POSIX
  calls onto a backing store and adds encryption, not concurrency. Upstream
  declines to propagate file locks to backing files
  (`rfjakob/gocryptfs` issue #39), and its multi-mount safety — `-sharedstorage`
  in the version that carries it — is built on byte-range locks that an object
  store does not have. Two mounts racing on one file over an object store have no
  mutual exclusion to inherit.
- **rclone adds no coordination.** A `crypt` remote is an encryption wrapper
  whose concurrency properties are exactly its underlying remote's. rclone's own
  `serve s3` makes conditional writes atomic against writes through that server,
  which is serialization inside one process, not a protocol the store enforces.

The consequence is a rule rather than a preference: a workload that needs
create-if-absent or update-if-not-changed has to speak to the store's API. A
filesystem view gives it files, and gives it no such promise — so the
coordination path and the content path are different paths, and a design that
assumes the view carries both is wrong at the point it matters most.

## Consequences

- The checkout stops being a paradox: a working tree lives in the profile's local
  home, is lost on a wipe by design, and reaches durability by being pushed to the
  workload's own bucket. What it costs is that an interrupted session can lose
  uncommitted work, which the operating expectation above makes explicit rather
  than accidental.
- An agent that needs a large read-only tree cannot get it from a shared bucket,
  because nothing is shared. Either each workload pulls its own copy, or the tree
  is a host path reached by group membership — which contradicts a workload
  seeing only its own bucket, and is the sharpest open point this record creates.
- Sealing credentials to a TPM makes a profile's material machine-bound. Moving a
  workload to another host is a re-provisioning act, not a copy, and the password
  manager is the only thing that makes it possible.
- Workloads become observable and restartable through the user manager, which the
  contract gains and the module has to keep: a unit that dies is visible in
  `systemctl --user`, and a workload that must not die needs linger enabled for an
  account that never logs in.
- Device access is the exception to "groups are an implementation detail": a VM
  needs `/dev/kvm`, a GPU workload needs `/dev/dri`, and Linux grants both through
  a group. The empty account of d252 therefore cannot stay empty for a workload
  class that needs a device.
- Unenforced quotas move disk exhaustion from a prevented event to a detected
  one, so the operator needs a size report to decide what to reclaim — otherwise
  the first sign of trouble is a full disk.

## Alternatives rejected

- **Share one bucket across workloads.** Removes the per-workload key boundary
  the split-key scheme exists for, and turns every workload's material into the
  same secret.
- **Automatic reclamation** (age-based sweep, quota-triggered eviction). Deletes
  work the operator did not choose to delete, on a disk that is by definition
  holding the only copy of uncommitted work.
- **Enforce quotas from the start.** The filesystem supports it and the cost is
  paid on every write; for a workstation with a handful of profiles the
  enforcement cost buys less than the size report costs to read.
- **A host-side gocryptfs or rclone mount as the module's mechanism.** d252
  already rejects the host-side view for scoping; this adds that the view cannot
  provide the coordination properties the workload needs either, so the view
  belongs to the workload and the module mounts nothing.
- **An interactive shell as the start path.** Leaves no unit to observe, restart
  or stop, and no place for the sealed credential's unseal step to live.
- **Splitting the key but keeping one owner for both halves.** If the backup
  restores both halves, possession is not split at all; the scheme's only honest
  backup story is that restoring it is a deliberate re-provision on a trusted
  host.

## Verification

Nothing is verified: no helper exists, no unit has been started, and no TPM has
sealed anything in this project. The store's conditional-write behavior has not
been probed — the finding above is documentation plus d223's reading — so M5 in
[SPIKES.md](../androidfied-bazzite/SPIKES.md) is the first measurement, because a
negative answer changes what a workload may rely on.
