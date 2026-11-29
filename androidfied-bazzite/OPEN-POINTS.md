---
id: androidfied-bazzite-open-points
type: module-design
status: draft
title: "androidfied-bazzite — what still blocks, most blocking first"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d255]
references: [d252, androidfied-bazzite-spikes, d223, d253, self-hosted-workload-identity]
tags: ["isolation", "bazzite", "profiles", "object-storage", "secrets", "blockers", "draft"]
---

# What still blocks, most blocking first

A ranked register of what the project cannot answer yet, after the rulings in
[d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md). Each entry
states its kind (missing, ambiguous, or over-defined), why it blocks, and what
settles it — it names no mechanism itself. The order is the content: an entry
that changes the answer to another one ranks above it. The reader is whoever
picks the next step of the work rather than the next helper; the contract the
entries sit under is [DESIGN.md](DESIGN.md), and the measurements are
[SPIKES.md](SPIKES.md), numbered in this register's order.

## Status

Draft. Every `(unconfirmed)` requirement in the contract names one of these
entries, and every measurement names one too; an entry leaves the list together
with its `dNNN` record, so the three documents move as one. Questions decided
rather than answered are recorded at the bottom instead of deleted, so the
ranking's reasoning stays checkable. A rank is a judgement about blocking, not a
schedule.

## The ranking

| rank | point                                    | kind      |
| ---- | ---------------------------------------- | --------- |
| 1    | The handshake with the store             | missing   |
| 2    | What the image carries                   | missing   |
| 3    | How a workload's secret reaches its unit | missing   |
| 4    | What a unit has without a session        | missing   |
| 5    | What the helper still is                 | missing   |
| 6    | The bucket's lifecycle                   | missing   |
| 7    | The wipe's shape, and the size report    | ambiguous |
| 8    | What happens offline                     | missing   |
| 9    | Where the unit's tests run               | ambiguous |
| 10   | The class label under Android naming     | ambiguous |

## The handshake with the store

**Kind:** missing — a contract between two units, not a code question.

R6, R7 and R10 rest on three properties of quadronegro's task: compute-free
conditional writes on raw object bytes; an encryption layer whose envelope
re-wraps a data key instead of re-deriving it, so re-keying leaves stored objects
untouched; and per-workload keys so one workload's secret opens one bucket. The
store's own task owns all three and this tree records none of them yet, which is
the point of the entry rather than a suspicion about the store.

The failure modes are all silent rather than loud: a store without conditional
writes accepts both racers; a layer that derives its key from a passphrase makes
re-keying a full re-encryption and portability a re-upload; a key shared across
buckets makes the whole per-workload secret boundary decorative.

**What settles it:** a documented answer from the store's owner to each of the
three, then the probe that verifies the first — two concurrent writers, one key,
both preconditions — and one re-wrap that leaves a stored object's bytes
unchanged. That is M1 and M4, and until they run the contract is an assumption
with good manners.

## What the image carries

**Kind:** missing — a fact about the host, not a decision.

R3, R9 and R15 rest on what a fresh Atomic host already has: a TPM device a
profile can reach, the store's client, a systemd new enough for the user-unit and
`machinectl` behaviour the contract assumes, an enforcing SELinux, and a
subuid/subgid slice allocated at account creation. Each is checkable in an
afternoon and each retires or admits options below: a missing TPM device ends M3's
sealing half before it starts, and a systemd too old for a lingering user manager
ends the start path.

Nothing here needs a ruling, which is why it ranks above the entries that do —
it is the cheapest way to shrink the rest of the list.

**What settles it:** one inventory of a clean host, taken before a helper touched
it. That is M2.

## How a workload's secret reaches its unit

**Kind:** missing.

R8 says one secret per workload; R9 says a user unit runs it. Nothing states the
path between them: an environment value set by the unit, a file the unit reads, a
`systemd` credential, or a call the workload makes to something that holds the
key. Each choice decides who can read the secret — a file in a disposable home is
readable by anything the profile runs, an environment value is visible in `/proc`
to the same, and a credential is visible only to the unit that asked for it.

Two further questions sit inside this one. Where the unseal step runs decides
whether "the workload cannot read another workload's secret" is a property of the
account or only of a convention. And the holder may not be the unit at all: a VM
workload's secret can be handed to it by whatever starts the VM, which puts the
holder outside the profile and changes the answer.

**What settles it:** one ruling on the delivery surface, and the check that
follows it: the unit reaches its bucket, a second process in the same profile
cannot read the secret, and neither can a second profile. That is M3.

## What a unit has without a session

**Kind:** missing.

R9 starts a workload at boot for an account that never logs in, and nothing states
what such a unit inherits: a runtime directory, a bus address, a `HOME`, a usable
environment. A rootless container and a VM each need some of those, and the VM
runs without `/dev/kvm` by decision, so its cost is a figure nobody has measured.
The unit's behaviour when the workload exits non-zero is unstated too, and so is
whether one workload may run more than one unit.

