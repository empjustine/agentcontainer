---
id: androidfied-bazzite-spikes
type: module-design
status: draft
title: "androidfied-bazzite — the measurements that decide the open mechanics"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design]
references: [d252, d250, workload-sandboxing-prior-art]
tags: ["isolation", "bazzite", "profiles", "grants", "spike", "draft"]
---

# The measurements that decide the open mechanics

A spike here is a measurement on one Fedora Atomic host with a pass criterion
written before it runs; it changes no helper and lands no code. It exists
because the [contract](DESIGN.md) states requirements the mechanism has not
caught up with, and a mechanism chosen from a design document is a guess with a
citation. The reader is whoever runs the next measurement; the requirements
each one settles are listed with it.

## How a spike closes

Run it, then record the result as a `dNNN` decision record: the measured
behavior, the mechanism adopted, and the alternatives it beat. In the same
change, [DESIGN.md](DESIGN.md) drops `(unconfirmed)` from the requirements the
record settles. A spike whose criterion fails keeps its record too — the
negative result is what stops the next reader from proposing the same mechanism.

Measurements run on the Bazzite deck/desk host, which is `local-inference-host`
as well; S5 needs a second Atomic node because it is the one that asks what a
fresh image carries. Every spike logs the host's image version, systemd version
and SELinux mode in its record, because those three decide most of the answers.

## S1 — Scope a view to one profile

**Requirement served:** R7, R5, R9, R13, and the reference-farm case.

The question the project fails if it cannot answer: can an operator path be made
readable, read-only or read-write, by **exactly one profile and no other
account**, while the operator's home stays at its private mode?

The candidates, each measured and none assumed:

- a FUSE view (`bindfs`, `rclone mount`) mounted by the operator with
  `allow_other`: expected to fail the criterion outright — the mount becomes
  readable by every account on the host — and the failure is worth recording,
  because it is the shape the first draft of d252 leaned on.
- a FUSE view whose daemon runs privileged inside the session's own mount
  namespace, exporting with `default_permissions,uid=<profile>`: expected to
  pass without the `user_allow_other` edit, which would delete a candidate host
  edit rather than add one.
- a bind mount set up in the session's private mount namespace (`PrivateMounts`,
  `BindPaths`): expected to pass for a read-write grant into a private home,
  where a group-plus-ACL grant cannot reach without widening traversal.

**Pass criterion:** from profile A the path reads (or reads and writes); from
profile B, from a plain operator shell and from a process outside the session,
it is absent or refused. Read-only mode holds against a write attempt made by
the profile.

**Second question, same run:** one source granted to several profiles — does the
reference-farm case need one grant per profile (N mounts on one tree) or can one
view fan out while staying invisible to every account that was not named? Record
whichever cost is real; the answer decides whether fan-out is a contract
requirement or a helper convenience.

## S2 — Start a session as a profile

**Requirement served:** R11, R13, R12, and the environment a workload inherits.

Which mechanism starts a workload as a profile without a password, and what does
the session actually get?

The candidates: `systemd-run --uid=<profile>`; `systemd-run --machine=<profile>@.host`
against the profile's user manager; `machinectl shell`; a `sudo` rule narrowed
to the session wrapper. Each is measured for the polkit action or sudo rule it
requires, and for whether the host needs an edit R13 would have to list.

The environment is half the answer and is easy to lose: `systemd-run` starts a
unit, not a login session, so record what the workload sees for
`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `HOME`, the dbus socket, and
whether rootless podman runs inside — with lingering on and off, since criterion
R12 has to hold for a fresh profile with no linger configured.

**Pass criterion:** a command runs as the profile with no password prompt, its
output is observable and killable as a unit, podman rootless starts inside it
and pulls an image, and the only host change needed is one the contract is
willing to list.

**Open with it:** the secrets path. A session needs the vault-derived environment
[d046](../docs/d046-infisical-run.md) provides on the operator side; whether a
profile's session can get it (and under which identity) decides whether R11
carries secrets at all. Measure, then state — a profile with no vault identity
cannot hold the fleet's credentials, whatever the launcher does today.

## S3 — Fix the shape of a profile account

**Requirement served:** R1, R2, R3, R4.

Cheap, and it arms the rest: what `useradd` produces on the target image and
what each default costs.

Record the home mode, the shell field, the subuid/subgid slice size and start,
the account's visibility at the greeter and on a console, what a locked password
does to `systemd-run`/`machinectl`, and which groups a GPU workload needs
(`render`, `video`) — that last one is a privilege R2 leaves unassigned
for, so measure what device access costs before deciding where it fits.

Also measure what a private home does to a group-plus-ACL grant on a descendant:
how many ancestor modes would have to widen, and whether the group membership
that would carry it scales past one grant. That result feeds S1's third
candidate rather than deciding anything on its own.

## S4 — Trace a grant through its lifetime

**Requirement served:** R9, R16, R15, R8.

Run one grant through create, use, revoke, re-create, and a second grant that
overlaps the first on the same path. What a reader of the state must be able to
see after each step decides `grants`' output and whether "state reads back from
the host" (R16) is achievable for both modes.

Specifically: does a revoke stop an already-open descriptor, a working directory
inside the view, and a process spawned before the revoke? Does a re-grant
restore the same path identity? Does a `/var/home` spelling and a `/home`
spelling of one path collapse to one grant (R8)?

**Pass criterion:** each step is stated as observed behavior, not as policy, and
the immediacy R9 claims is exactly what the measurement supports.

## S5 — Inventory what a fresh Atomic image carries

**Requirement served:** R14, R13, R7, and the host-family section.

On a freshly provisioned Atomic node, before any helper runs: which of the
binaries the candidates need (`bindfs`, `rclone`, `fusermount3`, `setfacl`,
`systemd-run`) the image already ships, and what each of the others costs — a
`rpm-ostree` layer the contract forbids, a static binary in the folder, or a
container.

Then the SELinux half, which the d249 experience says to measure rather than
reason about: the context of a fresh profile's home, of a FUSE view crossing
users, and of a podman store writing inside a profile — which of them needs a
relabel, and what that relabel costs on a tree that crosses a grant.

## Order

S1 and S2 are decisive and run first; each is a day on one host and each closes
the requirements that hold the whole design up. S3 is cheap and can run beside
them. S4 needs S1's mechanism for its candidates to exist. S5 needs the second
node and is the last, except that its dependency inventory can start on the
first host immediately — it is a `command -v` list.
