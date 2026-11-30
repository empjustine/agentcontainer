---
id: workload-manager
type: module-design
status: draft
title: "workload-manager — the one root-owned side, its attestation and the workload identity"
parent: architecture
references: [d257, d258, d256, vault, d255, workload-provisioning, key-custody, androidfied-bazzite]
tags: ["workloads", "identity", "attestation", "secrets", "systemd", "draft"]
---

# workload-manager

The workload manager is the **one privileged component** on the workload side: it
creates an account, mounts the memory-backed home, starts another user's manager
and owns the per-uid socket that answers a workload's identity. It is a proposed
draft, not materialized — no helper, unit or socket exists. Attestation is its own
document ([d257](../docs/d257-workload-attestation-and-issuance.md)) and belongs
with this manager; workload identity, including the key a workload receives, is
this side's rather than persistence's ([key custody](key-custody.md)).

It does not own the isolation contract ([androidfied-bazzite](../androidfied-bazzite/README.md)),
the bytes ([juntapanelas](../juntapanelas/README.md)), crypto ([gocryptfs-wire](../gocryptfs-wire/README.md))
or the vault's contents ([vault](../vault/README.md), [d255](../docs/d255-vault-unit.md)).
The reader is whoever builds the manager or a workload declaration; the decisions
are [d258](../docs/d258-workload-manager.md) (the manager is the one privileged
side) and [d257](../docs/d257-workload-attestation-and-issuance.md) (attestation
over a root-owned socket).

## Status

Draft, and nothing is implemented. The manager is one component with four verbs —
create an account, delete it, mount/unmount its leaf, start/stop its user unit,
and own its socket — and its design is settled enough to build against, not enough
to claim a secret boundary (the vault still answers broadly).

## Shape

| piece        | job                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| manager      | the four root-owned verbs, idempotent, again at boot with nobody logged in                                                     |
| attestation  | a per-uid socket in a root-owned directory; `SO_PEERCRED`, no identity in the request, `uid → workload` resolved by the issuer |
| provisioning | one workload declaration rendered into sysusers/tmpfiles/slice/Quadlet and the vault grant                                     |
| identity     | the key a workload receives is issued against its identity; the store never holds a key daemon                                 |

## What stays out

The manager does not touch durable state: it creates identity and starts a
workload, and every property of the bytes — where they live, how many copies,
when they are reclaimed — belongs to [juntapanelas](../juntapanelas/README.md);
encryption and re-keying belong to [gocryptfs-wire](../gocryptfs-wire/README.md).
That line is why this module can be reviewed as a whole.
