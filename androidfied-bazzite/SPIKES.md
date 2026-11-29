---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that remain"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d255]
references: [androidfied-bazzite-open-points, d252, d129]
tags: ["isolation", "bazzite", "profiles", "ephemeral", "measurement", "draft"]
---

# The measurements that remain

A measurement here runs on one Fedora Atomic host against a pass criterion
written before it runs; it changes no helper and lands no code. Three survive the
rulings in [d255](../docs/d255-androidfied-bazzite-storage-and-sessions.md), and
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
- **How a workload's secret is held and delivered.** Stood down to the vault
  ([d129](../docs/d129-agent-vault-2.md)). While secrets are mixed there is
  nothing on this side to measure but the absence.
- **A host-side view scoped to one profile**, its `allow_other` line, and the
  per-grant systemd mount unit. Stood down: the store supplies a mount that
  belongs to the workload's own user (R6), so no host-wide view exists to scope.
- **An interactive shell as the start path, and a device group for performance.**
  Stood down by decision (d255); no measurement is taken of a thing the design
  declines to do.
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
directory and `HOME` were mounted. The VM half runs _without_ `/dev/kvm` by
decision, so the measurement is also the answer to "how slow is the simplified
design" — a number, not a complaint.

**Pass criterion:** both units are visible in `systemctl --user` after the reboot
without a login; the runtime directory and `HOME` are per-user tmpfs mounts; and
the VM's startup figure is recorded so the performance trade is a measured one
rather than a preference. A unit that does not return names the missing permission,
group or environment in the record.

## M3 — A full home

**Open point:** a full home. **Requirement served:** R4.

Fill a profile's tmpfs with a checkout-shaped tree until writes fail, then record
what the workload sees, whether the unit survives the failure, whether a restart
lands in the same wall, and what an operator can read afterwards.

**Pass criterion:** the failure is one the workload can see and name, the unit's
behavior is recorded rather than guessed, and the record states what the module
reports — so "a build-heavy workload is slow here" and "a build-heavy workload is
impossible here" stop being the same sentence. The remedy is out of scope: a
performant disk is a privileged layer the contract does not define, so the record
says what a workload does without one rather than what would be granted to it.
