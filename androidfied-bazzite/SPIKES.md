---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that remain"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design]
references: [androidfied-bazzite-open-points, d252, d250, workload-sandboxing-prior-art]
tags: ["isolation", "bazzite", "profiles", "object-storage", "measurement", "draft"]
---

# The measurements that remain

A measurement here runs on one Fedora Atomic host against a pass criterion
written before it runs; it changes no helper and lands no code. It exists
because the [contract](DESIGN.md) states requirements no mechanism has caught up
with, and a mechanism chosen from a design document is a guess with a citation.
Three earlier entries — scoping a host view to one profile, starting a session
as one, and the shape of the account — were answered by decision instead of
measurement, and are recorded below so they are not re-run. The reader is
whoever runs the next one; each names the
[open point](OPEN-POINTS.md) it settles.

## How a measurement closes

Run it, then record the result as a `dNNN` decision record: the measured
behavior, the mechanism adopted, and the alternatives it beat. In the same
change, [DESIGN.md](DESIGN.md) drops `(unconfirmed)` from the requirements the
record settles and [OPEN-POINTS.md](OPEN-POINTS.md) loses the entry. A
measurement whose criterion fails keeps its record too — the negative result is
what stops the next reader from proposing the same mechanism.

Measurements run on the Bazzite deck/desk host, which is `local-inference-host`
as well. Each logs the host's image version, systemd version and SELinux mode in
its record, because those three decide most of the answers.

## Settled by decision, not measured

- **Scoping a view to one profile.** Stood down: the host mounts no view of
  anything for a profile. Durable state is reached through the object store's
  S3 API, and a workload that wants POSIX semantics mounts its own view from
  inside its profile (R6, R7). The `allow_other` question — a host-side view
  being host-wide or nothing — is why the question could not be answered well,
  and it stops being asked.
- **Starting a session as a profile.** Stood down as an operator detail:
  `sudo machinectl shell <account>@ <command>` (R10). Nothing of this module's
  rides on it, and the facts that command leaves open are an open point, not a
  measurement this unit owns.
- **The shape of a profile account.** Answered: `useradd` as empty as it goes,
  its own private group and no other, `/var/home` disposable (R3, R4). The
  subuid/subgid slice the atomic family allocates is checked rather than
  measured.

## M1 — A FUSE view made from inside a profile

**Open point:** a FUSE view inside a profile. **Requirement served:** R7.

Can an unprivileged, non-login account mount a view of the object store itself?
The question is not whether rclone works — it is what has to exist first: the
client and `fusermount3` in the image, `/dev/fuse` reachable by an account with
no session, and an SELinux context that allows a mount it did not label.

**Pass criterion:** as the profile, mount a store view, read one object as a
file, write one file back, unmount — and each of the four steps either worked on
the image as shipped or failed naming the one thing that had to be granted.

**Second question:** does the view survive the session that created it, or does
the mount die with the last process — which decides whether a mount is per-run
or per-profile.

## M2 — A group in read-only and in read-write mode

**Open point:** the group catalogue. **Requirement served:** R8, R3.

One group added to a profile, then removed, over a directory that sits inside
another account's private home: read succeeds, write refused for the read-only
group, and the removal takes the access away. The candidate spellings to compare
are mode bits on the directory and a default ACL on the subtree; the comparison
is which one needs the fewest ancestor permissions and which one leaves the home
private when the group is gone.

**Pass criterion:** a read works and a write fails for the read-only group, both
work for the read-write group, and neither works once the group is removed —
with the number of paths whose mode had to change recorded.

## M3 — A wipe, and what survives it

**Open point:** what the wipe is, and disk pressure. **Requirement served:** R4,
R5, R11.

Start a profile, pull an image, mount a view, write scratch data, then wipe the
home the way the ruling says. Record what is gone and what came back cheaply:
the image pulls are the expensive part, and a profile that loses them on every
wipe is a different product than one that loses only scratch files. Record the
home's size after a normal session, which is the number the quota ruling needs.

**Pass criterion:** every survivor is one the ruling predicted, and the home's
size is stated rather than guessed.

## M4 — What a fresh image carries

**Open point:** the FUSE entry and the disk bound. **Requirement served:** R14,
the host family's three invariants.

Inventory one freshly installed Atomic host before anything is added: does the
image carry an object-store client and `fusermount3`, which quota tooling exists
for `/var/home`, what the SELinux mode is, and which systemd version decides
`machinectl`'s behavior. This is the entry a second node makes cheap — the first
host has accumulated whatever it accumulated, and its package list records what
accumulated rather than what ships.

**Pass criterion:** each of the four is a number or a yes/no in the record, taken
from the image before any helper touched the host.

## Order

M4 and M2 first: both run on the first host, both answer questions no ruling can
settle, and M2's result changes what R8 can promise. M1 next, because its answer
decides whether R7 is a requirement or an aspiration. M3 waits for the wipe
ruling, and the checkout's measurement waits for the ruling on where a working
tree lives — it is the one measurement that cannot be designed before its
question is answered.
