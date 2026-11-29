---
id: d257
type: module-design
status: draft
title: "d257 — androidfied-bazzite: the workload manager is the one root-owned side"
parent: androidfied-bazzite
depends-on: [d255, d256]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    androidfied-bazzite-spikes,
    d252,
    d255,
    d256,
    d129,
    d046,
  ]
tags: ["isolation", "bazzite", "profiles", "manager", "privilege", "systemd", "secrets", "draft"]
---

# d257 — the workload manager is the one root-owned side

The module has a privileged side after all, and it is not the one the contract
declined to define. Creating an account, mounting a memory-backed home, starting
another user's manager and answering a secret request are root operations, and one
of them has to happen at every boot with nobody logged in. This record decides that
they belong to exactly one component: a root-owned workload manager.

It sharpens what "no privileged layer" means rather than reversing it. No workload
gets a privilege; the host side has exactly one, and it has a name.

## Four operations leave no choice

- **The account.** Only root writes the account table, and the account _is_ the
  boundary (R1), so creating and deleting a profile is a root act.
- **The leaf mount.** A mount is root's, and the decisive part is not the privilege
  but the memory: the profile's home is a tmpfs, so it does not survive a reboot and
  must be recreated at every boot — when no operator is present and no session
  exists to authorize anything.
- **The user unit.** `user@<uid>.service` is another user's manager, so starting and
  stopping it on that profile's behalf is a root act (R10).
- **The identity socket.** The answer carries the vault credential, which the
  workload's own uid may not read ([d256](d256-workload-attestation-and-issuance.md)),
  so whoever owns the socket runs as root.

## One component, not four escalations

A set of sudo-invoked one-shot helpers satisfies the first three and fails the
fourth: at boot there is no operator, no session and nothing to sudo _from_, while
the leaf mount and the sockets must exist before any profile's unit starts. So the
manager is a system unit that performs the same four verbs on request and again at
boot, idempotently — and it is the only thing in this folder that runs as root.

Its surface is the four verbs and nothing else: create an account, delete an
account, mount and unmount a profile's leaf, start and stop its user unit, and own
its socket. R14's host-file list is exactly what those verbs need — the manager
unit, its socket directory, one holder directory per Android user, and one leaf plus
a per-profile drop-in — and no helper writes a host file outside it.

## The manager is also the socket surface

[d256](d256-workload-attestation-and-issuance.md) decided the channel; this record
decides who runs it. A separate issuer process per workload would have exactly one
caller — the manager, which created the account and the socket — and would add no
privilege boundary, since both sides are root. It would be indirection with one
caller, so the manager owns the sockets itself.

One socket per workload account survives that simplification, because a socket per
uid makes _absence_ meaningful: a provisioned workload's socket exists, a deleted
one's does not, and revocation is the socket being gone rather than a branch in
policy code. Which workload a connection belongs to is still the kernel's answer
from the peer's credentials, cross-checked against the socket the connection
arrived on; nothing in the request is trusted.

## What the manager must not become

- **Not a supervisor.** No restart policy, no scheduling, no container runtime:
  systemd starts and restarts units, and the manager only starts and stops.
- **Not a template engine.** It writes the host files its four verbs need and
  nothing shaped by a workload's own content, so no workload can cause a unit to be
  written on its behalf.
- **Not a ledger.** What it needs it reads back from the account table, the mounts
  and the user manager's units (R16).
- **Not a path to another profile.** It accepts one verb per connection, it learns
  the uid from the kernel, and it has no request shape that names a workload.

## Ordering at boot

The leaf must exist before `user@<uid>.service` starts, or the workload writes into
a disk home and R4 is gone. The manager therefore recreates holders, leaves and
sockets before it starts any profile's unit, and a per-profile drop-in
(`RequiresMountsFor=`) makes a start that bypasses the manager fail closed as well.
Which of the two carries the guarantee, and whether a failed mount is retried, is a
host fact rather than a preference — it is M3's to record.

## Consequences

- The root surface is four verbs in one unit, reviewable as a whole, and the
  contract's claim about a workload's privileges is untouched: profiles hold nothing
  (R2, R3), and a workload process holds nothing.
- One process holds every workload's answers, so a defect there is not confined to
  one profile. The counterweight is that its inputs are narrow — four verbs, no
  arbitrary unit content, identity only from the kernel — and that a per-workload
  process would not have reduced the authority at stake.
- Deleting a profile stops its unit, unmounts its leaf, removes its socket and then
  deletes the account; the holder stays while any sibling leaf under it remains,
  because the holder belongs to the Android user rather than to the app.
- A manager that is down is a denial of service on the same terms as an unreachable
  store (R12): a workload that cannot ask fails, and nothing buffers the request.
- "No privileged layer" now says what it always meant — no workload gets one. The
  host side has exactly one privileged component, its verbs are enumerated above, and
  the undefined group (a raw disk, a GPU, hardware virtualization) stays undefined
  because none of those verbs is about granting a workload anything.

## Alternatives rejected

- **Sudo-invoked one-shot scripts.** No root exists at boot, and four escalations
  spread the surface the manager keeps in one place.
- **A separate issuer process per workload.** One caller, no privilege boundary,
  more moving parts.
- **A polkit rule approving the operator's session.** There is no session at boot,
  which is precisely when the mount and the sockets must be recreated.
- **Per-account `.mount` units written at create time instead of a manager.** A unit
  cannot create the account, own the socket, or stop another user's manager, and a
  generator that writes units runs as root anyway and still cannot answer a request.
- **An operator doing it by hand.** After a reboot every profile would be without a
  home until someone remembered.

## Verification

Nothing is verified: no manager exists, no socket is served, and no boot has been
recorded. The first checks are behavioural — a second uid cannot drive a verb,
deletion stops before it unmounts and unmounts before it deletes, a reboot brings
back the leaf and the socket before any profile's unit starts, and nothing else in
this folder runs as root — and they belong in the module's tests, with only the boot
ordering and the failed-mount behaviour waiting on M3.
