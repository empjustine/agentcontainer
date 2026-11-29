---
id: androidfied-bazzite-open-points
type: module-design
status: draft
title: "androidfied-bazzite — what still blocks, most blocking first"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design]
references: [d252, androidfied-bazzite-spikes, d253, d223, d046, d250, workload-api]
tags: ["isolation", "bazzite", "profiles", "object-storage", "groups", "blockers", "draft"]
---

# What still blocks, most blocking first

A ranked register of what the project cannot answer yet, after the decisions
that settled storage, sessions and account shape. Each entry states its kind
(missing, ambiguous, or over-defined), why it blocks, and what settles it —
it names no mechanism itself. The order is the content: an entry that changes
the answer to another one ranks above it. The reader is whoever picks the next
step of the work rather than the next helper; the contract the entries sit under
is [DESIGN.md](DESIGN.md), and the measurements that survive the decisions are
[SPIKES.md](SPIKES.md).

## Status

Draft. Ranked against the three decisions taken on 2026-11-29: object storage is
the only durable store reached through an S3 API, a session is an operator
action (`sudo machinectl shell <account>@ <command>`), and an account starts
empty with its own private group and nothing else. A rank is a judgement about
blocking, not a schedule.

## The ranking

| rank | point                                     | kind                  |
| ---- | ----------------------------------------- | --------------------- |
| 1    | The checkout's footing                    | missing, ambiguous    |
| 2    | A profile's identity at the object store  | missing               |
| 3    | What the wipe is                          | ambiguous             |
| 4    | Disk pressure on a shared, expensive home | missing               |
| 5    | The access model the grants became        | over-defined, missing |
| 6    | The group catalogue and its discipline    | missing               |
| 7    | A FUSE view inside a profile              | missing               |
| 8    | Session facts after the helper is gone    | ambiguous             |
| 9    | Profile naming                            | ambiguous             |
| 10   | The S3 subset, and what happens offline   | missing               |
| 11   | The lifecycle of a disposable home        | missing               |
| 12   | Where the unit's tests run                | ambiguous             |

## The checkout's footing

**Kinds:** missing, ambiguous. **Ranked first** because it decides whether the
other answers matter.

A git working tree needs what object storage does not offer: `flock`, atomic
rename, hard links, memory mapping. `/var/home` has those and by decision keeps
nothing. So the checkout is either ephemeral work published on the way out, or a
workload-mounted view (R7) whose gaps git was never written for.

Nothing in the contract says which, and the two answers disagree about what the
project promises: an ephemeral tree means a crash loses uncommitted work and
only objects survive, while a mounted tree means the workload owns a lock and
rename caveat that git tolerates badly.

**What settles it:** the operator's ruling on where a working tree lives, then a
measurement that a real checkout survives the chosen footing — a clone, a
branch, a rebase, an interrupted commit. Until then no acceptance criterion for
the primary case can be written honestly, and the claim that this replaces
d250's manifest does not hold.

## A profile's identity at the object store

**Kind:** missing.

