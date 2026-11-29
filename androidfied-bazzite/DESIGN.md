---
id: androidfied-bazzite-design
type: module-design
status: draft
title: "androidfied-bazzite — the profile and storage contract"
parent: androidfied-bazzite
depends-on: [d252, d255]
references:
  [
    d250,
    d223,
    workload-api,
    environments,
    workload-sandboxing-prior-art,
    self-hosted-workload-identity,
    android-private-storage-research-plan,
    d020,
  ]
tags: ["isolation", "bazzite", "profiles", "object-storage", "groups", "podman", "fuse", "contract"]
---

# The profile and storage contract

This document is the single home for the rules the profile helpers obey: what a
profile is, where its state lives, how a workload starts and reaches its data,
and which cases must work. It carries no rejected alternatives — [d252](../docs/d252-androidfied-bazzite.md)
owns the decision to start and [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md)
the storage, credential and unit decisions — and it does not rank what is still
open: that is [OPEN-POINTS.md](OPEN-POINTS.md), named beside each requirement it
blocks. The reader is whoever builds or reviews a helper; the trust position is
[workload-sandboxing-prior-art](../docs/workload-sandboxing-prior-art.md)'s, and
the mount model these profiles replace is
[d250](../docs/d250-harness-home-roots-and-denylist.md).

## Status

Draft. No helper exists, so every requirement states what the first helpers are
written against rather than describing shipped behavior. A requirement marked
`(unconfirmed)` holds as intent while its mechanism is undecided, and the open
point that decides it is named beside it.

## Host family

Profiles are a Fedora Atomic facility. The family is every Fedora Atomic host
the fleet runs: the Bazzite deck/desk host that also serves as
`local-inference-host`, and each further Atomic node as it joins
([environments](../docs/environments-and-variants.md)).

Three invariants of that family carry the design, and a helper checks them
rather than assuming them: `/usr` is an immutable image, SELinux is enforcing,
and `useradd` allocates a subuid/subgid slice per account. Where one is absent
the helper refuses and names it; degradation to a weaker isolation model is not
a path.

## Requirements

- **R1 — a profile is an account.** The isolation boundary is the kernel's user
  separation. A profile is a dedicated unprivileged account, and the plain parts
  of a workload need no container for the boundary to be real.
- **R2 — a profile cannot elevate.** A profile holds no sudo rule, no setuid
  path to another identity, and no membership that administers the host. The
  operator's account stays the only administrative identity.
- **R3 — a profile starts empty but for its start path.** Its account carries its
  own private group and nothing else, except what a workload's declared start
  path requires: the user manager's lingering flag, and the device group a class
  needs (`kvm` for a VM, `dri` for a renderer). Each addition is recorded with the
  reason that made it, so the empty default stays visible as a default.
- **R4 — the home is local disk and is not an archive.** A profile's home is a
  reasonably fast local directory, and it is disposable: nothing kept there is
  promised to survive a wipe. An agent does not pull a whole mirror farm into it.
  What the wipe is and what it takes is [OPEN-POINTS](OPEN-POINTS.md)'s
  `The wipe's shape` entry. `(unconfirmed)`
- **R5 — one bucket per workload, and it is the only durable store.** Each
  workload owns a bucket in quadronegro object storage; that bucket is the one
  place its state persists. Buckets are not shared between workloads, and sharing
  is out of scope.
- **R6 — durable state is reached through the S3 API.** The interface for
  persistence is the object store's S3 API, and the store sees ciphertext. The
  host mounts no view of it for any profile.
- **R7 — content that must be encrypted is encrypted by the workload's side.** A
  workload that wants its own bucket as files mounts an encrypted view inside its
  profile, over its own bucket only, with its own client. Which layer does the
  encrypting — a gocryptfs overlay or rclone's `crypt` — is
  [OPEN-POINTS](OPEN-POINTS.md)'s encryption entry, and neither is settled here.
  `(unconfirmed)`
- **R8 — a credential is TPM-sealed and split.** A workload's key is a
  host-generic prefix plus a workload suffix; the workload receives its half
  sealed to the host's TPM, and unsealing is an act on the host that runs it. The
  guarantee is bounded and stated at its boundary: material that leaves the host
  — a copied home, a stolen environment, the bucket's ciphertext — decrypts
  nothing. A compromise of the running workload on its own host is outside that
  guarantee, and no requirement here claims otherwise. The backup owner is the
  operator's password manager, and restoring it is a deliberate re-provisioning
  on a trusted host.
- **R9 — a workload is a systemd user unit of its profile.** It runs as a
  container or a VM under the profile's user manager, so it is startable,
  observable and stoppable without a login. An interactive `sudo machinectl shell`
  is a debugging act and never the start path. What the unit needs from a
  sessionless user manager is [OPEN-POINTS](OPEN-POINTS.md)'s unit entry.
  `(unconfirmed)`
