---
id: androidfied-bazzite-design
type: module-design
status: draft
title: "androidfied-bazzite — the workload isolation contract"
parent: androidfied-bazzite
depends-on: [d252, d255]
references:
  [
    d250,
    d129,
    d223,
    workload-api,
    environments,
    workload-sandboxing-prior-art,
    self-hosted-workload-identity,
  ]
tags: ["isolation", "bazzite", "profiles", "systemd", "ephemeral", "secrets", "contract"]
---

# The workload isolation contract

This document is the single home for the rules the profile helpers obey: what a
profile is, what a workload gets, where the boundary to persistence runs, and
which cases must work. It carries no rejected alternatives — [d252](../docs/d252-androidfied-bazzite.md)
owns the decision to start and [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md)
the rulings — and it does not rank what is still open: that is
[OPEN-POINTS.md](OPEN-POINTS.md), named beside each requirement it blocks. The
reader is whoever builds or reviews a helper; the trust position is
[workload-sandboxing-prior-art](../docs/workload-sandboxing-prior-art.md)'s, and
the mount model these profiles replace is
[d250](../docs/d250-harness-home-roots-and-denylist.md).

## Status

Draft. No helper exists, so every requirement states what the first helpers are
written against rather than describing shipped behavior. A requirement marked
`(unconfirmed)` holds as intent while its mechanism is undecided, and the open
point that settles it is named beside it.

## The one boundary

**Workload isolation is this module's. Workload persistence is quadronegro's.**
Everything that survives a workload — the bucket, its encryption, its re-keying,
its lifecycle, its reclamation, its size — belongs to the other side, and this
folder implements none of it. What crosses is a key per workload and a slow
POSIX-compatible mountpoint, both supplied by the store.

That line is the whole design: **ephemeral by construction**, so nothing here can
grow a persistence feature and nothing on the other side has to know how a
workload is isolated.

## Host family

Profiles are a Fedora Atomic facility. The family is every Fedora Atomic host
the fleet runs: the Bazzite deck/desk host that also serves as
`local-inference-host`, and each further Atomic node as it joins
([environments](../docs/environments-and-variants.md)).

Three invariants of that family carry the design, and a helper checks them rather
than assuming them: `/usr` is an immutable image, SELinux is enforcing, and
`useradd` allocates a subuid/subgid slice per account. Where one is absent the
helper refuses and names it; degradation to a weaker isolation model is not a
path.

## Requirements

- **R1 — a profile is an account.** The isolation boundary is the kernel's user
  separation. A profile is a dedicated unprivileged account, and the plain parts
  of a workload need no container for the boundary to be real.
- **R2 — a profile cannot elevate.** A profile holds no sudo rule, no setuid path
  to another identity, and no membership that administers the host. The operator's
  account stays the only administrative identity.
- **R3 — a profile starts empty but for its user manager.** Its account carries
  its own private group and nothing else except the lingering flag, which lets
  `user@<uid>.service` exist without a login. No device group, no library group, no
  shared group: a workload that would want one loses performance instead (d255).
- **R4 — the profile's home is a small per-user tmpfs.** The user manager gives
  the account a runtime directory and a `HOME` on a per-user tmpfs mount: fast,
  small, and gone on reboot. A checkout lives there and is disposable. A working
  tree that does not fit is outside this side's scope rather than a spill to disk,
  and what a full tmpfs does to a workload is
  [OPEN-POINTS](OPEN-POINTS.md)'s `A full home` entry. `(unconfirmed)`
- **R5 — one bucket per workload, reached by that workload's own key.** Each
  workload has its own bucket in quadronegro object storage, and the account it
  runs as receives the key for that bucket and for no other. Buckets are not
  shared between workloads, and sharing is out of scope.
- **R6 — the store supplies the mountpoint, and the module does not mount.** Each
  workload reaches its bucket through a POSIX-compatible FUSE mountpoint the store
  provides, which belongs to the workload's own user and is slow on purpose.
  Everything behind it — encryption shape, re-keying, bucket lifecycle,
  reclamation, size reporting — is the store's, and this module scopes none of it.
- **R7 — nothing durable is this module's to manage.** A helper creates and
  deletes workloads; it does not list, size, sweep, archive or delete what the
  store holds. A verb that would do so belongs to the other side.
