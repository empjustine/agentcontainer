---
id: androidfied-bazzite-open-points
type: module-design
status: draft
title: "androidfied-bazzite — what still blocks, most blocking first"
parent: androidfied-bazzite
depends-on: [androidfied-bazzite-design, d256]
references:
  [d252, androidfied-bazzite-spikes, d129, d046, d255, vault, self-hosted-workload-identity]
tags: ["isolation", "bazzite", "profiles", "ephemeral", "secrets", "blockers", "draft"]
---

# What still blocks, most blocking first

A ranked register of what the project cannot answer yet, after the rulings in
[d256](../docs/d256-androidfied-bazzite-storage-and-sessions.md). Each entry
states its kind (missing, ambiguous, or over-defined), why it blocks, and what
settles it — it names no mechanism itself. The order is the content: an entry
that changes the answer to another one ranks above it. The reader is whoever
picks the next step of the work rather than the next helper; the contract the
entries sit under is [DESIGN.md](DESIGN.md), and the measurements are
[SPIKES.md](SPIKES.md), numbered in this register's order.

## Status

Draft. Every `(unconfirmed)` requirement in the contract names one of these
entries, and every measurement names one too, so the three documents move as one.
The persistence side is not listed at all: bucket lifecycle, encryption,
re-keying belong to gocryptfs-wire, and bucket lifecycle, reclamation and size
belong to juntapanelas — units of this tree whose own records settle them — and an entry about them
would be this side's work filed in the wrong folder. Questions decided rather than
answered sit at the bottom rather than in a deleted section, so the ranking's
reasoning stays checkable.

## The ranking

| rank | point                                          | kind      |
| ---- | ---------------------------------------------- | --------- |
| 1    | The vault's narrow answer to the issuer        | missing   |
| 2    | What the image carries                         | missing   |
| 3    | Whether a sessionless unit starts what we need | missing   |
| 4    | A full home                                    | missing   |
| 5    | Where the unit's tests run                     | ambiguous |
| 6    | The class label under Android naming           | ambiguous |

## The vault's narrow answer to the issuer

**Kind:** missing — and it belongs to the vault's work, not to a ruling here.

The mechanism is decided
([d257](../docs/d257-workload-attestation-and-issuance.md)): a root-owned issuer
owns a per-uid socket, reads the peer's credentials from the kernel, resolves
`uid → workload` itself, and asks the vault for that workload's secrets only. What
the vault owns is the narrow answer — that a request scoped to one workload
returns that workload's secrets and nothing else, and what the issuer presents to
prove itself. Workload identities are the vault's responsibility, and its unit is
here: [vault](../vault/README.md) ([d255](../docs/d255-vault-unit.md)), designed in
[d129](../docs/d129-agent-vault-2.md) and entered through the one loader
([d046](../docs/d046-infisical-run.md)). The same identities are what a unit's bus
address would answer to, so the sessionless unit's environment is short one piece
until they land.

This ranks first because it is the mechanism every capability runs through, and it
decides whether the module can say _isolation_ or only _isolation of files_.

Asking for and revoking a capability is one verb rather than two: the workload
connects and asks for what its uid is entitled to, and revoking is the issuer
answering nothing. That is why neither has an entry of its own.

**What settles it:** research into preventing both an evil-maid tamper and
whole-system theft from leaking credentials, then the vault scoping an answer to
one workload, then the behavioural checks on this side — a second uid cannot open
the socket, a request naming another workload obtains nothing, no secret appears
in the workload's environment or its home, and an ungranted workload reaches no
store at all.

## What the image carries

**Kind:** missing — a fact about the host, not a decision.

R3, R10, R15 and the host family's three invariants rest on what a fresh Atomic
host already has: an enforcing SELinux, a systemd new enough for the lingering
user manager and `machinectl`, a `useradd` that allocates subuid/subgid, and
enough of a tmpfs budget to give each account its home. Each is checkable in an
afternoon and each retires options below.

Nothing here needs a ruling, which is why it ranks above the entries that do — it
is the cheapest way to shrink the rest of the list.

**What settles it:** one inventory of a clean host, taken before a helper touched
it. That is M1.

## Whether a sessionless unit starts what we need

**Kind:** missing.

R10 starts a workload under `user@<uid>.service` with nobody logged in, and nothing
has shown that a rootless container and a VM both come back after a reboot from
that position. The tmpfs runtime directory answers where the environment comes
from; it does not answer whether the units run.

The known cost is the VM's: it runs without `/dev/kvm` by decision, so the entry
also asks what the simplified design costs.

**What settles it:** a measurement rather than a ruling — create the workload, enable
lingering, start both units, reboot, and record which returned, what each saw, whether
the manager had recreated the leaf mount before the unit started, and the VM's startup
figure. That is M2.

## A full home

**Kind:** missing.

R4 says the account's home is a sized tmpfs at a nested path, and the manager mounts
it ([d258](../docs/d258-workload-manager.md)); the nesting is what keeps the home off
the runtime directory's filesystem — one `size=` and one `nr_inodes=` per leaf, against
logind's single `RuntimeDirectorySize=` covering the runtime dir, so a full home cannot
starve the manager's sockets and the runtime dir cannot be exhausted through the home.

