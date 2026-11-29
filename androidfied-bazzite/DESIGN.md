---
id: androidfied-bazzite-design
type: module-design
status: draft
title: "androidfied-bazzite — the profile and grant contract"
parent: androidfied-bazzite
depends-on: [d252]
references: [d250, workload-api, environments, workload-sandboxing-prior-art, d046]
tags: ["isolation", "bazzite", "profiles", "grants", "podman", "fuse", "contract"]
---

# The profile and grant contract

This document is the single home for the rules the profile helpers obey: what a
profile is, what a grant is, where the session boundary runs, and which cases
must work. It does not carry the rejected alternatives or the history — [d252](../docs/d252-androidfied-bazzite.md)
owns those — and it names no mechanism that a measurement has not settled:
those are marked `(unconfirmed)` where they stand and are listed in
[SPIKES.md](SPIKES.md) with the check that decides them. The reader is whoever
builds or reviews a helper; the trust position comes from
[workload-sandboxing-prior-art](../docs/workload-sandboxing-prior-art.md), and
the mount model this contract replaces is [d250](../docs/d250-harness-home-roots-and-denylist.md).

## Status

Draft. No helper exists, so every requirement states what the first helpers are
written against rather than describing shipped behavior. A requirement marked
`(unconfirmed)` holds as intent while the mechanism that satisfies it is still
a measurement; the rest hold whichever mechanism wins.

## Host family

Profiles are a Fedora Atomic facility. The family is every Fedora Atomic host
the fleet runs, not one machine and not a distro guess: the Bazzite deck/desk
host that also serves as `local-inference-host`, and each further Atomic node
as it joins ([environments](../docs/environments-and-variants.md)).

Three invariants of that family carry the design, and a helper checks them
rather than assuming them: `/usr` is an immutable image, SELinux is enforcing,
and `useradd` allocates a subuid/subgid slice per account. Where one is absent
the helper refuses and names it; degradation to a weaker isolation model is not
a path.

## Requirements

- **R1 — a profile is an account.** The isolation boundary is the kernel's user
  separation. A profile is a dedicated unprivileged account, and the plain
  parts of a workload need no container for the boundary to be real.
- **R2 — a profile cannot elevate.** A profile holds no sudo rule, no setuid
  path to another identity, and no membership that administers the host. The
  operator's account stays the only administrative identity.
- **R3 — a profile is named for the work.** Names name the workload class —
  `agent`, `media`, `scratch` — not the harness that happens to run there.
- **R4 — a profile's home is private by default.** Another profile, and the
  operator's unprivileged shell, read nothing in it without a grant. Home mode
  carries this, and a grant never widens an ancestor's mode to reach a
  descendant: traversal itself is part of what a grant provides.
- **R5 — a grant is the only way across.** A grant names its source owner, its
  path and its mode: `(owner, path, mode)`, mode read-only or read-write.
  Absent a grant, nothing crosses.
- **R6 — the kernel enforces the granted mode.** A read-only grant is read-only
  for a workload that opens the file; it is not a promise the workload keeps.
- **R7 — a grant reaches exactly one profile.** A grant made for one profile is
  unreadable by every other profile and by any unprivileged host process.
  `(unconfirmed)` — the mechanism that scopes a view to one account while
  keeping it out of every other account's reach is S1 in [SPIKES.md](SPIKES.md).
- **R8 — paths are keyed canonically.** On a host whose `/home` is a symlink to
  `/var/home`, `grant`, `revoke` and `grants` key on the resolved path, so a
  revoke never misses the grant a create wrote.
- **R9 — revocation is a state change, not a workload behavior.** After
  `revoke`, the next open fails. What happens to a session already holding the
  grant open — its open descriptors, a working directory inside the view — is
  the rule S4 records; until then this contract claims no immediacy beyond new
  opens. `(unconfirmed)`
- **R10 — a remote tree looks like a local folder.** An rclone remote, a network
  share and a host tree arrive inside a profile as the same kind of view, and
  the credential that mounts a remote stays inside the profile that mounts it.
  `(unconfirmed)`
- **R11 — a workload enters a profile only through the session helper.** The
  session is an observable unit that the operator can see and stop, it carries
  the profile's own environment, and it asks the profile for no password. The
  elevation that starts it and the environment it inherits are S2's subject.
  `(unconfirmed)`
- **R12 — creating a profile is one operator command.** After it, rootless
  podman runs inside the fresh profile with no manual subuid/subgid
  bookkeeping.
- **R13 — no helper edits a host file this document does not list.** The list
  grows with a recorded measurement and not before: S1 and S2 name the
  candidates (`user_allow_other` in `/etc/fuse.conf`, a polkit rule for the
  session helper), and neither is adopted while its measurement is open.
- **R14 — helper binaries come with the host image or with this folder.** A
  helper runs on what the image carries or on what the unit provisions itself;
  layering the image with `rpm-ostree` is not the path. Which binaries a helper
  needs is S5's answer. `(unconfirmed)`
- **R15 — `profile remove` is a dry-run until `--apply`.** The report names the
  grants the removal revokes and the state it would delete.
- **R16 — state reads back from the host.** `profile` and `grants` answer from
  accounts, mounts and the units systemd owns, not from a private bookkeeping
  file, so no stale record can disagree with the kernel.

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
  it, matching R15 and `cleanup/`'s default.

## Cases that must work

The four shapes the contract exists for. Each names the requirements it
exercises, so a mechanism that cannot carry one of them is rejected before it
is built.

- **The checkout.** An `agent` profile reads and writes a repository living in
  the operator's home. R5 and R7 together are the hard part: the write crosses
  into a private home without the home becoming readable. This is the case the
  container manifest fails today, and the case the project is judged on.
- **The reference farm.** A read-only tree the fleet keeps as bare mirrors is
  readable by more than one profile. Whether that is one grant per profile or
  one grant fanning out to several is S1's second question.
- **The spool.** One profile writes a folder another reads, never the reverse.
  It is the two-ended shape an `(owner, path, mode)` tuple must express
  without granting more than the handoff needs.
- **The remote.** A network tree reaches exactly one profile, credential
  included, and no other profile sees it (R10).

## Non-goals

- No defense against a malicious profile. User separation stops accidents and
  injected scripts browsing the wrong directory; it stops no kernel exploit,
  and the survey's verdict on naive sandboxes stands.
- No graphical session per profile. A profile is a headless workload context.
- No IPC between profiles. A profile hands data to another through a granted
  folder — files, not calls — which keeps every helper a one-shot script instead
  of a resident service. There is no binder equivalent.
- No phone-side Android integration. The platform is the conceptual source, not
  a runtime dependency.
- No replacement of the workload API for unmigrated workloads. A launcher keeps
  its mounts until its workload moves into a profile (d250, d252).

## Acceptance

The checks that decide whether the contract holds, each in one line for a test:

- a profile reads neither the operator's home nor another profile's home
  without a grant (R4).
- a read-only grant reaches its profile and no other account on the host (R7).
- a revoke stops the next open, and a session's behavior matches the S4 rule
  (R9).
- one `profile create` command leaves rootless podman working in the fresh
  profile (R12).
- the unit passes the repo sweep: its tests, shellcheck and the spec gate.

## Verification

Nothing is verified yet: no helper exists, so no acceptance check has run. The
five measurements that decide the unconfirmed requirements are S1–S5 in
[SPIKES.md](SPIKES.md), and each result lands as a decision record naming the
requirement it settles. A requirement leaves `(unconfirmed)` in the same change
as that record, never on the strength of this document alone.
