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
[SPIKES.md](SPIKES.md).

## Status

Draft. Most of what an earlier ranking carried is answered by decision and
recorded at the bottom rather than deleted, so the order's reasoning stays
checkable. A rank is a judgement about blocking, not a schedule.

## The ranking

| rank | point                                    | kind      |
| ---- | ---------------------------------------- | --------- |
| 1    | The handshake with the store             | missing   |
| 2    | How a workload's secret reaches its unit | missing   |
| 3    | What the helper still is                 | missing   |
| 4    | The bucket's lifecycle                   | missing   |
| 5    | The wipe's shape, and the size report    | ambiguous |
| 6    | What happens offline                     | missing   |
| 7    | Where the unit's tests run               | ambiguous |
| 8    | The class label under Android naming     | ambiguous |

## The handshake with the store

**Kind:** missing — a contract between two units, not a code question.

R6, R7 and R10 rest on three properties of quadronegro's task: compute-free
conditional writes on raw object bytes; an encryption layer whose envelope
re-wraps a data key instead of re-deriving it, so re-keying leaves stored objects
untouched; and per-workload keys so one workload's secret opens one bucket. None
of the three exists yet, and this module cannot be built correctly against an
assumption nobody confirmed.

The failure modes are all silent rather than loud: a store without conditional
writes accepts both racers; a layer that derives its key from a passphrase makes
re-keying a full re-encryption and portability a re-upload; a key shared across
buckets makes the whole per-workload secret boundary decorative.

**What settles it:** a documented answer from the store's owner to each of the
three, then the probe that verifies the first — two concurrent writers, one key,
both preconditions — and one re-wrap that leaves a stored object's bytes
unchanged. That is M5 and M2, and until they run the contract is an assumption
with good manners.

## How a workload's secret reaches its unit

**Kind:** missing.

R8 says one secret per workload; R9 says a user unit runs it. Nothing states the
path between them: an environment value set by the unit, a file the unit reads, a
`systemd` credential, or a call the workload makes to something that holds the
key. Each choice decides who can read the secret — a file in a disposable home is
readable by anything the profile runs, an environment value is visible in
`/proc` to the same, and a credential is visible only to the unit that asked for
it.

The unseal step has to live somewhere in that path too, and the place it lands
decides whether "the workload cannot read another workload's secret" is a
property of the account or only of a convention.

**What settles it:** one ruling on the delivery surface, and the check that
follows it: the unit reaches its bucket, a second process in the same profile
cannot read the secret, and neither can a second profile.

## What the helper still is

**Kind:** missing.

The module's surface shrank with every ruling — no session helper, no grant
table, no mount bookkeeping — and what is left has never been written down as a
list. `profile create` and `profile remove` are required by name; a size report is
required by R12; listing is required by R16. Everything else is undeclared, and an
undeclared surface is where a helper quietly grows a `grant` verb back.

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

**What settles it:** one ruling, then one measurement: pull an image, write
scratch data, wipe the way the ruling says, start a unit again, and record what
survived and what came back cheaply. Losing image pulls on every wipe is a
different product from losing only scratch files.

## What happens offline

**Kind:** missing.

Nothing states what a workload does when the store is unreachable: fail and let
the unit restart, buffer into the disposable home and accept the loss, or pause.
The answer interacts with R4 — a buffering workload writes to a disk that can be
wiped under it — and with the unit's restart behaviour.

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
machine-bound on purpose, with the wrapped data key making keys portable ·
a workload runs as a systemd user unit, never an interactive shell · no device
group, and performance is the accepted casualty · profiles are named Android's
way.

## Removed by the decisions

The questions earlier drafts ranked, kept so nobody reintroduces them: whether
conditional writes are obtainable through a filesystem layer (they are not, and no
layer is used); which encryption layer this project adopts (none — it is the
store task's); how a shared tree is exported to several profiles (it is not: the
farm and the spool are API cases); where the two halves of a split key live (that
was never d255's subject — the requirement is one secret per workload); whether a
workload class gets a device group (it does not); the host-side FUSE grant view
and its `user_allow_other` line; the per-grant mount unit; the polkit rule and the
session helper; the `(owner, path, mode)` grant tuple and its listing surface.
