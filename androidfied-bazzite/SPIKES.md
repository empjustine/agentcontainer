---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that remain"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d255]
references: [androidfied-bazzite-open-points, d252, d223, d020, workload-sandboxing-prior-art]
tags: ["isolation", "bazzite", "profiles", "object-storage", "tpm", "measurement", "draft"]
---

# The measurements that remain

A measurement here runs on one Fedora Atomic host against a pass criterion
written before it runs; it changes no helper and lands no code. It exists because
the [contract](DESIGN.md) states requirements no mechanism has caught up with, and
a mechanism chosen from a design document is a guess with a citation. Several
earlier entries were answered by decision instead of measurement and are recorded
below so they are not re-run. The reader is whoever runs the next one; each names
the [open point](OPEN-POINTS.md) it settles.

## How a measurement closes

Run it, then record the result as a `dNNN` decision record: the measured
behavior, the mechanism adopted, and the alternatives it beat. In the same
change, [DESIGN.md](DESIGN.md) drops `(unconfirmed)` from the requirements the
record settles and [OPEN-POINTS.md](OPEN-POINTS.md) loses the entry. A
measurement whose criterion fails keeps its record too — the negative result is
what stops the next reader from proposing the same mechanism.

Measurements run on the Bazzite deck/desk host, which is `local-inference-host`
as well; M6 wants the second node, because the first has accumulated whatever it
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
- **The shape of a profile account**, the **working tree's footing**, **what
  triggers a wipe**, **whether quotas are enforced**, **whether buckets are
  shared** and **how a profile is named**: answered by ruling in d252 and d255,
  recorded in their consequences rather than measured here.

## M5 — Two conditional writes against one key

**Open point:** what the store actually promises. **Requirement served:** R10.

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
direction that changes the design, and that answer is as valuable as a pass.

**Second question:** if the shim lacks the headers, does the store's native
client exist in the image and is it usable from a profile — which decides whether
a workload speaks S3 at all.

## M6 — What a fresh image carries

**Open point:** the unit's needs, and the sealing story. **Requirement served:**
R3, R9, R15, and the host family's three invariants.

Inventory a freshly installed Atomic host before anything is added: TPM tooling
and a device node (`/dev/tpmrm0` rather than the raw char device), the
encryption candidates (`gocryptfs`, `rclone`), the store's client, quota tooling
for `/var/home`, the SELinux mode, and the systemd version that decides
`machinectl` and user-unit behavior.

**Pass criterion:** each item is a version or a yes/no in the record, taken from
the image before a helper touched the host, with the ones that are missing named
as open points rather than as things to install.

## M1 — Unseal a credential as a profile and start a unit with it

**Open point:** the split key's real split. **Requirement served:** R8.

As the profile, unseal a TPM-sealed value and hand it to a process that reaches
its own bucket. The measurement is what the halves turn out to be: which part the
unseal returns, what the other part is and where it lives, and what a copied home
plus a copied environment decrypt on a second host.

**Pass criterion:** the unit reaches its bucket on its own host, and the copies
fail to decrypt anywhere else — both recorded, because the second half is the
claim and the first half is the mechanism.

**Second question:** what the TPM refuses after a simulated PCR change, which is
the recovery entry's input.

## M2 — An encrypted view over one bucket, and an interrupted write

**Open point:** the encryption layer over an object store. **Requirement served:**
R7, R10.

Over one profile's bucket, mount the encrypted view, read a file, write a file,
then interrupt a write in the middle. Record what the interruption left behind,
what a second mount of the same bucket sees, and what each operation cost in
requests — a FUSE overlay over a remote fetch prices every `stat`.

**Pass criterion:** the four steps work or fail naming the one thing that had to
be granted, and the interrupted write's residue is described rather than assumed.

## M4 — A container unit and a VM unit survive a reboot

**Open point:** what a user unit needs without a session. **Requirement served:**
R9, R3.

Create the profile, enable lingering, start one container unit and one VM unit,
reboot, and record which returned. The VM half is the one that reintroduces a
group: `/dev/kvm` is reached through `kvm`, and a profile that is otherwise empty
needs it added for that class.

**Pass criterion:** both units are visible in `systemctl --user` after the reboot
without a login, and each failure names the missing permission, group or
environment as a line in the record.

## M3 — A group in read-only and in read-write mode

**Open point:** shared trees now that buckets are not shared. **Requirement
served:** R11.

The fallback measurement, worth running because it is the cheap answer to the
reference farm and the spool: one group added to a profile over a directory
inside another account's private home, read and write attempted, then the group
removed. Compare mode bits against a default ACL on the subtree, and count the
ancestor permissions each needed.

**Pass criterion:** a read works and a write fails for the read-only group, both
work for the read-write group, neither works once the group is removed — with the
number of paths whose mode changed recorded.

## Order

M5 first: a store without conditional writes changes the design rather than a
detail, and every other answer is cheaper to make afterwards. M6 second, because
it decides which candidates exist on the image at all — a missing TPM device or
`gocryptfs` retires two measurements before they cost a day. M1 and M2 pair:
unseal, then mount with what was unsealed. M4 and M3 need an account, so they
follow, and M3 is last because it is the fallback for a ruling the operator has
not made yet.