- **R10 — coordination comes from the API, never from a view.** Create-if-absent
  and update-if-not-changed are the store's conditional requests, and a workload
  that needs either speaks to the API. A filesystem view carries no such promise:
  neither gocryptfs nor rclone supplies one, and the store's S3-compatibility shim
  carries Put, Get, Head, Delete and multipart only
  ([d223](../docs/d223-mailbox-profile-nncp-over-object-storage.md)).
- **R11 — an unprivileged account reads nothing outside its home** except what a
  group grants it. Group membership is an implementation detail of that access,
  not a first-class concept, and a workload sees its own bucket and no other.
  Which host paths still need a group at all is
  [OPEN-POINTS](OPEN-POINTS.md)'s shared-tree entry. `(unconfirmed)`
- **R12 — nothing is reclaimed on a schedule.** Storage is reclaimed when the
  operator wipes, and the module reports what a profile occupies so that decision
  can be made. No quota is enforced, and a profile that fills shared disk is an
  accepted consequence.
- **R13 — `profile remove` is a dry-run until `--apply`, and the bucket is not
  the profile's to delete.** The report names the account, its groups, its home
  and its bucket; removing durable data takes its own explicit act.
- **R14 — no helper edits a host file this document does not list.** The list is
  empty as it stands, and it grows with a recorded measurement rather than before
  one.
- **R15 — a helper depends on nothing the image or this folder does not carry**:
  no `rpm-ostree` layering, and a tool the image lacks is an open point, not an
  installation.
- **R16 — state reads back from the host.** `profile` answers from accounts,
  group memberships, the home and the user manager's units, not from a private
  bookkeeping file.
- **R17 — a profile is named the way Android names one** (`u0_a301`), and the
  workload class is a label the operator keeps, not part of the account name.
  Where that label lives is [OPEN-POINTS](OPEN-POINTS.md)'s naming entry.
  `(unconfirmed)`

## Inherited conventions

Three rules are the tree's, not this module's, and a helper satisfies them
because it is a copy unit:

- one structured log event per action, in the format `log.sh` emits — and the
  unit carries its own copy of the shared kernels it uses, because a unit does
  not import a repo-root script (docs/d113).
- tests live in `androidfied-bazzite/tests/`. A test needing accounts, mounts or
  root declares itself and skips loudly on a host that lacks them, so `./test.sh`
  stays green on a dev sandbox and no test vanishes silently.
- a helper that changes anything outside its own folder takes `--apply` to do
  it, matching R13 and `cleanup/`'s default.

## Cases that must work

The four shapes the contract exists for. Each names the requirements it
exercises, so a mechanism that cannot carry one is rejected before it is built.

- **The checkout.** An `agent` profile works on a repository in its local home,
  loses it to a wipe by design, and reaches durability by pushing to its own
  bucket (R4, R5, R6). The case the container manifest fails today, and the one
  the project is judged on.
- **The reference farm.** A read-only tree the fleet keeps as bare mirrors,
  needed by more than one profile. Under one-bucket-per-workload it has no
  shared home: each workload pulls its own copy, or the tree becomes a host path
  reached by a group, which contradicts R11 — the open point named there.
- **The spool.** One profile writes, another reads, never the reverse. With
  buckets unshared, the handoff is either an export through the API (a copy, not
  a mount) or a host directory by group; the two differ in who holds the durable
  copy (R5, R11).
- **The remote.** A network tree reaches exactly one profile, credential
  included, sealed to the host that runs it (R6, R7, R8).

## Non-goals

- No defense against a malicious profile on its own host. User separation stops
  accidents and injected scripts browsing the wrong directory; it stops no kernel
  exploit, and R8's sealed material protects data that leaves the host, not the
  host itself.
- No host-side filesystem view of object storage. A profile that wants POSIX
  semantics builds them inside its own account (R7).
- No shared bucket, no cross-profile mount, and no binder equivalent: a profile
  hands data to another by copying it.
- No graphical session per profile. A profile is a headless workload context.
- No automatic reclamation, and no enforced quota (R12).
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a fresh profile belongs to its own private group and to nothing beyond its
  class's device group and linger flag (R3).
- a profile reads nothing outside its own home until a group is added, and stops
  reading it when the group is removed (R11).
- one `profile create` command leaves a unit running as the profile — restartable
  after a reboot without a login (R9).
- nothing a profile wrote to its home survives the wipe, the bucket does, and no
  durable state was living in the home (R4, R5, R13).
- a second profile cannot decrypt the first one's bucket given the first one's
  home and environment (R8).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run, and
no requirement marked `(unconfirmed)` has a measured mechanism behind it. The
open points that decide them are ranked in [OPEN-POINTS.md](OPEN-POINTS.md) and
the measurements that would settle them in [SPIKES.md](SPIKES.md); a requirement
leaves `(unconfirmed)` in the same change as the record that settles it, never on
the strength of this document alone.
