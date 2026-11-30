---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that remain"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d256, d258]
references: [androidfied-bazzite-open-points, d252, d129, d257, d258]
tags: ["isolation", "bazzite", "profiles", "ephemeral", "measurement", "draft"]
---

# The measurements that remain

A measurement here runs on one Fedora Atomic host against a pass criterion
written before it runs; it changes no helper and lands no code. Three survive the
rulings in [d256](../docs/d256-androidfied-bazzite-storage-and-sessions.md), and
each names the [open point](OPEN-POINTS.md) it settles — the numbers run in the
register's own order, so the two lists cannot drift apart, and the entry only
another unit can settle has no measurement here. Everything the store owns is
measured on the store's side, where its own records keep it.

## How a measurement closes

Run it, then record the result as a `dNNN` decision record: the measured
behavior, the mechanism adopted, and the alternatives it beat. In the same
change, [DESIGN.md](DESIGN.md) drops `(unconfirmed)` from the requirements the
record settles and [OPEN-POINTS.md](OPEN-POINTS.md) loses the entry. A
measurement whose criterion fails keeps its record too — the negative result is
what stops the next reader from proposing the same mechanism.

Measurements run on the Bazzite deck/desk host, which is `local-inference-host`
as well; M1 wants the second node, because the first has accumulated whatever it
accumulated. Each logs the host's image version, systemd version and SELinux mode
in its record, because those three decide most of the answers.

## Settled by decision, not measured

- **Conditional writes, re-keying, bucket lifecycle and size.** Stood down with
  the boundary: the store carries them, its own records measure them, and this
  side only depends on a secret, a bucket and a mount.
- **Whether persistence is ambient.** Stood down: it is not. A workload is born
  with no store access and persistence arrives as a capability issued against its
  identity (R5, R7), so there is no default reach to measure.
- **How a workload's secret is held and delivered.** Stood down: the mechanism is
  decided ([d257](../docs/d257-workload-attestation-and-issuance.md)) — a root-owned
  issuer owns a per-uid socket, the kernel's peer credentials say who is asking, and
  the request names nobody. Its checks are behavioural and belong in this module's
  tests, because they exercise code rather than establish a host fact; only the
  vault's ability to answer narrowly is still owed, and another unit owns it.
- **A host-side view scoped to one profile**, its `allow_other` line, and the
  per-grant systemd mount unit. Stood down: gocryptfs-wire supplies a view that
  belongs to the workload's own user (R6), so no host-wide view exists to scope.
- **An interactive shell as the start path, and a device group for performance.**
  Stood down by decision (d256); no measurement is taken of a thing the design
  declines to do.
- **Who mounts the leaf, who owns the socket, and what runs as root.** Stood down:
  one root-owned manager performs the four root operations — account, leaf mount, user
  unit, socket ([d258](../docs/d258-workload-manager.md)). What remains measurable is
  whether it wins the boot ordering, which M2 and M3 record.
- **Whether the home is disk-backed.** Stood down: a small per-user tmpfs (R4).

## M1 — What a fresh image carries

**Open point:** what the image carries. **Requirement served:** R3, R10, R15 and
the host family's three invariants.

Inventory a freshly installed Atomic host before anything is added: the SELinux
mode, the systemd version that decides `machinectl` and lingering user-manager
behavior, whether `useradd` allocates a subuid/subgid slice and what `/etc/subuid`
already holds, the tmpfs sizes a user manager hands out by default, and the
store's client.

**Pass criterion:** each item is a version or a yes/no taken from the image before
a helper touched the host, with anything missing named as a register entry rather
than as something to install.

## M2 — A container unit and a VM unit start at boot without a login

**Open point:** whether a sessionless unit starts what we need. **Requirement
served:** R10, R3, R4.

Create the workload, enable lingering, start one container unit and one VM unit,
reboot, and record which returned, what environment each saw, and where its runtime
directory and `HOME` were mounted — and whether the manager had recreated the leaf
mount and the profile's socket before the unit started. The VM half runs _without_
`/dev/kvm` by decision, so the measurement is also the answer to "how slow is the
simplified design" — a number, not a complaint.

**Pass criterion:** both units are visible in `systemctl --user` after the reboot
without a login; the manager recreated the leaf mount and the socket before the unit
started; the runtime directory and `HOME` are per-user tmpfs mounts; and the VM's
startup figure is recorded so the performance trade is a measured one rather than a
preference. A unit that does not return names the missing permission, group or
environment in the record.

## M3 — A full home, mounted before the user manager

**Open point:** a full home. **Requirement served:** R4.

Two steps, because the second needs the first: have the manager mount the leaf under
its holder the nested way and confirm `user@<uid>.service` waited for it (a failed
mount stops the workload rather than letting it write to a disk home), then fill it
with a checkout-shaped tree until writes fail and record what dies first.

**Pass criterion:** the mount happens before the user manager exists, its failure
fails the workload, and the fill produces a named casualty — `ENOSPC` at the writer,
an inode exhaustion, or an OOM kill by `systemd-oomd`, which report differently and
must not be conflated. In every case `$XDG_RUNTIME_DIR` stays usable and the user
manager stays alive, a write into the holder directory fails for the account, and the
home's SELinux label is recorded under the host family's enforcing mode. The remedy is
out of scope: a performant disk is a privileged layer the contract does not define, so
the record says what a workload does without one rather than what would be granted to
it.
