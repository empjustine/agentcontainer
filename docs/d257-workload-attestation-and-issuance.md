---
id: d257
type: module-design
status: draft
title: "d257 — androidfied-bazzite: workload attestation over a root-owned socket, and what the issuer may ask for"
parent: androidfied-bazzite
depends-on: [d256]
references:
  [
    androidfied-bazzite-design,
    androidfied-bazzite-open-points,
    d252,
    d256,
    d258,
    d129,
    d255,
    vault,
    d046,
    self-hosted-workload-identity,
  ]
tags:
  ["isolation", "bazzite", "profiles", "identity", "attestation", "secrets", "unix-socket", "draft"]
---

# d257 — workload attestation over a root-owned socket

A workload needs the credential for its own bucket, and it must get it without
the fleet's vault credential ever existing in a process that workload's uid can
read. This record decides the channel: a Unix socket owned by a root-owned
issuer, authenticated by the kernel alone, answering only for the connecting uid.

It settles the mechanism, not the vault's contents: what the issuer asks for, and
whether the vault can scope an answer to one workload, is
[d129](d129-agent-vault-2.md)'s work.

## Why this needs an answer at all

The contract hands each workload a secret issued against its identity
([DESIGN](../androidfied-bazzite/DESIGN.md), R6/R7), and from
[d256](d256-androidfied-bazzite-storage-and-sessions.md) that issuance is the
module's one mechanism. Nothing yet says how a workload proves which workload it
is, and the naive answers are all worse than they look: a secret in the
environment is visible to unprivileged clients of the unit, a secret in the
workload's home is readable by everything sharing that uid, and a broker running
_as_ that uid cannot withhold anything from it either.

## The kernel is the attestation

`SO_PEERCRED` reports the peer's uid, gid and pid as recorded by the kernel when
the connection is established — `connect()`, `listen()` or `socketpair()`,
whichever formed it — and the client cannot influence the values, since they
never travel as payload. That is the whole authentication: unforgeable because
the kernel observes it, rootless because reading it needs no privilege, and
userspace-only because nothing outside the socket is involved.

The corollary is a rule about the protocol, not a detail of it: **the request
carries no identity.** No workload name, no uid, no token — only a request for
what the connecting uid is entitled to. Any identity a client can name is a claim
it can forge, and an issuer that honours a named workload is a confused deputy.
The issuer resolves `uid → workload` itself and refuses a uid that is not a
provisioned workload account.

This also fixes what the attestation can _not_ say. It attests which uid is
asking, not which binary is running as it, and not that the workload is
unaltered. That is the correct strength rather than a shortcoming: the boundary
this module defends is the uid, so an attestation of the uid is exactly as strong
as the thing being defended, and anything stronger would need a privileged device
the contract declines to grant.

## The socket lives in a root-owned directory

A socket is only as trustworthy as the directory that holds it. The workload's own
`$XDG_RUNTIME_DIR` is its writable property: it can unlink the socket, replace it
with its own, and race a client onto the replacement — and the directory itself
disappears when the last session ends, unless lingering keeps it. So the socket
sits in a root-owned directory (`/run/agentcontainer/identity/`, mode 0700) as
`<uid>.sock`, mode 0600 to that uid. The workload can connect and nothing else:
it cannot remove, replace or create one.

That placement is also what makes the issuer's own credential safe. An issuer in
a root-owned directory, running as root, holds the vault credential in a process
whose memory and environment the workload's uid cannot read — which is the
property a broker under the workload's own uid can never have.

## What the issuer asks for, and what it returns

The issuer authenticates to the **agentcontainer vault** API — the vault unit
([vault](../vault/README.md), [d255](d255-vault-unit.md)), reached through the one
loader every secret-taking command runs through ([d046](d046-infisical-run.md)) — with
its own credential, asks only for the secrets
of the workload the connecting uid maps to, and returns those over the connection.
The workload receives its object-storage credential and nothing else: no bucket
list, no other workload's key, no store management verb. Everything the returned
credential then reaches is the store's business, per
[d256](d256-androidfied-bazzite-storage-and-sessions.md).

The vault's part is to be able to answer that narrowly. Whether it can scope a
response to one workload, and what the issuer presents to prove itself, is
[d129](d129-agent-vault-2.md)'s design to decide and the vault unit's code to carry
([vault](../vault/README.md)); this record fixes only that the request is narrow and
that the answer crosses back through the attested connection.

## Consequences

- A workload cannot ask for, and never sees, another workload's secret even while
  the vault's own storage of those secrets is less structured than it will become:
  the channel is scoped by the kernel, so the read-across path closes before the
  vault is finished.
- The socket surface is root-owned code with a uid map and a vault client, and it
  has to exist before any capability does. [d258](d258-workload-manager.md) decides
  that the workload manager hosts it rather than a process per workload: the manager
  already created the account and the socket, so a second component would have one
  caller and no privilege boundary to add.
- The uid map is state the issuer must resolve without a private ledger (R16):
  account existence and the workload's own label answer it.
- A workload that finds no socket, or a socket that no longer answers, fails. That
  is the same denial of service the store's unreachability already produces
  ([d256](d256-androidfied-bazzite-storage-and-sessions.md)), and it is not
  buffered here either.
- The credential is short-lived by construction rather than by policy: it exists in
  the issuer's memory for one answer and in the workload's own process space
  afterwards, and no durable copy is written on either side.

## Alternatives rejected

- **A broker unit under the workload's own uid.** Same-uid processes read that
  broker's environment and memory, so it adds a protocol and no boundary.
- **`SetCredential=` on the user unit.** systemd exposes unit properties over
  D-Bus and warns that environment set on a unit is visible to unprivileged
  clients; a secret handed to the user manager is a secret handed to the
  workload's uid.
- **A per-workload client certificate.** The private key has to rest where the
  workload can read it, so the key becomes copyable by anyone holding the file —
  a kernel fact traded for a file fact, strictly weaker.
- **TPM or vTPM attestation** ([self-hosted-workload-identity](self-hosted-workload-identity.md)).
  It needs a privileged device the contract does not grant, and it attests machine
  and boot state rather than which workload is asking: the wrong subject.
- **A token in the workload's environment** while calling the vault API directly.
  The same exposure as `SetCredential=`, plus a network surface and a rotation
  problem the module would own.
- **Naming the workload in the request.** The one thing the client must not be
  able to say.

## Verification

Nothing is verified: no issuer exists, no socket has been opened, and no
attestation has been exercised. The first checks are behavioural and cheap — a
second uid cannot open the socket, a hand-crafted request naming another workload
changes nothing, and no secret appears in the workload's environment or its home —
and they belong in this module's tests rather than in a measurement, since they
exercise code rather than establish a host fact.
