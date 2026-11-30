---
id: d265
type: module-design
status: active
title: "d265 — juntapanelas exists because quadronegro and its predecessors were too hard to compose"
parent: juntapanelas
references: [juntapanelas, d263, d264, gocryptfs-wire, workload-manager]
tags: ["storage", "naming", "composition", "juntapanelas"]
---

# d265 — why juntapanelas exists

This record retires the name `quadronegro` and states the reason the object
store is its own layer: **quadronegro and the systems before it were too hard to
compose in a reasonable manner.** It does not restate what the store is
([d263](d263-juntapanelas-is-byte-transparent-object-storage.md)) or where crypto
sits ([d264](d264-gocryptfs-wire-is-a-separable-layer.md)).

## Status

Active. It records the owner's ruling on why the layer exists; nothing is
implemented.

## Decision

- **`quadronegro` is not the current pool's name.** [d266](archive/d266-pool-is-named-quadronegro.md) (originally d260)
  named the legacy Btrfs pool after it; that record is deprecated and archived. The
  current system is the legacy pool being drained, and it will not become
  quadronegro.
- **`quadronegro` was the composable-persistence ambition, and it failed on
  composition.** It tied the medium, the crypto, the key, the mount, the
  containers and one ordered boot/shutdown chain into a single unit, so no layer
  could be replaced, tested, trusted or restored on its own. The systems before
  it had the same failure in a different arrangement.
- **juntapanelas is the response.** One byte-transparent object store takes
  opaque bytes and makes straight verified copies over several disks through
  object operations, with an S3 facade. Crypto is a separate layer, identity is
  the workload manager's, and a POSIX view is optional; each can be composed,
  replaced or left out, and the store has no boot/shutdown chain.
- **The pool's host labels are legacy facts, not the name.** `/var/mnt/quadronegro`,
  the `quadronegro-*` unit names and the dotfiles manifest keep the old token
  until the pool is drained; they do not adopt it for the replacement.

## Consequences

d266 (originally d260) is deprecated and archived, and its decision is not in force. A reader asking
"what is quadronegro" gets this record; a reader asking "what is the store" gets
d263. The retired token survives only in the reference notes' titles; the pool's host
labels (`/var/mnt/quadronegro`, the installed unit names) stay until it is
drained, and the dotfiles manifest is deleted with the declaration.
