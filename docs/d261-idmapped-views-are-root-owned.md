---
id: d261
type: module-design
status: draft
title: "d261 — idmapped views are root-owned and map subids onto the usable ranges"
parent: androidfied-bazzite
references: [multi-uid-data-access, quadronegro-at-home-design, d252]
tags: ["storage", "identity", "idmap", "pool"]
---

# d261 — idmapped views are root-owned

This record adopts idmapped mounts as a **root-owned view layer** for the pool
and rules them out as a rootless container feature: the system manager creates
the bind mount and attaches the uid/gid map that translates a workload's subuid
block onto the usable host ids, so consumers of the view see ordinary ids and no
`podman unshare` is involved. It was written as DR-055 in the dotfiles tree and
is still proposed — no host has created a view, so the map's argument order and
the `stat` assertion that proves it are unconfirmed. It does not decide the
identity layer or the ACL and SELinux rules, which [multi-uid
access](../androidfied-bazzite/multi-uid-data-access.md) owns; read it before
adding an `idmap` option to a container unit, because the decision is that no
such option can work rootless.

## Status

Proposed on 2026-11-26 and not in force. No host has created a view.

## Context

The transmission workload runs the image's `transmission-daemon` as uid 0. Under
rootless Podman that uid is the caller's subuid block, so the bytes it writes
are owned by an id with no passwd entry, are unreadable to the host identities
that also touch the pool, and `:U` re-chowns the whole volume on every start to
paper over it. Idmapped mounts are the purpose-built fix — one stored owner, a
different owner per view — but Podman documents `idmap` as rootful-only, and
`mount_setattr(2)` needs `CAP_SYS_ADMIN` in the user namespace that owns the
filesystem's superblock, which for the Btrfs pool is the initial namespace.
Neither a rootless runtime nor an `unshare -mr --keep-caps` shell can create the
view.

## Decision

Idmapped mounts are adopted as a **root-owned view layer**, never as a rootless
container feature. The system manager creates a bind mount and attaches a
uid/gid map that names the workload's unprivileged block from
`/etc/subuid`/`/etc/subgid` and translates it onto the usable host ids — 1000
for the system identity, 2000 for the adb/shell user, 10200 for the workload
itself — so consumers of the view see ordinary ids and no `podman unshare` is
involved. Views live where the system manager owns them
(`/var/mnt/quadronegro/views/<name>/` on the pool). The identity layer stays
what [multi-uid access](../androidfied-bazzite/multi-uid-data-access.md) already
recommends: one real host uid per workload plus `UserNS=keep-id`, and an image
that can be de-rooted is de-rooted rather than given a view. This record
therefore adds no `idmap` option to `config/quadlet/*.container` and leaves
the dotfiles tree's `bin/-start-transmission.sh` as it is.

## Consequences

The data keeps one stored owner, and the view is a presentation — backup, quota,
audit and any reader outside the mount still see the subuid block. A view is
fixed at creation (an idmap cannot be changed, and cannot be stacked on an
already idmapped mount), so it is recreated rather than edited, and it names
`/etc/subuid`: change the block and the view silently maps the wrong ids, which
is why `stat -c '%u:%g'` on both sides of the mount is the assertion to keep.
The map changes ownership, not mode — write access still needs the workload's
umask, a setgid directory or a default ACL. Hosts that create views need kernel
≥ 5.12 (5.15 for Btrfs) and util-linux ≥ 2.39 for `X-mount.idmap` (≥ 2.40 for
`mount --map-users`). SELinux is untouched: one label per view, `:Z` still
wrong, `:ro,z` still the shared-media rule. A network filesystem cannot be given
a local view; its uid translation belongs to NFSv4 or SMB.

## Untested

No host has created a view yet. The argument order is documented as
`id-type:id-mount:id-host:id-range` but reported mirrored on 2.42.3
(util-linux#4608), so the first adopter records the order that worked together
with the `stat` output. The agent workspace is itself a rootless Podman user
namespace, where `chown` to an unmapped id and the idmapped bind both fail, so
the test cannot run from here.
