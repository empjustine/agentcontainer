---
id: d266
type: module-design
status: deprecated
title: "d266 — the pool is named `quadronegro`; `unraid` only in the `X-at-home` meme"
parent: architecture
references: [quadronegro-at-home-design, quadronegro-gap-register]
tags: ["pool", "naming", "storage", "systemd"]
---

# d266 — the pool is named `quadronegro`

This record fixes what the pool's components are called and what may carry the
name: unit, job, mount-point, id and document names use `quadronegro`, the
repository keeps `unraid-at-home`, and a bare `unraid` names none of them. It
was written as DR-054 in the dotfiles tree and amended there the same day to
drop the hyphen, because systemd escapes `-` as `\x2d` in unit names:
`/var/mnt/quadro-negro` is `var-mnt-quadro\x2dnegro.mount`, so the pool target
referenced a unit that did not exist. It decides the token only, not the
filesystem, the member count or the mount layout — [the candidate
design](../../juntapanelas/quadronegro-at-home-design.md) and [the gap
register](../../juntapanelas/quadronegro-gap-register.md) own those — and the
amendment's `systemd-escape` check is the part to re-read before naming
anything.

## Status

Deprecated: the name is retired by [d265](../d265-juntapanelas-exists-because-quadronegro-could-not-compose.md).

Accepted (applied) on 2026-11-25, and amended the same day: the
spelling is `quadronegro`, no hyphen.

## Context

The declarative pool work named units, jobs and paths with `unraid` unqualified
(`unraid-pool.target`, `config/upkeep/unraid.json`, `/var/mnt/unraid`). That
reads as a claim that this host runs an Unraid array, which it is not: one Btrfs
filesystem over LUKS members on mismatched transports is a worse, partly
non-functional version of an array. The only place that claim is a joke is the
repository name `~/unraid-at-home`, where `X-at-home` already says "strictly
worse and not really X".

## Decision

Component names use `quadronegro` — "the persistence board": persistent, not
necessarily hot or fast, not necessarily all writable, intended to be correct
rather than guaranteed error-free. `unraid-at-home` stays as the repository name
and as a literal path; bare `unraid` is not used for a unit, job, mount point,
spec id or document name.

## Consequences

`config/`, the dotfiles tree's `config/upkeep/quadronegro.json` and
its `quadronegro-*` jobs, `/var/mnt/quadronegro`, and the pool notes with
their ids all moved in one step; the examples stay uninstalled, so the
rename was a documentation change. The meme keeps working where it belongs, and
a future component cannot inherit the product name by accident.

## Amendments

**2026-11-25.** The spelling is **`quadronegro`**, no hyphen.
The hyphenated form breaks every path-derived unit name — systemd escapes `-` as
`\x2d` in unit names, so `/var/mnt/quadro-negro` is
`var-mnt-quadro\x2dnegro.mount`: the pool target referenced a unit that does not
exist and the fstab drop-in directory was never read. The decision above stands
(component name, meme reserved for the repository); the token is `quadronegro`,
the mount point `/var/mnt/quadronegro`, and any future name must stay
hyphen-free for the same reason. Verify with `systemd-escape -p --suffix=mount
<path>` before naming a mount unit in a unit file.
