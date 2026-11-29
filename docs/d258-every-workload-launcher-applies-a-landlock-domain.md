---
id: d258
type: module-design
status: draft
title: "d258 — every workload launcher applies a Landlock domain and fails closed"
parent: androidfied-bazzite
references: [workload-isolation-and-egress, workload-provisioning, d252]
tags: ["landlock", "lsm", "workloads", "isolation", "kernel"]
---

# d258 — every workload launcher applies a Landlock domain

This record makes a Landlock domain a precondition of starting a workload:
every launcher applies one ruleset before `exec`, and "cannot apply" is a
start-up failure that names its fix (`CONFIG_SECURITY_LANDLOCK`, `lsm=`) rather
than a warning, because the kernel cannot report the absence of a domain. It was
written as DR-056 in the dotfiles tree and is still proposed — no launcher
exists, and which wrapper applies the ruleset is an open choice. It does not
decide the other containment a workload carries, nor the per-workload rights
each launcher must grant; read it with [workload isolation and
egress](../androidfied-bazzite/workload-isolation-and-egress.md) before writing
one, because the consequences owe each unit a start-up self-test and a recorded
deliberate denial.

## Status

Proposed on 2026-11-26 and not in force. No launcher exists yet.

## Context

The host enables `landlock` at boot (ABI 11, measured from inside a rootless
container), SELinux targeted policy leaves `deck`'s own session `unconfined_t`,
and none of the root-managed hooks fit the workload path: Quadlet has no
Landlock setting, systemd has none either, and the BPF-LSM
`RestrictFileSystems=` allow-lists filesystem _types_, not paths. Landlock is
the only per-workload containment that needs no root, no policy and no module,
that a container can apply for itself, and that cannot be removed from inside —
not even as uid 0 in its own user namespace. What decides whether it is worth
anything is the failure mode. The kernel keeps the three states apart and checks
initialisation _before_ the ABI probe (`security/landlock/syscalls.c`): `ENOSYS`
when built without `CONFIG_SECURITY_LANDLOCK`, `EOPNOTSUPP` when built but
absent from `CONFIG_LSM`/`lsm=` — so even the version query fails — and an ABI
number otherwise, with `EINVAL` for rights the ABI does not know. Nothing in the
kernel requires that a domain exist, and neither audit records nor tracepoints
can report the _absence_ of one: a launcher that swallows the error produces a
workload that looks confined and is not.

## Decision

Every workload launcher applies one Landlock ruleset before `exec`, and "cannot
apply" is a startup failure, not a warning: `ENOSYS`, `EOPNOTSUPP` and an ABI
older than the rights used are all errors, each reported by name with its fix
(build `CONFIG_SECURITY_LANDLOCK=y`; prepend `landlock,` to `CONFIG_LSM` or to
`lsm=`). Handled rights are masked to the probed ABI, never assumed. The ruleset
handles the whole filesystem surface and grants only the workload's own state
directory, its view, and the media it must read; TCP bind/connect only for the
ports it serves or uses; unix socket connect only for the sockets it needs,
never the session bus by default; signals scoped; device `ioctl` only where
required. Capability and namespace restriction are not claimed, because they are
ABI 12 and absent from this 7.3 kernel. The domain wraps the workload process —
a unit `ExecStart=` prefix or the container entrypoint — and never
`podman`/`runc`, because sandboxed threads may not call `mount(2)` or
`pivot_root(2)`.

## Consequences

A host that drops `landlock` from `lsm=` now fails its workloads visibly instead
of silently relaxing them; the failure is the feature. The domain costs nothing
at start-up and stacks under SELinux MCS and the `bpf` LSM, and it is inherited
by the whole process tree, so the workload's own children cannot shed it. The
cost is a per-workload allowlist that will be wrong the first time: each unit
therefore carries a start-up self-test (an access that must be denied, checked
before the real work starts) and one deliberate denial recorded at install time,
because absence of audit records is not evidence of a domain and
`LANDLOCK_ADD_RULE_QUIET` (ABI 10) can hide a real one. `auditd` being enabled
and its backlog not full is a prerequisite for trusting the record stream at
all.

## Untested

No launcher exists yet. The ABI 11 probe and the errno behaviour were measured
in this workspace, but the wrapper is still an open choice (`landlock-restrict`,
`landrun`, or a small helper around the
`landlock_create_ruleset`/`add_rule`/`restrict_self` calls the kernel
documents), and applying a domain to `podman` itself is explicitly out of scope.
Do not read this record as a claim that any workload is confined today.
