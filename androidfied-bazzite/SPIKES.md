---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that remain"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d255]
references: [androidfied-bazzite-open-points, d252, d223, self-hosted-workload-identity]
tags: ["isolation", "bazzite", "profiles", "object-storage", "secrets", "measurement", "draft"]
---

# The measurements that remain

A measurement here runs on one Fedora Atomic host against a pass criterion
written before it runs; it changes no helper and lands no code. It exists because
the [contract](DESIGN.md) rests on properties another unit owns and on behavior
no document can settle. Several earlier entries were answered by decision instead
of measurement and are recorded below so they are not re-run. The reader is
whoever runs the next one; each names the [open point](OPEN-POINTS.md) it settles,
and the numbers run in the register's own order so the two lists cannot drift
apart.

## How a measurement closes

Run it, then record the result as a `dNNN` decision record: the measured
behavior, the mechanism adopted, and the alternatives it beat. In the same
change, [DESIGN.md](DESIGN.md) drops `(unconfirmed)` from the requirements the
record settles and [OPEN-POINTS.md](OPEN-POINTS.md) loses the entry. A
measurement whose criterion fails keeps its record too — the negative result is
what stops the next reader from proposing the same mechanism.

Measurements run on the Bazzite deck/desk host, which is `local-inference-host`
as well; M2 wants the second node, because the first has accumulated whatever it
accumulated. Each logs the host's image version, systemd version and SELinux mode
in its record, because those three decide most of the answers.

## Settled by decision, not measured

- **Scoping a host view to one profile.** Stood down: the host mounts no view of
  anything for a profile, and durable state is reached through the store's API
  (R6). The `allow_other` question — a host-side view being host-wide or nothing
  — is why it could not be answered well, and it stops being asked.
- **Starting a session as a profile.** Stood down as a debugging act. A workload
  runs as a user unit of its profile (R9); an interactive
  `sudo machinectl shell` is not a start path and nothing rides on it.
- **Whether a class gets a device group.** Stood down: it does not, and a
  workload that wants one loses performance instead (d255). No measurement is
  taken of a thing the design declines to do.
- **A group in read-only and read-write mode over a directory in another
  profile's home.** Stood down with the host-path access it existed for: the farm
  and the spool are API cases, not exports (R11).
- **The shape of a profile account**, the **working tree's footing**, **what
  triggers a wipe**, **whether quotas are enforced**, **whether buckets are
  shared**, **where the two halves of a secret live** and **how a profile is
  named**: answered by ruling in d252 and d255, recorded in their consequences
  rather than measured here.

## M1 — Two conditional writes against one key

**Open point:** the handshake with the store. **Requirement served:** R6, R10.

Two writers, one key, twice. First both attempt a create with
`If-None-Match: *`; then both attempt an update with `If-Match` set to an ETag
one of them knows is stale. Run it against the surface a workload will really
speak to, and note which surface that is — the store's native API and its
S3-compatibility shim ([d223](../docs/d223-mailbox-profile-nncp-over-object-storage.md)
records the shim carrying Put, Get, Head, Delete and multipart only) are
different answers to the same question.

**Pass criterion:** exactly one create succeeds and the other returns a
documented precondition failure, and the stale update is refused with the ETag
reported. A store that silently accepts both has answered the question in the
direction that changes the design, and that answer is worth as much as a pass.

**Second question:** if the shim lacks the headers, does the store's native
client exist in the image and is it usable from a profile — which decides whether
a workload speaks S3 at all, and which M2 answers.

## M2 — What a fresh image carries

**Open point:** what the image carries. **Requirement served:** R3, R9, R15 and
the host family's three invariants.

Inventory a freshly installed Atomic host before anything is added: the TPM
device node (`/dev/tpmrm0` rather than the raw char device) and its tooling, the
store's client, the systemd version that decides `machinectl` and user-unit
behavior, the SELinux mode, whether `useradd` in fact allocates a subuid/subgid
slice, and whether `/etc/subuid` already carries the account being created.

**Pass criterion:** each item is a version or a yes/no taken from the image before
a helper touched the host, with anything missing named as a register entry rather
than as something to install. A missing TPM device or client retires options in
M3 before they cost a day.

## M3 — Give a unit its secret, and keep it from its neighbours

**Open point:** how a workload's secret reaches its unit. **Requirement served:**
R8, R9.

As the profile, start a unit that receives one secret by the chosen surface and
reaches its bucket with it. Then attempt the same from a second process in the
same profile and from a second profile.

**Pass criterion:** the unit reaches its bucket; the second process in the same
profile and the second profile both fail, and the record states which surface
made the difference — environment, file, credential or a call out.

**Second measurement, same run:** a copied home plus a copied environment
decrypts nothing on a second host, which is the property machine-bound sealing
buys and the one worth confirming before it is relied on. That half is
[self-hosted-workload-identity](../docs/self-hosted-workload-identity.md)'s
ground; this record cites its result rather than repeating the probe.

## M4 — A re-wrap that touches no stored object

**Open point:** the handshake with the store, second property. **Requirement
served:** R7.

Write a known object through the store's layer, record its bytes and its ETag,
then re-key by re-wrapping the data key and write nothing else. Read the object
back and re-derive its content.

**Pass criterion:** the stored bytes and the ETag are unchanged, the content still
decrypts, and nothing in the bucket was rewritten. A layer that re-encrypts on
re-key fails this, and the failure is expensive to discover after a bucket is
full.

## M5 — A container unit and a VM unit survive a reboot

**Open point:** what a unit has without a session. **Requirement served:** R9, R3.

Create the profile, enable lingering, start one container unit and one VM unit,
reboot, and record which returned and what environment each saw. The VM half runs
_without_ `/dev/kvm` by decision, so the measurement is also the answer to "how
slow is the simplified design" — a number, not a complaint.

**Pass criterion:** both units are visible in `systemctl --user` after the reboot
without a login, and the VM's startup figure is recorded so the performance trade
is a measured one rather than a preference. A unit that does not return names the
missing permission, group or environment in the record.

## Order

M1 first: a store without conditional writes changes the design rather than a
detail, and every later answer is cheaper once it is known. M2 second, because it
is one afternoon on a clean host and it decides what the rest can even attempt.
M3 next, because the secret's delivery is the module's own plumbing and nobody
else is going to measure it. M4 after it, since the store owner's re-wrap claim is
worth verifying once a workload can reach its bucket at all. M5 last of the ones
that need an account: its failure costs a reboot rather than a day.
