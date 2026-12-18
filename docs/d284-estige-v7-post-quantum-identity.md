---
id: d284
type: module-design
status: active
title: "d284 — estige v7: post-quantum identity — ML-DSA certificates, pinned and named"
parent: estige
depends-on: [d169]
references: [d131, d211, d236]
tags: ["estige", "crypto", "post-quantum", "mldsa", "identity", "generation-v7"]
---

# d284 — estige v7: post-quantum identity

This record claims **deployment generation v7**: v5's edge, admission proofs and
inner TLS 1.3 session stay as d169 records them, and the identity underneath
them moves from Ed25519 to ML-DSA-65. It is a generation rather than a v5
amendment because a v5 node refuses a v7 peer at admission, and that refusal is
deliberate.

## Status

Active. **Both phases are implemented on `estige-v7` and deployed, working**:
ML-DSA-65 and Ed25519 host keys, `v3` proofs beside `v2`, and the certificate
named on the wire by `e-key` instead of carried. v7 is the deployed generation.

## Generation numbering

d108 owns the tree-wide table; this record claims its seventh row. v6 (d211) is
the other incompatible cut-over, and it is the opposite trade: v6 moves
authentication to the Funnel front door and drops the proofs this generation
keeps. The numbering names deployment shapes, not envelope versions — the proof
envelope's token is a separate vocabulary (d131) and moves here to `v3` because
the signature algorithm changed, not because the generation did.

## Problem

Every identity in v5 is one Ed25519 key, doing three jobs: the self-signed
certificate that pins the peer, the `e-relay-auth` / `e-exit-auth` admission
proof, and the CertificateVerify of the inner TLS session. NIST IR 8547 (final,
October 2026) deprecates EdDSA after 2030 and disallows it after 2035, and a
cryptographically relevant quantum computer recovers that key from the very
bytes every peer holds as a pin.

The key exchange is already answered: d169's amendment pins the inner session to
X25519MLKEM768, so a recorded session's bytes stay confidential. What remains is
authenticity — a forged identity needs no recorded traffic to be useful.

## Decision

One ML-DSA-65 key per host (`crypto/mldsa`, FIPS 204), in the same
one-certificate, no-CA shape v5 uses.

- **The certificate is a store fixture.** `relay.json` and `exit.json` rows keep
  their shape; `public` carries the ML-DSA certificate DER. A row grows from
  279 bytes to roughly 5.5 KB, and the staged-rotation semantics of d133 and
  d169 — two rows under one name, either verifies — do not change.
- **The wire names the certificate; it never carries it.** A new
  `E-Key: base64url(SHA-256(cert DER))` header replaces `E-Pub`, at 43
  characters against 7.3 KB. It has the printed fingerprint's shape — 43
  unpadded base64url characters — with no `SHA256:` prefix, and it hashes the
  certificate where the fingerprint hashes the key (see Consequences).
- **The proof token versions the signature.** `v3` joins `v2`: ML-DSA-65 proofs
  sign `estige/v3/<direction>`, and `v2` stays accepted while an Ed25519 row is
  pinned, which is what makes a staged rotation possible.
- **Hints stop carrying certificates.** `seen_hosts` reports the principal name
  and the key id, under the same 32-events-per-window budget of d236.
- **Two phases, because the wire changes twice.** Phase A keeps `E-Pub` and adds
  ML-DSA parsing plus `v3` proofs, so both ends upgrade a binary and then
  rotate keys at leisure; phase B replaces `E-Pub` with `E-Key` once every node
  runs phase A. A node in the other phase is refused by the camouflage 404, the
  same fail-closed shape every generation mismatch already takes.

`estige keygen` mints ML-DSA-65 by default and keeps `-key ed25519` for a peer
still pinning a v5 key, so the mint that provisions a new node is the v7
identity and a v5 key is only ever an explicit choice. `-principal` is required
(d132): the principal is the name a peer pins, so a bare `estige keygen` writes
nothing and prints its usage instead of deriving an identity from the hostname.

## Incompatibility

A v5 binary refuses a v7 peer before computing anything:
`parsePrincipalCertificate` requires an Ed25519 public key, so an ML-DSA
certificate is a malformed `e-pub` and earns the camouflage 404. The reverse
holds for the same reason. v6 shares no admission path with either — it has no
proofs to compare — so this generation neither depends on nor blocks it.

## Header weight on the measured edge

