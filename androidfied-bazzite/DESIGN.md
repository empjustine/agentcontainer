---
id: androidfied-bazzite-design
type: module-design
status: draft
title: "androidfied-bazzite — the workload isolation contract"
parent: androidfied-bazzite
depends-on: [d252, d256, d257, d258]
references:
  [
    d250,
    d129,
    d223,
    d255,
    d257,
    d258,
    vault,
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
owns the decision to start and [d256](../docs/d256-androidfied-bazzite-storage-and-sessions.md)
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

**Workload isolation is this module's. Workload persistence is juntapanelas'.**
Everything that survives a workload — the bucket, its copies, its lifecycle, its
reclamation, its size — belongs to that unit, and encryption and re-keying belong
to the gocryptfs-wire layer; this folder implements neither. What crosses is a
capability: a secret issued against the workload's identity, which buys a bucket
and a slow POSIX view (gocryptfs-wire's FUSE front over juntapanelas). Both units
are this tree's rather than outside services, and their own records settle their
properties.

The credential that crosses comes from the vault unit ([vault](../vault/README.md),
[d255](../docs/d255-vault-unit.md)): the module owns the channel a secret crosses and
the workload's half of the boundary, never what the vault holds.

That line is the whole design: **ephemeral by construction**, so nothing here can
grow a persistence feature and nothing on the other side has to know how a
workload is isolated.

## Nothing is ambient, everything is a capability

A workload starts with no store access at all — no mount, no bucket, no key, no
network reach into persistence. Persistence becomes available to it as a
**capability**: a secret issued against that workload's identity, which is what the
identity answers to when it hands out a bucket, a key or a mountpoint. The mount and
the S3 API are therefore not defaults a workload is born with; they are what a
granted identity gets.

This is the same shape as the privileges above, and deliberately so: the module's
job is to make an identity real and to let secrets be issued from it, and every
question about what a workload may reach becomes a question about which secret its
identity was given. Nothing is granted to an account, a group, a path or a host.

The consequence is a small and reviewable problem: no ambient access to withdraw,
no per-store configuration to keep in step, and no path by which a workload that
was granted nothing can still reach something. What asks for a capability is one
narrow verb on a socket the workload may connect to and not manage, and the answer
is the kernel's own statement of which uid is asking
([d257](../docs/d257-workload-attestation-and-issuance.md)) — the channel is as
narrow as the grant.

## No privileged workload, and one privileged side

A workload gets no privilege. A raw disk, a GPU, a hardware-virtualization device are
the same kind of thing as a device group: capabilities that change what a workload
can do to the host, in a module whose premise is an empty unprivileged account. No
requirement below depends on one, which is what lets the contract be complete without
it: a workload that would want one runs without it and more slowly.

How a workload would be granted one — which layer holds it, what it asks for, what an
operator approves — is undefined and outside this contract. It is not deferred work
with a shape we already know; it is a decision nobody has made, and it is named here
so that its absence reads as scope rather than as an oversight. A persistence
capability is deliberately the one case that is _not_ in this undefined group: its
subject is a secret issued from an identity, and that is the mechanism the module
works with.

The _host_ side is a different matter, and it is not undefined. Creating an account,
mounting a memory-backed home, starting another user's manager and holding a vault
credential the workload may not read are root operations, and one of them recurs at
every boot with nobody logged in — so exactly one root-owned component performs them
(R18, [d258](../docs/d258-workload-manager.md)). It is privileged; nothing it starts
is. That distinction is the whole of the rule: no workload gets a privilege, the host
side has exactly one component that holds one, and its verbs are enumerated rather
than implied.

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
  shared group, no capability: a workload that would want one loses performance
  instead (d256).
- **R4 — the profile's home is a small per-user tmpfs, at a nested path.** Not the
  user manager's: it sizes only `$XDG_RUNTIME_DIR`. The workload manager mounts a
  sized tmpfs leaf, and it starts `user@<uid>.service` only once the mount it made is
  there, so a missing or failed one stops the workload instead of letting it write
  into a disk home (R18). The shape is Android's: a real, root-owned holder exists per Android user
  (`/var/home/u0`, mode 0700, storing nothing and writable by nobody) and the
  workload's home is a tmpfs leaf under it (`/var/home/u0/a101`), which is what keeps
  the home and `$XDG_RUNTIME_DIR` on separate filesystems with separate size and
  inode budgets — a full home then cannot starve the manager's own sockets, and the
  runtime dir cannot be exhausted through the home. The leaf mount carries a size and
  an inode cap, and the workload's unit carries a memory cap so its tmpfs pages are
  charged to the workload rather than to the host. A checkout lives there and is
  disposable; performant disk access is a privileged layer this contract does not
  define, so a working tree that does not fit is out of scope rather than a spill to
  disk. `(unconfirmed)`
- **R5 — no persistence by default; persistence is a capability.** A workload
  starts with no store access: no mount, no bucket, no key. Persistence becomes
  available only as a capability granted to its identity, and a grant names that
  workload and no other.
- **R6 — a granted workload reaches its own bucket through a secret issued from
  its identity.** The store answers the secret with a bucket; the manager issues the key against
  that identity, and gocryptfs-wire supplies a POSIX-compatible view that belongs
  to the workload's own user over juntapanelas. The module mounts nothing and
  stores nothing.
  Encryption shape and re-keying are gocryptfs-wire's; bucket lifecycle,
  reclamation and size reporting are juntapanelas'; this module scopes none of it.
- **R7 — a capability is issued over an attested socket, and the request names
  nobody.** A root-owned issuer owns `/run/agentcontainer/identity/<uid>.sock`
  (directory 0700, socket 0600 to that uid); it reads the peer's credentials from
  the kernel, resolves `uid → workload` itself, and asks the agentcontainer vault
  for that workload's secrets only. The request carries no identity — a client that
  could name a workload could forge the name — and the issuer refuses a uid that is
  not a provisioned workload account. A secret is never shared between workloads,
  stored in an account, or granted to a group, a path or a host. Until the vault
  answers narrowly, no capability can be scoped and the module grants nothing — so
  user separation stops a workload browsing another's files without stopping it
  reading another's secret
  ([d129](../docs/d129-agent-vault-2.md), [d257](../docs/d257-workload-attestation-and-issuance.md)).
  `(unconfirmed)`
- **R8 — nothing durable is this module's to manage.** A helper creates and
  deletes workloads; it does not list, size, sweep, archive or delete what the
  store holds. A verb that would do so belongs to the other side.
- **R9 — a granted workload reaches its own home and its own bucket, and no
  other host path.** No access to another workload's bucket, no access to a host
  path outside its home, no host-path data access at all.
- **R10 — a workload is a systemd user unit of its profile**, started as a
  container or a VM under `user@<uid>.service`, so it runs without a login,
  restarts on its own terms, and is observable with `systemctl --user`. An
  interactive `sudo machinectl shell` is a debugging act and never the start
  path.
- **R11 — coordination rides the API, never the mount.** The mount is compatible
  and slow; the store's conditional requests are what make a concurrent write
  correct. A workload that needs create-if-absent or update-if-not-changed asks
  the API.
- **R12 — an unreachable store is a denial of service.** A workload fails when
  its capability cannot be used. Nothing buffers, pauses, or pretends to survive.
- **R13 — a workload is created and deleted, and deleting is a dry-run until
  `--apply`.** The report names the account, its home and its units; the wanted
  side effect is the deletion, matching `cleanup/`'s default.
- **R14 — no helper edits a host file this document does not list.** The list holds
  what R18's four verbs need and nothing else: the manager unit, the socket
  directory, one holder directory per Android user, and one leaf plus one per-profile
  drop-in. It grows only with a recorded measurement.
- **R15 — a helper depends on nothing the image or this folder does not carry**:
  no `rpm-ostree` layering, and a tool the image lacks is an open point, not an
  installation.
- **R16 — state reads back from the host.** A helper answers from accounts, the
  home and the user manager's units, not from a private bookkeeping file.
- **R17 — a profile is named the way Android names one** (`u0_a301`), and the
  workload class is a label the operator keeps, not part of the account name. The
  home path reuses both numbers (`/var/home/u0/a301`), so the account, its home and
  Android's own `/data/data/<pkg>/files` layout all read as one thing. Where the
  class label lives is [OPEN-POINTS](OPEN-POINTS.md)'s naming entry.
  `(unconfirmed)`
- **R18 — one root-owned manager is the whole privileged side.** Creating and
  deleting an account, mounting and unmounting a leaf, starting and stopping
  `user@<uid>.service`, and owning the identity sockets are the four things root is
  for, and one system unit performs all of them — on request and again at every
  boot, since a memory-backed home does not survive one and no operator is there to
  mount it ([d258](../docs/d258-workload-manager.md)). It holds the vault credential
  a workload may not read, it learns which workload is asking from the kernel rather
  than from the request, and it writes only the host files R14 lists. No setuid
  helper, no polkit rule, no sudoers line, no capability — and no workload process
  runs with a privilege.

## Inherited conventions

Three rules are the tree's, not this module's, and a helper satisfies them
because it is a copy unit:

- one structured log event per action, in the format `log.sh` emits — and the
  unit carries its own copy of the shared kernels it uses, because a unit does
  not import a repo-root script (docs/d113).
- tests sit beside their subject in `androidfied-bazzite/` as `*.test.sh`. A test needing accounts, units or
  root declares itself and skips loudly on a host that lacks them, so `./test.sh`
  stays green on a dev sandbox and no test vanishes silently.
- a helper that changes anything outside its own folder takes `--apply` to do
  it, matching R13 and `cleanup/`'s default.

## The case that must work

An **ephemeral agent workload**, and it is the only one: create the workload,
start its unit, let it work on a checkout in a home that disappears at reboot,
reach the store when — and only when — its identity was granted a capability, then
delete the workload and leave nothing behind. It exercises R1–R13 at once and is
the shape every acceptance check below measures. The ungranted half of it matters as
much as the granted half: the same workload with no capability reaches no store at
all, and that is the default rather than a misconfiguration.

The persistence-shaped cases — a shared read-only reference tree, a
one-way spool, a remote mirror — are the other side's. Each is a bucket, a key and
a flow policy inside juntapanelas' task, and none of them reaches for a host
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
- No privilege, including persistence by default: a raw disk, a GPU, hardware
  virtualization, a FUSE mount and an S3 credential are all capabilities the
  contract does not hand out (R5, and the sections above).
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a fresh workload belongs to its own private group and to nothing else, with
  lingering the only state added to its account (R3).
- a workload with no capability reaches no store at all, and one that was granted
  one reaches its own bucket and neither another workload's nor a host path
  outside its home (R5, R6, R9).
- a second uid cannot open the identity socket, a request naming another workload
  obtains nothing, and no secret appears in the workload's environment or its home
  (R7).
- its unit starts at boot without a login, started by the manager once the leaf it
  mounted exists, and is visible in `systemctl --user` (R10, R18).
- the manager is the only thing that runs as root, its four verbs are the only host
  operations anything performs, and no workload process holds a privilege (R18).
- its checkout does not survive a reboot, and nothing it needed was durable in
  the home (R4).
- filling its home until writes fail leaves `$XDG_RUNTIME_DIR` usable, the user
  manager alive and the workload the first casualty; writing into the holder
  directory fails for the account (R4).
- it holds no device group, no capability and no raw disk, and every workload it
  runs works under that limit (R3).
- deleting the workload removes the account, its home and its units, and the
  bucket is untouched (R8, R13).
- a store outage fails the workload instead of buffering it (R12).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run, and no
requirement marked `(unconfirmed)` has a measured mechanism behind it. The open
points that decide them are ranked in [OPEN-POINTS.md](OPEN-POINTS.md) and the
measurements in [SPIKES.md](SPIKES.md); a requirement leaves `(unconfirmed)` in
the same change as the record that settles it, never on the strength of this
document alone.
