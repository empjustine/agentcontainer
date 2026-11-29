---
id: d255
type: module-design
status: draft
title: "d255 — androidfied-bazzite: local-disk homes, one bucket per workload, per-workload secrets, and workloads as user units"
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

# d255 — androidfied-bazzite: local-disk homes, one bucket per workload, per-workload secrets, and workloads as user units

This record settles what [d252](d252-androidfied-bazzite.md) left to measurement:
where a profile's state lives, what the store must provide, what a workload is
allowed to be, and how it starts. The contract those decisions produce is
[androidfied-bazzite/DESIGN.md](../androidfied-bazzite/DESIGN.md); what is still
open is
[androidfied-bazzite/OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md).

## Status

Draft. The rulings are the operator's; none has been exercised on a host, and no
helper exists. The properties this record assumes of the store are another unit's
scope, stated here as assumptions and checked nowhere yet.

## Decision

- **The workload home is local disk, and it is not an archive.** A profile's
  home sits on the host's local disk, reasonably fast, disposable. Nothing there
  is promised to survive. Operating expectation, stated so it is not rediscovered
  as a failure: an agent does not pull a whole mirror farm into it. Anything meant
  to last lives in object storage.
- **One bucket per workload.** Each workload owns its own bucket in quadronegro
  object storage. Buckets are not shared between workloads, and sharing is out of
  scope rather than merely unimplemented.
- **The store provides raw storage and nothing above it.** quadronegro stores
  unencrypted object bytes and implements the conditional writes a caller needs —
  create-if-absent and update-if-not-changed. It is not where confidentiality
  lives.
- **The encryption layer is quadronegro's scope, not this module's.** A layer of
  the store's own encrypts content; it does not exist yet, and this module neither
  builds it nor chooses it. What this module requires of it is stated in the
  contract: content under a data key, the data key wrapped by a separate
  key-encryption key, so re-keying re-wraps and never re-encrypts the contents,
  and so a workload's key is portable between hosts.
- **The project's job here is to make per-workload secrets possible.** If the
  profile and its unit are correct and secured, whatever runs the workload can
  hand each store the correct secret and no other. How that secret is held,
  sealed and unsealed is [self-hosted-workload-identity](self-hosted-workload-identity.md)'s
  ground; that one secret per workload exists and stays one workload's is this
  module's.
- **Reclaim is an operator act.** Storage is reclaimed when the operator decides
  to wipe, never on a schedule. Quotas are supported by the filesystem and are
  expensive to enforce, so nothing is enforced; the accepted consequence is that
  a profile can fill shared disk.
- **A workload is a systemd user unit in its profile** — a container or a VM —
  not a shell and not something typed at the operator's terminal. It runs under
  `user@<uid>.service`, the user manager for that account, which is the only
  meaning "user unit" carries here. An interactive `sudo machinectl shell` stays
  available as a debugging act and stops being the start path.
- **Simplification outranks performance.** A workload that would need a device
  group to run faster does not get one; a VM runs without hardware acceleration
  rather than adding `kvm` to an otherwise empty account.
- **Naming follows Android.** A profile account is spelled Android's way
  (`u0_a301`), not after the workload class.

## Machine-bound sealing is deliberate, and keys are still portable

Sealing a secret to one host's TPM is a design point, not a side effect: it is
what makes material that leaves the host — a copied home, a stolen environment,
a synced bucket — decrypt nothing. The cost is that possession of the machine is
part of the credential, and that is the trade the design takes on purpose.

Portability is a separate property and it does not come from the seal. It comes
from wrapping: content is encrypted under a data key, and the data key is wrapped
under a key-encryption key. Then moving a workload re-wraps the data key for the
new host, and re-keying the store re-wraps it again — in both cases the
ciphertext is untouched. The tree already carries both halves of that contrast in
[android-private-storage-research-plan](android-private-storage-research-plan.md):
gocryptfs rotates its unlock secret by re-wrapping the master key with the
ciphertext left alone, while rclone's `crypt` derives its key from a password and
therefore cannot re-key without decrypting and re-encrypting everything. A layer
that derives the content key from a passphrase can never satisfy this record;
a layer that wraps a stored data key satisfies it by construction.

