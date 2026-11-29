---
id: androidfied-bazzite-open-points
type: module-design
status: draft
title: "androidfied-bazzite — what still blocks, most blocking first"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d255]
references: [d252, androidfied-bazzite-spikes, d223, d253, d020, self-hosted-workload-identity]
tags: ["isolation", "bazzite", "profiles", "object-storage", "tpm", "blockers", "draft"]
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

Draft. Ranked after the storage, credential and unit decisions; the entries that
shaped an earlier ranking and are now answered are recorded at the bottom rather
than deleted, so the order's reasoning stays checkable. A rank is a judgement
about blocking, not a schedule.

## The ranking

| rank | point                                            | kind               |
| ---- | ------------------------------------------------ | ------------------ |
| 1    | What the store actually promises                 | missing            |
| 2    | The split key's real split                       | ambiguous          |
| 3    | The encryption layer over an object store        | missing, ambiguous |
| 4    | What a systemd user unit needs without a session | missing            |
| 5    | TPM recovery, and the second node                | missing            |
| 6    | Shared trees now that buckets are not shared     | missing            |
| 7    | The bucket's lifecycle                           | missing            |
| 8    | What happens offline                             | missing            |
| 9    | The class label under Android naming             | ambiguous          |
| 10   | Where the unit's tests run                       | ambiguous          |

## What the store actually promises

**Kind:** missing — documentation exists, a probe does not.

R10 makes create-if-absent and update-if-not-changed the coordination primitives,
and [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md) records what
is known: the S3 API carries both as request headers, the store the tree
documents carries them natively and not through its S3-compatibility shim
([d223](../docs/d223-mailbox-profile-nncp-over-object-storage.md)), and no
filesystem layer above the store supplies them.

What is not established is which surface a workload in this project will actually
be speaking to, and whether the distributed store behind quadronegro implements
the headers at all. Every other entry's answer moves with this one: a store
without conditional writes turns every "write the state file" into a last-writer
wins race, and turns the spool into a protocol with no fence.

**What settles it:** two concurrent writers against one key, twice — once with
`If-None-Match: *`, once with `If-Match` and a stale ETag — recording which of the
two requests succeeds and which errors. That is M5, and it is the first
measurement because a negative answer changes the design rather than a detail.

## The split key's real split

**Kind:** ambiguous.

R8 states the scheme as a host-generic prefix plus a workload suffix, with the
workload's half arriving sealed to the TPM. Three things are unstated and the
guarantee depends on all three: which half the workload actually holds at run
time, where the other half is assembled (an unseal step inside the unit, a helper
called by it, a host-side agent), and what an environment variable can even carry
— a sealed blob is not a key, so something must unseal it before the workload can
use it.

The claim in d255 is deliberately bounded: material that leaves the host decrypts
nothing. Read as "a compromised workload cannot decrypt its own bucket", the same
sentence would be false, because a running workload necessarily holds a usable
key. The entry blocks because a scheme whose halves are not located cannot be
reviewed, and because the tempting fix — putting both halves in the sealed blob —
deletes the split it was introduced for.

**What settles it:** a written account of the two halves and the unseal step, and
the matching tests: a copied home plus a stolen environment decrypts nothing on a
second host, while the unit that owns them still reaches its bucket.

## The encryption layer over an object store

**Kind:** missing, ambiguous.

R7 requires the workload to encrypt its own content before it leaves the profile,
and leaves the layer open. The two candidates in the tree's own research are
gocryptfs, whose audit history and format are recorded in
[android-private-storage-research-plan](../docs/android-private-storage-research-plan.md),
and rclone's `crypt`, which that document also weighs. What neither supplies is
concurrency: gocryptfs does not propagate locks to its backing files and its
multi-mount safety rests on byte-range locks object storage lacks, so two mounts
of one bucket have no mutual exclusion without the store's conditional writes
carrying the weight.

The other half is what a view costs on this store: a FUSE overlay over a remote
fetch makes every `stat` and every partial read a request, and the range-read
question is the one [d253](../docs/d253-pack-compaction-and-cold-storage.md)
charts for packs.

**What settles it:** a ruling between the two candidates, then one measurement on
the target host — mount, read a file, write a file, interrupt a write, and record
what the interrupted write left behind and what it cost in requests.

## What a systemd user unit needs without a session

**Kind:** missing.

R9 makes a user unit the start path for an account that never logs in. That
presumes the user manager runs at boot (linger), that a rootless container can be
started under it (`podman` in a systemd user unit has its own requirements), that
a VM under it can open `/dev/kvm` — which reintroduces the group R11 calls an
implementation detail — and that the unit has enough environment to find the
sealed credential without inheriting the operator's.