This is where the previous entry's answer gets constrained: a delivery surface
that needs an environment the sessionless unit does not have is not a candidate.

**What settles it:** a measurement rather than a ruling — create the profile,
enable lingering, start both units, reboot, and record which returned and what
each saw. That is M5.

## What the helper still is

**Kind:** missing.

The module's surface shrank with every ruling — no session helper, no grant
table, no mount bookkeeping — and what is left has never been written down as a
list. `profile remove` is required by name (R13), a size report by R12, listing by
R16; creation is implied by every acceptance check and named by none. Everything
else is undeclared, and an undeclared surface is where a helper quietly grows a
`grant` verb back.

**What settles it:** a one-paragraph statement of the verbs and their arguments.
It blocks nothing technically and blocks every review of a new helper, because
there is no baseline to review against.

## The bucket's lifecycle

**Kind:** missing.

R13 keeps `profile remove` off the bucket, which is right and leaves the next
question open: what deletes a bucket, what happens to one when its profile is
re-made under the same account name, and what `profile` listing says about
buckets that are not the account's. With durable state living entirely in
buckets, this is the difference between deleting a scratch home and deleting the
only copy of a workload's work.

**What settles it:** a ruling on the verb that deletes durable data and the
confirmation it demands, plus one line stating that re-creating an account never
touches its bucket.

## The wipe's shape, and the size report

**Kind:** ambiguous.

That a wipe is an operator act is decided. What a wipe _is_ is not: which paths
it covers (the home only, or the container store and image cache with it), what
it leaves, and whether it is a helper verb or a documented procedure. The
companion question is the report R12 needs to make the decision possible — the
number the operator reads before choosing.

**What settles it:** one ruling, then one measurement folded into M5: pull an
image, write scratch data, wipe the way the ruling says, start a unit again, and
record what survived and what came back cheaply. Losing image pulls on every wipe
is a different product from losing only scratch files.

## What happens offline

**Kind:** missing.

Nothing states what a workload does when the store is unreachable: fail and let
the unit restart, buffer into the disposable home and accept the loss, or pause.
The answer interacts with R4 — a buffering workload writes to a disk that can be
wiped under it — and with the unit's restart behaviour from the entry above.

**What settles it:** one ruling, and it is cheap: the store is a network service,
so the failure is not hypothetical.

## Where the unit's tests run

**Kind:** ambiguous.

Every acceptance check in [DESIGN.md](DESIGN.md) needs an account, a user unit, a
TPM or a store, and `./test.sh` runs on dev sandboxes that have none of them. The
unit declares its tests skip loudly off-host, which keeps the sweep green and
also means a broken helper can pass it.

**What settles it:** a ruling on the tier — which checks are pinned in a skipping
test, which are a documented host procedure, and which are measured once and
recorded. Without it the project's verification lives only in a transcript.

## The class label under Android naming

**Kind:** ambiguous.

R17 adopts Android's spelling for the account and pushes the workload class into
a label. Where the label lives decides how an operator answers "which account is
the agent?" — a group suffix, a comment in the bucket name, a directory, or a
lookup table the helper keeps. The last would violate R16.

**What settles it:** a one-line ruling; it blocks nothing but readability.

## Settled by decision

Listed so a later reader does not reopen them: the working tree lives in the
profile's local home and is not an archive · reclamation is an operator act, not
a schedule · quotas exist and stay unenforced · one bucket per workload, no
sharing · the store is raw object storage with conditional writes, and encryption
is its own layer's scope · each workload has its own secret, sealed
machine-bound on purpose, with the wrapped data key making keys portable and
re-keying a re-wrap · a workload runs as a systemd user unit, never an interactive
shell · no device group, and performance is the accepted casualty · profiles are
named Android's way.

Two consequences of those rulings are procedures rather than register entries, and
live where their owner keeps them: recovering a workload's key on a replacement
host or a cleared TPM is a re-wrap performed as a deliberate re-provisioning
(d255), and the sealing mechanism itself is
[self-hosted-workload-identity](../docs/self-hosted-workload-identity.md)'s
subject.

## Removed by the decisions

The questions earlier drafts ranked, kept so nobody reintroduces them: whether
conditional writes are obtainable through a filesystem layer (they are not, and no
layer is used); which encryption layer this project adopts (none — it is the
store task's); how a shared tree is exported to several profiles (it is not: the
farm and the spool are API cases); where the two halves of a split key live (that
was never d255's subject — the requirement is one secret per workload); whether a
workload class gets a device group (it does not); whether a group could grant
host-path access to a directory in another profile's home (no host-path access
exists to grant); the host-side FUSE grant view and its `user_allow_other` line;
the per-grant mount unit; the polkit rule and the session helper; the
`(owner, path, mode)` grant tuple and its listing surface.