The backup in the operator's password manager is the second half of portability:
what it holds is the wrapped data key, so a replacement host, a cleared TPM or a
board swap is a re-wrap rather than a loss. Restoring it is a deliberate
re-provisioning on a trusted host, never an automatic step.

## What this module now assumes of another unit

Stated here so the assumption is a contract rather than a hope, and recorded in
[OPEN-POINTS.md](../androidfied-bazzite/OPEN-POINTS.md) as the handshake still to
be confirmed:

- the store implements compute-free conditional writes on an unencrypted object
  surface, and answers a precondition failure rather than accepting a racy write;
- the encryption layer exposes an envelope — data key plus wrapping key — with
  re-wrap as its only re-key operation;
- a workload's bucket is reachable with that workload's secret and no other.

None of these is this module's to build. All three are this module's to depend on
knowingly.

## Consequences

- The checkout stops being a paradox: a working tree lives in the profile's local
  home, is lost on a wipe by design, and reaches durability by being written to
  the workload's own bucket. The cost is that an interrupted session can lose
  uncommitted work, which the operating expectation makes explicit rather than
  accidental.
- The reference farm and the spool are unaffected by the loss of host-path
  access, because neither was ever a disk export: both are API-shaped, and the
  spool's one-way property comes from issuing a writer's secret to one workload
  and a reader's secret to the other. A data diode built from capability-scoped
  keys is the design; a data diode built from directory permissions would not
  have been worth the account.
- No workload needs a device group, so the empty account of d252 stays empty but
  for the linger flag — at the price of slower VMs and no accelerated renderer
  until an open point says otherwise.
- Sealing being machine-bound turns every move into a re-provisioning act; the
  wrapped data key is what makes that act possible at all.
- Unenforced quotas move disk exhaustion from a prevented event to a detected
  one, so the operator needs a size report to decide what to reclaim.
- A workload's encryption, and therefore its confidentiality, is exactly as good
  as a layer this project does not own — which is why the handshake above is a
  dependency with a name rather than a footnote.

## Alternatives rejected

- **Share one bucket across workloads.** Removes the per-workload secret boundary
  the whole design rests on, and turns every workload's material into the same
  secret.
- **Build the encryption layer in this module.** Two units owning one format, and
  the store would have to know about key management it deliberately does not
  implement; the layer belongs where the store's own task owns it.
- **Derive the content key from a passphrase** (what rclone's `crypt` does). Makes
  re-keying a full re-encryption and portability a re-upload.
- **Automatic reclamation** (age-based sweep, quota-triggered eviction). Deletes
  work the operator did not choose to delete, on a disk that by definition holds
  the only copy of uncommitted work.
- **Enforce quotas from the start.** The filesystem supports it and the cost is
  paid on every write; for a workstation with a handful of profiles the cost buys
  less than a size report costs to read.
- **A host-side gocryptfs or rclone mount as the module's mechanism.** gocryptfs
  is not part of the design; and no FUSE layer above the store supplies the
  conditional writes a workload's coordination needs, so a host-side view would
  be both out of scope and unable to carry the promise.
- **An interactive shell as the start path.** Leaves no unit to observe, restart
  or stop, and no place for the secret's delivery to live.
- **Grant the device group to keep full speed.** A group on an otherwise empty
  account, to buy performance for one class, against a design whose first
  casualty is allowed to be performance.

## Verification

Nothing is verified: no helper exists, no unit has been started, and no store
behaviour has been probed. The three store properties in the handshake are the
first thing to confirm, because a store without conditional writes changes what a
workload may rely on rather than a detail.
