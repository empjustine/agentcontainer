---
id: d252
type: module-design
status: draft
title: "d252 — androidfied-bazzite: profiles as isolation, grants as storage"
parent: androidfied-bazzite
depends-on: [d250]
references: [workload-sandboxing-prior-art, sandbox-helper-env-analysis]
tags: ["androidfied-bazzite", "isolation", "profiles", "podman", "fuse", "grants"]
---

# d252 — androidfied-bazzite: profiles as isolation, grants as storage

This record starts the project that replaces the fleet's rootless-container
isolation workarounds with OS-level workload profiles on the Fedora Atomic
hosts (Bazzite / Silverblue). It states the goal, the requirements the helpers
must satisfy, the Android concepts each mechanism copies, and the host
mechanics those copies ride on. The module's front door is
[androidfied-bazzite/README.md](../androidfied-bazzite/README.md).

## Status

Draft. No helper is implemented; the requirements below are the contract the
first helpers are built against. The trust positions follow the survey in
[workload-sandboxing-prior-art.md](workload-sandboxing-prior-art.md): the host
is trusted, the workloads are not adversarial by intent, and the boundaries
exist for accidents.

## Goal

One Fedora Atomic host carries N isolated workload profiles. A profile is a
dedicated unprivileged user account; the kernel's user separation — the same
separation Android uses between apps — is the isolation boundary. Container
shaped workloads run under podman rootless inside the profile; everything else
runs directly. Folders cross profile boundaries only through explicit,
revocable grants, materialized as mounts or ACLs the kernel enforces.

The coding-agent launcher's mount manifest (d250) is the symptom this project
treats: every host home path a sandbox must reach had to become a bind with a
relabeled source, a container-side spelling, and a denylist — and the shapes
that got simplest to reason about (a read-only parent) are the ones crun
cannot mount into. In a profile, the workload's home is its own real home:
nothing to manifest, nothing to relabel, nothing to spell twice.

## Requirements

- **A profile cannot elevate.** A profile is a regular account, never a wheel
  member, with no sudo and no setuid path to another identity. The operator's
  own account remains the only administrative identity on the host.
- **One profile is one workload class.** Profile names name the work, not the
  tool: `agent`, `media`, `scratch`. A profile holds its own XDG dirs, its own
  podman store, its own credentials — the app-sandbox shape.
- **Creating a profile is one operator command**, and podman rootless works in
  the fresh profile with no manual subuid/subgid bookkeeping.
- **Cross-profile folder access is a grant.** A grant is the named state
  `(profile, path, mode)` with mode read-only or read-write. The kernel
  enforces the grant's mode; absent a grant, a profile cannot even read
  another profile's files. Revoking a grant removes the access immediately.
- **Remote trees enter as FUSE views.** An rclone remote, a network share or a
  large host tree reaches a profile through a FUSE mount the profile reads;
  the credentials for the remote never leave the profile that mounts it.
- **Helpers install nothing under /usr.** The hosts are Atomic images: helpers
  live in this folder, run as plain scripts, and confine their system edits to
  the few files that genuinely need them (the fuse `user_allow_other` line, a
  polkit rule for the run helper) — each named and justified here.
- **A profile's session survives the operator's logout** where the workload
  needs it (systemd user lingering, decided per profile, not globally).

## The Android concepts copied

| Android mechanism                              | This project's copy                                                                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| One UID per app (the app sandbox)              | One user account per profile; UID separation carries the boundary, no container required for the plain parts                                        |
| App private storage                            | The profile's own home and XDG dirs; other profiles get nothing by default                                                                          |
| Scoped storage behind a FUSE view              | Shared trees surface as FUSE mounts per profile, each view carrying only the granted mode — the mount is the permission, as Android's FUSE layer is |
| Runtime permissions (grant, revoke, re-prompt) | `grant` / `revoke` / `list` helpers over the grant table; a revoked grant unmounts, it does not hope the workload behaves                           |
| Work profile                                   | A profile reserved for one class of workloads; sessions enter it through a helper, never through the operator's shell                               |
| Verified boot                                  | The Atomic read-only `/usr` the hosts already have; helpers add nothing on top                                                                      |

The deliberate omission is Android's IPC layer: there is no binder equivalent
between profiles. A profile that wants to hand data to another profile does it
through a granted folder — files, not calls — which keeps every helper a
one-shot script instead of a resident service.

## Helper inventory

The first series, in build order:

- `profile` — create, list, remove a profile. Create runs `useradd` with the
  host's default subuid allocation, enables lingering only on request, and
  seeds nothing inside the profile's home.
- `session` — run a command as a profile: `systemd-run --uid=<profile>` (or
  `machinectl shell` where it fits), so the session is a unit the operator can
  observe and kill, and the profile never needs a password.
- `grant` / `revoke` / `grants` — manage the grant table. A grant
  read-write grants through a shared group plus default ACLs on the subtree;
  a read-only grant mounts a FUSE view (bindfs or rclone mount, per source)
  that exposes only the read. Each grant owns a systemd mount unit so state
  reads from `systemctl list-units`, not from a helper's private bookkeeping.
- `remote` — bootstrap an rclone remote per profile and mount it with the
  same grant machinery, so a network tree and a host tree look identical
  inside the profile.

All helpers run on the operator's account and act on profiles with sudo —
the operator is a wheel member on their own host; the profiles are not. The
helpers are the only place the elevation lives.

## Host mechanics the design leans on

- Fedora's `useradd` assigns each account a 65536-range subuid/subgid slice
  automatically, so podman rootless works in a fresh profile out of the box.
- The FUSE `allow_other` grant views require `user_allow_other` in
  `/etc/fuse.conf` — the one line the project edits system-wide.
- The session helper's cross-user `systemd-run` needs a polkit rule naming the
  operator for `org.freedesktop.systemd1.manage-units` (or runs through sudo;
  decided when `session` lands, measured then).
- `rclone mount` and `bindfs` both run unprivileged; neither needs root once
  `user_allow_other` is set. The credential file for a remote lives in the
  mounting profile's own config dir.

## Consequences

- The container launchers keep their mounts for now; each profile migration
  deletes a slice of the manifest. The end state for a migrated workload is a
  launcher with no home-spelled mounts at all: the profile's home is the
  state.
- The d250 amendment's accepted silent-loss trade (a missed mount writes into
  an ephemeral rootfs) dissolves for migrated workloads — the missed write
  lands in the profile's real home.
- Credential separation becomes real: one profile's leaked vault env cannot
  read another's, because it cannot read another's home at all.

## Non-goals

- No defense against a malicious profile. UID separation stops accidents and
  prompt-injected scripts browsing the wrong directory; it does not stop a
  kernel exploit, and the survey's verdict on naive sandboxes stands.
- No graphical sessions per profile in this series; a profile is a headless
  workload context until a helper needs otherwise.
- No phone-side Android integration; the platform is the conceptual source,
  not a runtime dependency.

## Alternatives rejected

- **Deepen the container mount manifest** (d250's shape). The manifest is the
  mechanism this project replaces: its per-mount spelling and relabel costs
  grow with every harness dir, and its read-only-parent shapes fail inside
  crun (d250's amendment).
- **A microVM per workload** (d020's ladder). Stronger boundary, an order of
  magnitude more operational weight, and the fleet's threat model — accidents,
  not adversaries — does not pay for it.
- **Flatpak-style portals.** The right interface shape, but it presumes an
  app packaging ecosystem this fleet does not have; the grant table is the
  portal idea reduced to files and mounts.
