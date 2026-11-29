---
id: androidfied-bazzite-design
type: module-design
status: draft
title: "androidfied-bazzite — the profile and storage contract"
parent: androidfied-bazzite
depends-on: [d252]
references: [d250, workload-api, environments, workload-sandboxing-prior-art, d046, d253]
tags: ["isolation", "bazzite", "profiles", "object-storage", "groups", "podman", "fuse", "contract"]
---

# The profile and storage contract

This document is the single home for the rules the profile helpers obey: what a
profile is, where durable state lives, how a profile reaches anything outside
its own home, and which cases must work. It does not carry the rejected
alternatives or the history — [d252](../docs/d252-androidfied-bazzite.md) owns
those — and it does not rank what is still open: that is
[OPEN-POINTS.md](OPEN-POINTS.md), linked from the requirement it blocks. The
reader is whoever builds or reviews a helper; the trust position comes from
[workload-sandboxing-prior-art](../docs/workload-sandboxing-prior-art.md), and
the mount model these profiles replace is
[d250](../docs/d250-harness-home-roots-and-denylist.md).

## Status

Draft. No helper exists, so every requirement states what the first helpers are
written against rather than describing shipped behavior. A requirement marked
`(unconfirmed)` holds as intent while its mechanism is still undecided, and the
open point that decides it is named beside it.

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
- **R3 — a profile starts empty.** Its account carries its own private group
  and nothing else: no supplementary group, no seeded file, no shell
  convenience. Every later addition is a decision with a reason, and the empty
  default is what makes an addition visible.
- **R4 — the host home is disposable.** `/var/home` is shared, expensive and
  ephemeral. A profile's home is a scratch surface: nothing kept there is
  promised to survive, and no requirement may be satisfied by putting durable
  state in it. What "ephemeral" means as a mechanism — the wipe trigger and
  what it takes with it — is [OPEN-POINTS](OPEN-POINTS.md)'s `What the wipe is`
  entry. `(unconfirmed)`
- **R5 — object storage is the only durable store.** quadronegro object storage
  is the one place state persists ([d253](../docs/d253-pack-compaction-and-cold-storage.md)
  carries the storage decisions it sits under). A profile keeps its durable
  state there and nowhere else.
- **R6 — durable state is reached through the S3 API.** The interface a workload
  uses for persistence is the object store's S3 API. The host mounts no view of
  it: there is no host-side FUSE grant, no per-grant mount unit, no
  `user_allow_other` edit, and no elevated daemon exporting a tree.
- **R7 — POSIX mechanics belong to the workload.** A workload that needs a
  filesystem — locks, atomic rename, memory mapping, a git checkout — mounts its
  own FUSE view of the store from inside its profile, with its own client and
  its own credentials. The host provides the account and the network path; the
  view is the workload's business, and its gaps are the workload's to know.
- **R8 — a host location is reached by group membership, never by a view.** A
  profile starts with no access to any host path outside its own home. Access
  arrives as a supplementary group on the location: the operator adds the group,
  the kernel enforces the mode, and removing the group removes the access. How a
  group spells read-only on a directory — mode bits or a default ACL — is
  [OPEN-POINTS](OPEN-POINTS.md)'s group question. `(unconfirmed)`
- **R9 — a profile's home is unreadable by another profile.** The operator's
  unprivileged shell reads nothing there either: their own home is the one they
  administer, and a profile's home is reached only with elevation.
- **R10 — the session is an operator action.** Running a workload as a profile
  is `sudo machinectl shell <account>@ <command>` — nothing of this module's, no
  helper, no polkit rule, no resident service. What the operator gets for
  observability, environment and logout survival is the operator's affair, and
  the module promises none of it.
- **R11 — creating a profile is one operator command**, and rootless podman runs
  in the fresh profile with no manual subuid/subgid bookkeeping — including in a
  profile made again after its home was wiped.
- **R12 — `profile remove` is a dry-run until `--apply`.** The report names the
  account, its groups and its home; on an ephemeral home the only irreversible
  act is the account and its group memberships.
- **R13 — no helper edits a host file this document does not list.** The list is
  empty as it stands, and it grows with a recorded measurement rather than before
  one.
- **R14 — a helper depends on nothing the image or this folder does not carry.**
  Layering the Atomic image with `rpm-ostree` is not the path.
- **R15 — state reads back from the host.** `profile` answers from accounts,
  group memberships and the home, not from a private bookkeeping file, so no
  stale record can disagree with the kernel.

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
  it, matching R12 and `cleanup/`'s default.

## Cases that must work

The four shapes the contract exists for. Each names the requirements it
exercises, so a mechanism that cannot carry one is rejected before it is built.

- **The checkout.** An `agent` profile works on a repository. Under this
  contract the work is either ephemeral or it rides a workload-mounted view
  (R4, R7), and a git working tree needs the POSIX mechanics object storage does
  not offer — so this case's shape is the open point that outranks every other:
  [OPEN-POINTS](OPEN-POINTS.md)'s primary-case question. It is still the case
  the container manifest fails today, and the one the project is judged on.
- **The reference farm.** A read-only tree the fleet keeps as bare mirrors is
  readable by more than one profile: one group, several members (R8).
- **The spool.** One profile writes, another reads, never the reverse. Whether
  the handoff is a group on a host directory or a prefix in the store is open,
  and the two answer differently for durability (R5, R8).
- **The remote.** A network tree reaches exactly one profile, credential
  included, and no other profile sees it (R6, R7).

## Non-goals

- No defense against a malicious profile. User separation stops accidents and
  injected scripts browsing the wrong directory; it stops no kernel exploit, and
  the survey's verdict on naive sandboxes stands.
- No host-side filesystem view of object storage. A profile that wants POSIX
  semantics builds them inside its own account (R7).
- No graphical session per profile. A profile is a headless workload context.
- No IPC between profiles. There is no binder equivalent, and no resident
  service to carry a call.
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a fresh profile belongs to its own private group and to no other (R3).
- a profile reads nothing outside its own home until a group is added, and stops
  reading it when the group is removed (R8, R9).
- one `profile create` command leaves rootless podman working, before and after
  a home wipe (R11).
- nothing a profile writes to its home survives the wipe, and nothing durable
  was living there (R4, R5).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run, and
no requirement marked `(unconfirmed)` has a measured mechanism behind it. The
open points that decide them are ranked in [OPEN-POINTS.md](OPEN-POINTS.md); a
requirement leaves `(unconfirmed)` in the same change as the record that settles
it, never on the strength of this document alone.
