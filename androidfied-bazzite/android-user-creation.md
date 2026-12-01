---
id: androidfied-bazzite-user-creation
type: module-design
status: draft
title: "androidfied-bazzite — create one profile account by hand"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design]
references: [d252, d256, d257, d258]
tags: ["profiles", "procedure", "runbook", "bazzite", "subuid"]
---

# Create one profile account by hand

The procedure that turns one Android-named name into a working unprivileged
profile account on a Fedora Atomic host: the `sysusers.d` declaration, the
lingering user manager, the relabelled home, and the subuid/subgid slice
rootless podman maps container root onto. It covers the account, and stops there
— the workload leaf, the attestation socket and the four verbs that create and
delete accounts at runtime belong to [DESIGN.md](DESIGN.md) and
[d258](../docs/d258-workload-manager.md). The reader is an operator with a
privileged shell on the host who has read the naming rule
([DESIGN.md](DESIGN.md), R17).

## Status

Draft, and a fallback rather than the shipped path: no profile helper exists, so
this is the sequence an operator runs by hand. The reference host ran every step
for `u0_a301`, and the two faults it hit are recorded under [What the reference
host found](#what-the-reference-host-found).

## Declare the account

1. Write `/etc/sysusers.d/u0_a301.conf`, naming the profile's own group and the
   account at uid `10000 + NNN` (here `10301` for `u0_a301`), with a home under
   `/var/home` and `/sbin/nologin` as the shell:

   ```
   g u0_a301 10301 - - -
   u u0_a301 10301:10301 "u0_a301" /var/home/u0_a301 /sbin/nologin
   ```

   The `(unconfirmed)` nested home of R17 is `/var/home/u0/a301`; the reference
   host ran the flat path, and the two differ in nothing else.

2. Create the account from that file:

   ```
   sudo systemd-sysusers /etc/sysusers.d/u0_a301.conf
   ```

   The command prints one line per account or group it added, and prints nothing
   on a rerun — the declaration is the state.

3. Confirm the numbers the rest of the procedure depends on:

   ```
   loginctl show-user u0_a301
   ```

   `UID=10301`, `GID=10301` and `Shell=/sbin/nologin` are the fields to read.

## Create the home and relabel it

4. Create the home and give it to the profile:

   ```
   sudo mkdir -p /var/home/u0_a301
   sudo chown 10301:10301 /var/home/u0_a301
   ```

5. Relabel the tree for SELinux:

   ```
   sudo restorecon -Rv /var/home/u0_a301
   ```

   Every path listed was relabelled; an empty list means the labels already
   matched.

## Set the linger flag

6. Write `/etc/tmpfiles.d/u0_a301-linger.conf`, so the flag survives every
   `systemd-tmpfiles` run and every boot:

   ```
   f /var/lib/systemd/linger/u0_a301 - - - -
   ```

7. Set the flag now. The flag is the file's existence, so either action below
   does it:

   ```
   sudo loginctl enable-linger u0_a301
   ```

   or create `/var/lib/systemd/linger/u0_a301` as an empty file. Lingering is
   what lets `user@10301.service` exist without a login session, and it is the
   only state the account carries beyond its group ([DESIGN.md](DESIGN.md), R3).

## Allocate the subuid and subgid slice

8. Append the profile's slice to both `/etc/subuid` and `/etc/subgid`:

   ```
   u0_a301:610074624:65536
   ```

   The start is a pure function of the uid — `524288 + (uid - 1000) * 65536` —
   and `count` is `65536`, the block rootless podman maps container root onto.
   Both ledgers take the same line; a missing subgid half breaks rootless podman
   even though `/etc/subuid` alone looks complete. The gap register's M5 entry
   carries the derivation and the window arithmetic, including why the first 149
   Android names stay reserved.

## Enter the profile and check the runtime

9. Open a shell as the profile from a directory it can read:

   ```
   sudo -H -u u0_a301 XDG_RUNTIME_DIR=/run/user/10301 /bin/sh
   ```

   The shell is named explicitly because `/sbin/nologin` is what the account's
   password entry carries. `machinectl shell u0_a301@` reaches the same account
   for an operator who prefers a real session.

10. Ask podman what it mapped:

    ```
    sudo -H -u u0_a301 XDG_RUNTIME_DIR=/run/user/10301 podman info
    ```

    A `store` block naming the profile's `$HOME/.local/share/containers`, and a
    `host.idMappings` map carrying the slice from step 8, means the profile has
    a rootless runtime of its own.

11. Load and start the profile's user units:

    ```
    sudo -H -u u0_a301 XDG_RUNTIME_DIR=/run/user/10301 systemctl --user daemon-reload
    sudo -H -u u0_a301 XDG_RUNTIME_DIR=/run/user/10301 systemctl --user start mycontainer.service
    ```

    The reload is what makes a unit added since boot visible; the `start` either
    reports the unit's own state or fails with the user manager absent, which
    step 6's linger flag is what prevents.

## What the reference host found

- **The working directory matters as much as the identity.** Running podman from
  the operator's home fails with `cannot chdir to /var/home/deck: Permission
  denied` and then `Error: setting up the process`, because the profile cannot
  read that directory. Step 9 starts from `/`.
- **`/sbin/nologin` closes the login path, not the account.** `machinectl
  shell` and `sudo -u` still reach it, and every runtime check in this procedure
  is one of those two.