Also unstated: what the unit does when the workload exits non-zero, and whether a
workload may run more than one unit.

**What settles it:** a measurement rather than a ruling — create the profile,
enable lingering, start a container unit and a VM unit, reboot, and record which
of the two came back and what each complained about once. That is M4.

## TPM recovery, and the second node

**Kind:** missing.

Sealing is machine-bound, and the fleet has more than one machine: a credential
sealed on the first host does not unseal on the second. Nothing states what
happens when a host is replaced, a board is swapped, a TPM is cleared or a PCR
value changes after a firmware update — and every one of those is a total loss of
the workload's key unless something outside the host can restore it.

The stated backup is the operator's password manager, which raises the question
the scheme cannot ignore: if the backup restores both halves, the split has no
security value against anyone who reaches the backup, and if it restores one, the
other half's recovery is undefined.

**What settles it:** a ruling on what the backup holds, and a documented recovery
procedure exercised once on the second node, which is the only way to learn that
sealing does not survive a reinstall.

## Shared trees now that buckets are not shared

**Kind:** missing, and it contradicts a requirement.

R5 forbids shared buckets and R11 says a workload sees its own bucket and no
other. Two cases in the contract need exactly what that forbids: the reference
farm, a read-only mirror tree several profiles need, and the spool, one profile
writing data another reads.

Three answers exist and they are not equivalent: each workload pulls its own copy
(durable per workload, N copies of a large tree, and a freshness question); the
tree becomes a host path reached by a group (cheap, and contradicts "only its own
bucket"); the handoff goes through the API as an explicit export (a copy with a
name, no live sharing). Nothing chooses among them.

**What settles it:** one ruling per case, since the farm and the spool may
legitimately get different answers. Until then two of the four cases the contract
exists for cannot be built.

## The bucket's lifecycle

**Kind:** missing.

R13 keeps `profile remove` off the bucket, which is right and leaves the next
question open: what _does_ delete a bucket, what happens to a bucket when its
profile is re-made under the same account name, and what a `profile` listing says
about buckets it does not own. With durable state now living entirely in buckets,
this is the difference between deleting a scratch home and deleting the only copy
of a workload's work.

**What settles it:** a ruling on the verb that deletes durable data and the
confirmation it demands, plus one line stating that re-creating an account never
touches its bucket.

## What happens offline

**Kind:** missing.

Nothing states what a workload does when the store is unreachable: fail and let
the unit restart, buffer into the disposable home and accept the loss, or pause.
The answer interacts with R4 — a buffered workload is writing to a disk that can
be wiped under it — and with the unit's restart policy from the entry above.

**What settles it:** one ruling, and it is cheap: the store is a network service,
so the failure is not hypothetical.

## The class label under Android naming

**Kind:** ambiguous.

R17 adopts Android's spelling for the account and pushes the workload class into
a label. Where the label lives decides how an operator answers "which account is
the agent?" — a groups suffix, a comment in the bucket name, a directory, or a
lookup table the helper keeps. The last would violate R16.

**What settles it:** a one-line ruling; it blocks nothing but readability.

## Where the unit's tests run

**Kind:** ambiguous.

Every acceptance check in [DESIGN.md](DESIGN.md) needs an account, a user unit, a
TPM or a `/dev/fuse` mount, and `./test.sh` runs on dev sandboxes that have none
of them. The unit declares its tests skip loudly off-host, which keeps the sweep
green and also means a broken helper can pass it.

**What settles it:** a ruling on the tier — which checks are pinned in a skipping
test, which are a documented host procedure, and which are measured once and
recorded. Without it the project's verification lives only in a transcript.

## Settled by decision

Listed so a later reader does not reopen them: the working tree lives in the
profile's local home and is not an archive · reclamation is an operator act, not
a schedule · quotas exist and stay unenforced · one bucket per workload, no
sharing · credentials are TPM-sealed and split, with the password manager as the
backup · a workload is a container or VM under a user unit, never an interactive
shell · profiles are named Android's way.

## Removed by the decisions

The machinery earlier drafts carried, kept so nobody reintroduces it: the
host-side FUSE grant view and its `user_allow_other` line; the systemd mount unit
per grant; the polkit rule and the session helper; the ACL branch for read-write
grants; the `(owner, path, mode)` grant tuple and its listing surface; and the
five spike entries the decisions retired, which
[SPIKES.md](SPIKES.md) records as stood down.