R5 puts everything durable in quadronegro; nothing says what identity a profile
uses to reach it. Three things are undecided and they constrain each other: which
credential (one per profile, one per workload class, or the operator's), where it
is read from — the home is disposable and there is no other non-ephemeral path
by decision — and what keeps profile A's credential out of profile B's reach
when the credential cannot live in A's home.

The fleet's existing secrets path is the operator's root-side env chain
([d046](../docs/d046-infisical-run.md)); a profile has no vault identity, and
whether a profile gets one is part of this answer.

**What settles it:** a ruling on the credential's owner and its resting place,
plus the check that a second profile cannot read the first one's store access.

## What the wipe is

**Kind:** ambiguous.

R4 says the home is ephemeral; "ephemeral" is not a mechanism. The trigger
(logout, reboot, an explicit reset command, an age-based sweep, a snapshot
rollback), the scope (home only, or the podman store and image cache with it),
and the notice the profile gets before it happens are all unset — and R11's "a
profile made again" presumes a re-creatable state that nobody has described.

**What settles it:** the operator's ruling on the trigger, then one measurement:
start a workload, wipe the way the ruling says, restart it, and record what
survived. The plausible survivor list matters more than the mechanism: image
pulls are the expensive part, and losing them on every wipe makes a profile
unusable in a different way than losing scratch data does.

## Disk pressure on a shared, expensive home

**Kind:** missing.

A shared `/var/home` with several profiles and a container store per profile has
no bound. Nothing states whether the module enforces one — a per-account project
quota, a size report from `profile`, or nothing at all — and the answer changes
whether a wipe exists to reclaim space or only to reset state.

**What settles it:** a ruling on whether the host's filesystem supports quotas
here, and if it does, the quota's order of magnitude. Until then a single image
pull can fill the shared disk, which is the failure the "expensive" in the
decision is about.

## The access model the grants became

**Kind:** over-defined in the old contract, missing in the new one.

The old `(owner, path, mode)` grant with its FUSE view is gone: host-location
access is group membership (R8) and durable data is behind the S3 API (R6). What
survives of the vocabulary is unstated — whether a helper still has a `grant`
noun over group membership, whether the operator simply uses `gpasswd`, and
whether there is any listing surface at all past `id <account>`.

**What settles it:** the same ruling as the group catalogue, taken once: either
a helper owns the operation (and then it needs a data model, a name and a
listing) or the operator owns it (and then the module documents a procedure and
ships no code for it). Both are legitimate; drifting between them is what makes
a half-helper.

## The group catalogue and its discipline

**Kind:** missing.

R8 says access is a group and R3 says a profile starts with only its own private
group, so the catalogue is the whole access system: which groups exist, who
creates them, what each one may read or write, and how read-only is spelled on a
directory (mode bits, or a default ACL on the subtree).

Two consequences need a rule rather than an example: a group that grants
read-only access to a directory inside a private home needs traversal on every
ancestor, which is exactly the exposure a private home exists to prevent; and
without a check, R3's empty start silently decays as groups accumulate.

**What settles it:** a short catalogue with an owner per group, and one
measurement per mode spelling — add the group, read, attempt a write, remove the
group, confirm the read fails.

## A FUSE view inside a profile

**Kind:** missing.

R7 makes a workload-mounted view the only bridge between the profile and the
object store's content as files, so the host has to make that possible: whether
the image carries the client and `fusermount3`, whether a non-login account may
open `/dev/fuse`, and what SELinux makes of a FUSE mount created by a profile.
An unprivileged mount from a session that has no seat and no lingering raises
questions a login shell never asks.

**What settles it:** one measurement on the target host: as the profile, mount a
store view, read a file, write a file, unmount, and record what had to be
granted for each of the four.

## Session facts after the helper is gone

**Kind:** ambiguous.

`sudo machinectl shell <account>@ <command>` is the operator's own command, and
the module promises nothing on top of it (R10). What that command does _not_
obviously give is what two requirements elsewhere still lean on: whether a
non-interactive workload runs as a unit the operator can see and stop, whether
it survives logout, and what environment it sees — the profile's own, or the
operator's.

**What settles it:** a ruling on whether any of those three is a promise of the
project at all. If none is, R10 stands and the observability claim leaves the
contract; if logout survival is a promise, it needs a named mechanism and the
profile needs lingering.

## Profile naming

**Kind:** ambiguous.

The operator's own example names an account `u0_a301`, Android's UID spelling.
The earlier contract asked for the workload class (`agent`, `media`, `scratch`),
and the two cannot both be the account name. One of them is a label: either the
name is the Android convention and the class lives in a comment, a group or a
directory, or the name is the class and the example was shorthand.

**What settles it:** a one-line ruling. It blocks the helper's argument shape,
the group catalogue's naming, and how a log line reads when two profiles run the
same workload.

## The S3 subset, and what happens offline

**Kind:** missing.

R6 says the S3 API without saying which part of it the project may assume
[d223](../docs/d223-mailbox-profile-nncp-over-object-storage.md) records that
the compatibility shim carries Put, Get, Head, Delete and multipart, and not
conditional writes — so a project that needs create-if-absent semantics is
already outside the subset. The same entry covers the offline half: what a
profile does when the store is unreachable, and whether a workload may buffer
locally at all given R4.

**What settles it:** the operator's statement of the operations the store
guarantees, and one ruling on the offline behavior — fail, or buffer into a
disposable home and accept the loss.

## The lifecycle of a disposable home

**Kind:** missing.

`profile remove` is a dry-run until `--apply` (R12), and on a disposable home it
has almost nothing to destroy — which raises the question the contract has not
answered: is there a `reset` distinct from `remove`, does `remove` keep the
account and only wipe the home, and what does a re-create preserve?

**What settles it:** a ruling on the verbs the helper exposes. Two verbs with a
clear split are cheap to write; a `remove` whose only effect is an account that
a re-create immediately makes again is a verb worth deleting.

## Where the unit's tests run

**Kind:** ambiguous.

Every acceptance check in [DESIGN.md](DESIGN.md) needs an account, group
membership, or a `/dev/fuse` mount, and `./test.sh` runs on dev sandboxes that
have none. The unit declares its tests skip loudly off-host, which keeps the
sweep green and also means a broken helper can pass it.

**What settles it:** a ruling on the test tier: which checks are pinned in a
test that skips, which are run as a documented host procedure, and which are
recorded in a decision record as measured once. Without it the project's real
verification lives only in a transcript.

## Removed by the decisions

The over-defined machinery the three decisions deleted, kept here so no later
reader reintroduces it: the host-side FUSE grant view and its
`user_allow_other` line in `/etc/fuse.conf`; the systemd mount unit per grant
and the observability that rode on it; the polkit rule for a session helper and
the session helper itself; the ACL branch for read-write grants; the rule that
helpers were the only place the elevation lives; and the spike entries S1, S2
and S3 in [SPIKES.md](SPIKES.md), which the decisions answered.

## Recorded, nothing waiting on it

- Whether a profile needs a graphical session. The contract excludes it; a
  workload that needs one turns it into a new entry rather than a silent
  extension.
- Whether a profile's device access (a GPU for a `media` class) arrives as a
  group. R8 already covers the shape — a group, nothing bespoke — so this is an
  instance of the catalogue, not its own point.
- Whether Android's naming discipline is worth adopting wholesale. The naming
  entry above is the part that blocks; the rest is taste until a helper wants it.