- **R8 — a workload reaches its own bucket and its own home, and no other host
  path.** No access to another workload's bucket, no access to a host path outside
  its home, no host-path data access at all.
- **R9 — a workload is a systemd user unit of its profile**, started as a
  container or a VM under `user@<uid>.service`, so it runs without a login,
  restarts on its own terms, and is observable with `systemctl --user`. An
  interactive `sudo machinectl shell` is a debugging act and never the start
  path.
- **R10 — coordination rides the API, never the mount.** The mount is compatible
  and slow; the store's conditional requests are what make a concurrent write
  correct. A workload that needs create-if-absent or update-if-not-changed asks
  the API.
- **R11 — workload identity is the vault's, and until it lands there is no
  secret isolation.** User separation stops a workload browsing another's files;
  it does not stop one reading another's secret while secrets are mixed. The
  module states that limitation and claims nothing it does not hold
  ([d129](../docs/d129-agent-vault-2.md)). `(unconfirmed)`
- **R12 — an unreachable store is a denial of service.** A workload fails when
  persistence is unreachable. Nothing buffers, pauses, or pretends to survive.
- **R13 — a workload is created and deleted, and deleting is a dry-run until
  `--apply`.** The report names the account, its home and its units; the wanted
  side effect is the deletion, matching `cleanup/`'s default.
- **R14 — no helper edits a host file this document does not list.** The list is
  empty as it stands, and it grows with a recorded measurement rather than before
  one.
- **R15 — a helper depends on nothing the image or this folder does not carry**:
  no `rpm-ostree` layering, and a tool the image lacks is an open point, not an
  installation.
- **R16 — state reads back from the host.** A helper answers from accounts, the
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
- tests live in `androidfied-bazzite/tests/`. A test needing accounts, units or
  root declares itself and skips loudly on a host that lacks them, so `./test.sh`
  stays green on a dev sandbox and no test vanishes silently.
- a helper that changes anything outside its own folder takes `--apply` to do
  it, matching R13 and `cleanup/`'s default.

## The case that must work

An **ephemeral agent workload**, and it is the only one: create the workload,
start its unit, let it work on a checkout in a home that disappears at reboot,
reach the store through the key and mount it was given, then delete the workload
and leave nothing behind. It exercises R1–R13 at once and is the shape every
acceptance check below measures.

The persistence-shaped cases — a shared read-only reference tree, a
one-way spool, a remote mirror — are the other side's. Each is a bucket, a key and
a flow policy inside quadronegro's task, and none of them reaches for a host
path.

## Non-goals

- No defense against a malicious profile on its own host. User separation stops
  accidents and injected scripts browsing the wrong directory; it stops no kernel
  exploit.
- No secret isolation until the vault provides workload identities (R11).
- No persistence: no encryption layer, no re-keying, no bucket lifecycle, no
  reclamation, no size report, no backup (R6, R7).
- No host-side view of object storage beyond the mount the store gives each
  workload, and no host-path data access for a workload at all (R8).
- No shared bucket, no cross-profile mount, and no binder equivalent.
- No graphical session per profile. A profile is a headless workload context.
- No quota, and no schedule that reclaims anything (R7, R12).
- No device group and no hardware acceleration for a workload class (R3).
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a fresh workload belongs to its own private group and to nothing else, with
  lingering the only state added to its account (R3).
- its unit starts at boot without a login and is visible in `systemctl --user`
  (R9).
- it reaches its own bucket through the mount and its key, and neither another
  workload's bucket nor a host path outside its home (R5, R6, R8).
- its checkout does not survive a reboot, and nothing it needed was durable in
  the home (R4).
- deleting the workload removes the account, its home and its units, and the
  bucket is untouched (R7, R13).
- a store outage fails the workload instead of buffering it (R12).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run, and no
requirement marked `(unconfirmed)` has a measured mechanism behind it. The open
points that decide them are ranked in [OPEN-POINTS.md](OPEN-POINTS.md) and the
measurements in [SPIKES.md](SPIKES.md); a requirement leaves `(unconfirmed)` in
the same change as the record that settles it, never on the strength of this
document alone.