The public Funnel h2 hop was measured on 2026-12-04: it carries a total request
header block of 63 KB and resets the stream at 64 KB, and the limit is the total,
not one line. Phase A cost about 5.5 KB of certificate plus 3.3 KB of proof per
direction with an order of magnitude to spare, so capacity never shaped this
decision; wire economy and keeping attacker-chosen key material off the hint
path did.

The exit's own servers are the lower ceiling: `main.go` caps request headers at
16 KiB (16 704 bytes after Go's h2 adjustment). Phase A spent about 12.2 KB of
it; phase B spends about 4.5 KB — a 43-character key id plus a 4 412-character
`v3` proof — which is the whole point of the second phase. A new per-request
field is still a design decision rather than an increment.

## Consequences

- The inner session carries ML-DSA CertificateVerify. TLS 1.3 is already the
  floor, which is the only condition ML-DSA certificates impose.
- The pinned pools, the empty-subject certificate shape, the 15-year window and
  the EKU rules stay exactly as d169 states them; only the key type moves.
- The printed fingerprint stays a key hash, which is d132's rule: one key has
  one fingerprint however it was imported. The wire key id names the
  certificate instead, because a re-minted row can share a key with the row it
  replaces and only the certificate separates the two.
- A store row grows to roughly 5.5 KB per peer, and `seen_hosts` stops being a
  pasteable helper fragment: admission needs the whole certificate, which the
  operator obtains from the peer's `estige keygen` output out of band.
- The hint costs 43 characters: `seen_hosts` carries the claimed name and the
  key id, so the 32-events-per-window budget bounds a few dozen bytes rather
  than a certificate. A key id is free to mint, which is what the budget is
  for.
- The wire shrank from about 12 KB to about 4.5 KB per direction, and an
  unauthenticated probe costs a decode plus a lookup instead of a certificate
  parse plus a self-signature check; only a key id that matches a pin reaches
  a signature verify.

## Alternatives rejected

- **Keep `E-Pub` and send the certificate.** Fits the measured edge, but pays
  7.3 KB on every request and response, and keeps attacker-chosen certificate
  bytes on the hint path.
- **Two certificates per row, both on the wire** (NIST's dual-signature path).
  About 12 KB per direction and two key types parsed per proof, for a hedge
  ML-DSA does not need on its own.
- **Hybrid identity inside TLS.** No composite CertificateVerify exists; one
  signature scheme per handshake, so a hybrid identity can only live at the
  proof layer, where it buys nothing over ML-DSA alone.
- **Folding this into v6.** v6 deletes the proofs and the inner session, so it
  would need no identity work at all — and it is a draft with no code. Keeping
  v5's shape is what lets this generation ship before a front-door rewrite.

## Verification

- An ML-DSA-65 self-signed certificate in `RootCAs` completes a TLS 1.3
  handshake on the pinned toolchain: `peer_sigalg=ML-DSA-65`,
  `curve=X25519MLKEM768`.
- `crypto/x509` marshals and parses ML-DSA PKCS#8 keys and certificates;
  `crypto/tls` lists MLDSA44, MLDSA65 and MLDSA87 in its default signature
  schemes, so a server certificate needs no configuration.
- The edge's header ceiling was measured rather than inferred; the probe and its
  numbers are in the Header weight section above.
- Phase A is covered by tests in `estige/`: an ML-DSA-65 certificate mints,
  parses and completes the inner channel handshake; `keygen -key mldsa65`
  writes an identity the store loader and `estige public` both accept; `v3`
  proofs round-trip while a token/key-type mismatch, a tampered signature and an
  Ed25519-sized `v3` signature are refused; ML-DSA-44 and ECDSA certificates
  are refused at parse.
- Phase B is covered: the exchange names the pinned certificate and carries no
  certificate bytes (a retired `e-pub` value is refused by absence), each of two
  staged rows admits by its own key id while a third identity claiming the same
  name does not, and `seen_hosts` records `{name, key}` for a well-formed id no
  row pins.

## Implementation order

Phase A ships first and is built: certificate parsing for both algorithms,
`estige keygen -key mldsa65`, and `v3` proofs accepted beside `v2`. Phase B is
built too: `e-key` replaces `e-pub`, and the `seen_hosts` entry is `{name,
key}`. A node in one phase refuses a node in the other by absence — the
retired header is simply not there — which is the same camouflage 404 every
generation mismatch takes. Phase B was the cut-over, so it landed only after
every node ran phase A; both phases are deployed.