What the ruling does not settle is the size of the pages it produces, and what happens
when they run out — one question, because the figures only matter against the failure:
whether the workload's own `MemoryMax=`/`MemoryHigh=` is enough to make it
`systemd-oomd`'s first victim when a full tmpfs becomes memory pressure (shmem pages
are charged to the faulting process's cgroup, which is what makes the cap the right
lever), whether the holder directory is genuinely unwritable to the account — a
writable real parent is a bypass straight to the disk — the SELinux label the mount
needs under enforcing, and therefore what the manager may write when it creates a
profile (R14, R18).

**What a full home does.** R4 makes the home small, which buys a clean reclaim story
and owes an answer to what happens when it fills: a workload that runs out mid-write,
a unit that restarts into the same wall, or a failure that stops it until an operator
acts. The store is no fallback here, because the contract says the home is where a
checkout lives, and performant disk is a privileged layer the contract does not
define — so the remedy is out of scope and the entry is only about what the module
reports when it happens.

The answer is not a ruling so much as a decision about that report, and it decides
whether a build-heavy workload is merely slow or impossibly so.

**What settles it:** one measurement: confirm the manager's mount preceded
`user@<uid>.service` — and that a failed mount stops the workload rather than letting
it write to disk — then fill the home with a checkout-shaped tree and record who fails
first: `ENOSPC` at the writer, an inode exhaustion, or an OOM kill by `systemd-oomd`,
which report differently and must not be conflated. In either case whether
`$XDG_RUNTIME_DIR` and the manager survived, with the home's SELinux label recorded
under the host family's enforcing mode. That is M3.

## Where the unit's tests run

**Kind:** ambiguous.

Every acceptance check in [DESIGN.md](DESIGN.md) needs an account, a user unit or
a mount, and `./test.sh` runs on dev sandboxes that have none of them. The unit
declares its tests skip loudly off-host, which keeps the sweep green and also
means a broken helper can pass it.

**What settles it:** a ruling on the tier — which checks are pinned in a skipping
test, which are a documented host procedure, and which are measured once and
recorded. Without it the project's verification lives only in a transcript.

## The class label under Android naming

**Kind:** ambiguous.

R17 adopts Android's spelling for the account and pushes the workload class into a
label. Where the label lives decides how an operator answers "which account is the
agent?" — a group suffix, a comment in the bucket name, a directory, or a lookup
table the helper keeps. The last would violate R16.

**What settles it:** a one-line ruling; it blocks nothing but readability.

## Settled by decision

Listed so a later reader does not reopen them: isolation here and persistence
there · **nothing is ambient**: a workload is born with no store access, and
persistence arrives only as a capability — a secret issued against that workload's
identity, which is what the identity answers with a bucket and a view, the manager
issuing the key · encryption shape and re-keying are gocryptfs-wire's;
bucket lifecycle, reclamation and size reporting are juntapanelas' · the profile's home is a small
per-user tmpfs and a checkout there is disposable · an unreachable store is a denial
of service, with no buffering · a workload is created and deleted and is ephemeral
by construction · no device group, and performance is the accepted casualty ·
sealing is machine-bound on purpose and keys are portable by wrapping, both on the
persistence side · how a secret reaches a unit: a root-owned issuer answering one
narrow verb on a per-uid socket, authenticated by the kernel's peer credentials and
by nothing the client can name (d257) · the host side has exactly one privileged
component — a root-owned manager whose four verbs are the account, the leaf mount,
the user unit and the socket, with no setuid helper, no polkit rule, and nothing it
starts privileged (d258) · a privileged layer — performant disk access,
a GPU, hardware virtualization — is outside the contract entirely, undefined rather
than deferred, and a workload that would want one runs without it · profiles are
named Android's way.

Two of those deserve their owner named rather than an entry: sealing and the
portable wrapped key are [self-hosted-workload-identity](../docs/self-hosted-workload-identity.md)
and the store task's, and the absence of a bus address until workload identities
land is the vault's.

## Removed by the decisions

The questions earlier drafts ranked, kept so nobody reintroduces them: what the
store promises and how to probe it (the store's task owns it, and the answer is a
key plus a slow mount); whether conditional writes are obtainable through a
filesystem layer (the API carries them, and the mount is slow on purpose); where a
split secret's two halves live (one key per workload, given to the account); how a
secret reaches a unit (a root-owned manager, one narrow verb, kernel peer
credentials);
who mounts the tmpfs leaf and who owns the socket (the manager, d258);
what a wipe is and what a size report says (persistence, not here); what happens
offline (a denial of service, accepted); whether the home is disk or memory (a
per-user tmpfs, because performant disk is a privilege this contract does not
grant); whether a class gets a device group (it does not, and neither does it get a
capability); the host-side FUSE grant view and its `allow_other` line; the
per-grant mount unit; the polkit rule and the session helper; the
`(owner, path, mode)` grant tuple and its listing surface.
