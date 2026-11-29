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
tags: ["isolation", "bazzite", "profiles", "object-storage", "systemd", "secrets", "contract"]
---

# The profile and storage contract

This document is the single home for the rules the profile helpers obey: what a
profile is, where its state lives, how a workload starts and reaches its data,
and which cases must work. It carries no rejected alternatives — [d252](../docs/d252-androidfied-bazzite.md)
owns the decision to start and [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md)
the storage, secret and unit decisions — and it does not rank what is still open:
that is [OPEN-POINTS.md](OPEN-POINTS.md), named beside each requirement it blocks.
The reader is whoever builds or reviews a helper; the trust position is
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
- **R3 — a profile starts empty but for its user manager.** Its account carries
  its own private group and nothing else except the lingering flag, which lets
  `user@<uid>.service` exist without a login. No device group, no library group,
  no shared group: a workload that would want one loses performance instead
  (d255).
- **R4 — the home is local disk and is not an archive.** A profile's home is a
  reasonably fast local directory, and it is disposable: nothing kept there is
  promised to survive a wipe. An agent does not pull a whole mirror farm into it.
  The wipe's trigger and what it takes is
  [OPEN-POINTS](OPEN-POINTS.md)'s `The wipe's shape` entry. `(unconfirmed)`
- **R5 — one bucket per workload, and it is the only durable store.** Each
  workload owns a bucket in quadronegro object storage; that bucket is the one
  place its state persists, and it is reached through an API. Buckets are not
  shared between workloads, and sharing is out of scope.
- **R6 — the store is raw object storage, and the boundary is stated.** quadronegro
  stores unencrypted object bytes and implements the conditional writes a caller
  needs: create-if-absent and update-if-not-changed. Confidentiality is not one of
  its properties, and the layer that provides it belongs to the store's own task,
  not to this module (d255).
- **R7 — confidentiality is the store layer's, on an envelope.** Content is
  encrypted under a data key, and that key is wrapped under a separate
  key-encryption key, so re-keying re-wraps and never re-encrypts the contents,
  and a workload's key moves between hosts by being re-wrapped. This module
  depends on that shape and builds none of it; a layer deriving its content key
  from a passphrase cannot serve, and the handshake that confirms the shape is
  [OPEN-POINTS](OPEN-POINTS.md)'s first entry. `(unconfirmed)`
- **R8 — each workload has its own secret, and no other.** One secret per
  workload reaches that workload and never another's, and it is the identity its
  bucket answers to. How the secret is held and sealed is
  [self-hosted-workload-identity](../docs/self-hosted-workload-identity.md)'s
  ground; how it reaches the profile's unit is
  [OPEN-POINTS](OPEN-POINTS.md)'s secret-delivery entry. `(unconfirmed)`
- **R9 — a workload is a systemd user unit of its profile.** It runs as a
  container or a VM under `user@<uid>.service`, so it starts, restarts and stops
  without a login and is observable with `systemctl --user`. An interactive
  `sudo machinectl shell` is a debugging act and never the start path.
- **R10 — coordination comes from the API, never from a view.** Create-if-absent
  and update-if-not-changed are the store's conditional requests (R6), and a
  workload that needs either speaks to the API. A filesystem layer above the
  store carries no such promise, and none is used.
- **R11 — a workload reads its own bucket and nothing else.** It holds no access
  to a host path outside its own home, no access to another workload's bucket,
  and no host-path data access at all: work that crosses a profile boundary is
  copied through the API under the right secrets. The farm and the spool are
  API-shaped cases, not disk exports.
- **R12 — nothing is reclaimed on a schedule.** Storage is reclaimed when the
  operator wipes, and the module reports what a profile occupies so that decision
  can be made. No quota is enforced, and a profile that fills shared disk is an
  accepted consequence.
- **R13 — `profile remove` is a dry-run until `--apply`, and the bucket is not
  the profile's to delete.** The report names the account, its home and its
  bucket; removing durable data takes its own explicit act.
- **R14 — no helper edits a host file this document does not list.** The list is
  empty as it stands, and it grows with a recorded measurement rather than before
  one.
- **R15 — a helper depends on nothing the image or this folder does not carry**:
  no `rpm-ostree` layering, and a tool the image lacks is an open point, not an
  installation.
- **R16 — state reads back from the host.** `profile` answers from accounts, the
  home and the user manager's units, not from a private bookkeeping file.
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
None of them is a disk export: a workload's data arrives as API calls under its
own secret, and that is the case the design exists for.

- **The checkout.** An `agent` profile works on a repository in its local home,
  loses it to a wipe by design, and reaches durability by writing to its own
  bucket (R4, R5, R10). The case the container manifest fails today, and the one
  the project is judged on.
- **The reference farm.** A read-only tree the fleet keeps as bare mirrors,
  consumed by more than one profile. Each workload reads it through the API under
  its own secret; a shared read-only bucket is a sharing decision, and sharing is
  out of scope (R5, R11).
- **The spool.** One profile writes, another reads, never the reverse. The
  one-way property is a pair of secrets — a writer's and a reader's — not a
  directory's mode, which is the shape this design exists to make possible
  (R8, R11).
- **The remote.** A network tree reaches exactly one profile under its own secret
  (R5, R7, R8).

## Non-goals

- No defense against a malicious profile on its own host. User separation stops
  accidents and injected scripts browsing the wrong directory; it stops no kernel
  exploit, and R7's encryption protects material that leaves the host, not the
  host itself.
- No host-side filesystem view of object storage, and no host-path data access
  for a workload (R11).
- No encryption layer in this module: the format and its key management are the
  store task's scope (R6, R7).
- No shared bucket, no cross-profile mount, and no binder equivalent: a profile
  hands data to another through the API.
- No graphical session per profile. A profile is a headless workload context.
- No automatic reclamation, and no enforced quota (R12).
- No device group and no hardware acceleration for a workload class (R3).
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a fresh profile belongs to its own private group and to nothing else, with
  lingering the only state added to its account (R3).
- a workload's unit survives a reboot and runs without a login (R9).
- a workload reaches its own bucket and neither another workload's bucket nor a
  host path outside its home (R11).
- two concurrent writes through the API resolve by precondition failure, one
  succeeding and one refused (R10).
- nothing a profile wrote to its home survives the wipe, the bucket does, and no
  durable state was living in the home (R4, R5, R13).
- a re-key re-wraps the data key and leaves every stored object untouched (R7).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run, and no
requirement marked `(unconfirmed)` has a measured mechanism behind it. The open
points that decide them are ranked in [OPEN-POINTS.md](OPEN-POINTS.md) and the
measurements in [SPIKES.md](SPIKES.md); a requirement leaves `(unconfirmed)` in
the same change as the record that settles it, never on the strength of this
document alone.
