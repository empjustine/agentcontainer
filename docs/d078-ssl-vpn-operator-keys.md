---
id: d078
type: module-design
status: active
title: "d078 — SSL-VPN operator keys: a bounded static principal set carried in one JSON env value"
parent: estige
depends-on: [d073, d077]
references: [d046, d031, d052]
tags: ["serving", "proxy", "vpn", "ssl-vpn", "auth", "secrets", "json", "proposed"]
---

# d078 — Operator keys: bounded static principals

**Status:** proposed. This record amends d073 §8's credential model from one
operator credential to a **bounded set of static operator principals** — one
independent key per security principal — without changing the wire, the
camouflage, the trust model, or the tenancy stance. It is the delta d073
VPN-R31 gains; the deltas are restated below with their citations so this
record is checkable without re-reading d073 (the d077 §9 convention).

**Superseded surface, surviving intent (d236).** The `VPN_OPERATOR_KEYS`
env value this record designs retires with v5: the admitted principal set is
`exit.json`'s `relays[]` rows, and a principal authenticates with the blind
`e-relay-auth`/`e-exit-auth` proof pair (d104/d131) instead of a bearer. What survives is this
record's intent — a bounded, named, revocable, attributable principal set,
and a per-principal egress narrowing (now an `exit.json` relay row's own
`egress` block). Read "keyset value" below as "the exit store's relay rows".

## 1. What "isolated" means here

Each principal is an independent bearer credential with exactly two isolation
properties, and deliberately no others:

- **Revocation** — removing one key from the set invalidates that principal
  alone; every other client keeps working. Today, rotating the single
  `VPN_OPERATOR_TOKEN` breaks every client simultaneously, which is the
  whole problem this record exists to solve.
- **Attribution** — a successful authentication is attributable to a principal
  id in server-side logs, so "which key was this?" is answerable.

**Not** included, on purpose: per-key scopes, per-key egress policy, per-key
namespaces, expiry, hierarchies, rate limits, or any account model. Those are
the point at which "keys" becomes "tenancy", and NFR-5 (d073 §10) still says
no tenancy; §6 records that boundary and the forward hook.

## 2. Decision — one JSON env value

The env surface grows by exactly one variable, `VPN_OPERATOR_KEYS`, whose
value is a **JSON object** mapping principal id → token:

```json
{ "ops": "<token>", "laptop": "<token>", "ci": "<token>" }
```

Encoding choices, considered:

- **JSON (chosen).** The repo's config is already JSON, so the parsing
  idiom is one the code and the operator already share; tokens sit raw in
  JSON strings with no per-byte encoding step; the grammar is exactly
  specified (RFC 8259); and the object form gives ids and tokens distinct
  structural roles instead of one flattened pair syntax.
- **application/x-www-form-urlencoded (considered).** Also standardized, but
  every reserved byte in a token becomes a percent-encoding obligation at the
  vault-writing layer — an encoding requirement that can silently corrupt a
  credential. It buys nothing JSON does not, so it loses on operator error
  surface.

Invariants of the value:

- The value MUST decode to an object of string → string. A parse error, a
  non-object top level, or an **empty** object MUST refuse tunnel startup
  (VPN-R26/R31 fail-closed — an unparsable key set is a missing key set, and
  a missing key set means the surface does not exist, VPN-R2).
- Duplicate ids in the input MUST be rejected, not last-wins: a shadowed
  entry means a principal the operator believes exists does not, which is a
  silent auth change (NFR-2's fail-loudly rule).
- Every token MUST be ≥ 16 bytes, same floor as d073's current check; ids
  MUST be unique, non-empty, and shaped as log-safe labels — 1..64
  characters of `[A-Za-z0-9_-]`. Ids reach server logs (§5), so they must
  never be secret-shaped: an id is a name, not a capability (VPN-R44).
- The set MUST be bounded by a small constant cap (currently 32) and refuse
  to start above it. The cap is not a performance concern — the scan in §4 is
  linear regardless — it is the structural guard that keeps this record from
  drifting into the user directory NFR-5 forbids.

**Back-compat.** `VPN_OPERATOR_TOKEN` (d073 §6.3) keeps its meaning: when
`VPN_OPERATOR_KEYS` is unset it is the single implicit principal
`default`, byte-for-byte today's behaviour. When both are set they merge —
that is what makes migration a two-step vault edit (add `VPN_OPERATOR_KEYS`,
then drop the old variable) with no window in which any client is rejected —
and a merge that collides on `default` (or any id) MUST refuse startup.
Clients do not change at all: each machine already holds its own vaulted
token; its token simply becomes one of N.

**Why not hashed at rest.** Hashes-at-rest (config JSON holding per-key
digests) were considered and rejected: the env chain (VPN-R32) _is_ the
secret store, so a digest written beside the plaintext it hashes would be a
second copy of credential material adding zero protection — precisely the
second-copy problem VPN-R44 exists to prevent. Tokens stay env-only; the
committed config gains **no new field**.

## 3. Requirement deltas (restated with citations)

- **VPN-R31 (amended)** — Modes B–E MUST authenticate _an operator principal
  from a bounded static set_ (one independent credential per principal,
  shared across the B and tunnel namespaces alike), and, in mode B, the
  `${prefix}` path capability; never the upstream. Provider keys stay
  client-owned and are never injected (VPN-R6/R40 — untouched).
- **VPN-R33 (amended)** — Credential comparison MUST be constant-time **per
  entry, over every entry, with no early exit**: the scan MUST visit the
  whole set whether or not a match was found, so neither the principal's
  position nor the set's contents leak through timing. Tokens MUST NOT appear
  in logs, the Combined Log Format line, or error bodies — but the matched
  **id MAY** appear in server-side logs (§5).
- **VPN-R34 (unchanged, load-bearing)** — Wrong token, unknown id, missing
  prefix, missing header: all answer mode A's camouflage 404, byte-identical,
  with no signal distinguishing which check failed. This is what makes the
  _size_ of the key set non-enumerable: nothing in the response vocabulary
  counts the keys.
- **VPN-R26/R31 (restated)** — Fail-closed per §2: empty, unparsable,
  duplicate-id, undersized-token, or over-cap input means no tunnel, loud, at
  startup — never a running surface that authenticates nobody.
- **VPN-R44 (unchanged)** — Tokens arrive only through the env chain, never
  the config file. Ids are labels, not capabilities; they are logged, the
  tokens are not.
- **NFR-5 (exception, phrased)** — The exception granted here is a _bounded
  operator key set_: still no accounts, no signup, no tenancy, no isolation
  between principals beyond revocation and attribution.

## 4. Matching, without early exit

`checkBearer`'s single-secret constant-time compare becomes a full-set scan
that returns the matched id (or none): hash/compare discipline per VPN-R33,
every entry visited, result = the id, timing ≈ (set size × one compare). With
plaintext tokens in env there is nothing to hash _for_ — see §2's
rejected-hash rationale — so the comparison stays a direct constant-time
byte-compare, exactly today's primitive, looped.

## 5. Attribution lives beside the CLF, not in it

The Combined Log Format line must stay a standard CLF line — main.go's log
contract is that the output be consumable by GoAccess/ELK "without a custom
parser". Attribution therefore is one server-side log line, in the existing
`[llm-reverse-proxy] …` style, carrying the matched id at successful
authentication of a tunnel session (Mode D sessions are one per CONNECT, so
the volume is sessions, not requests; modes C/E attribute at their
authentication points under d077 §9's per-request bearer). Failed attempts
log nothing about ids (VPN-R34 — a failure must not reveal whether an id
exists).

## 6. Boundary and forward hook

**Session authentication is not a per-key right.** One rule this record DOES
state, because leaving it unstated was a real gap: a multi-request session
carrier is bound to the principal whose credential opened it. A window
bearing a different (individually valid) key is refused with the same
camouflage 404 as any other refusal, and — because every tunnel session must
exist only under authentication — the failed authentication interrupts the
tunnel: the session is destroyed, the relay observes a dead carrier on its
next exchange, and both sides log the failure (the arriving side names the key
that authenticated, never the session's key, VPN-R33). Without this, any
operator key that learned a trace-id could drive or destroy a session it never
authenticated for.

This adds none of the per-key _rights_ listed as out of scope: no scope, no
egress policy, no namespace, no quota. Two principals remain identical in
rights; the binding says only that a session belongs to whoever authenticated
for it.

Per-key _rights_ (scope, egress, namespace) are explicitly out of scope. The
hook is structural only: the per-principal struct introduced by this record
may later carry a scope field, so if access isolation is ever wanted it is a
field fill plus its own decision record — not another credential-model
refactor. Until that record exists, every principal has identical rights,
and "multi-tenant" remains rejected as written (d073 §12).

## 7. Code deltas

- `tunnelserver.go` — `tunnelServer.token` → a principal slice; `enableTunnel`
  parses and validates §2 via `operatorKeysFromEnv`/`decodeOperatorKeys`;
  `checkBearer` becomes `matchOperatorKey`, returning the matched id (full
  scan).
- `main.go` — env-surface comment gains `VPN_OPERATOR_KEYS`.
- Tests — §8's acceptance list. No `tunnelproto`, no wire change, no
  config-file change, no client change.

## 8. Acceptance

- Two principals authenticate; revoking one (removing its entry) rejects only
  that principal — the other's token still opens the tunnel.
- Unknown token, known-id-wrong-token, missing header, unknown prefix →
  byte-identical camouflage 404, indistinguishable (VPN-R34).
- Malformed JSON, non-object value, empty object, duplicate id, token < 16
  bytes, set > cap → loud startup refusal; the tunnel surface does not exist
  (VPN-R26, VPN-R2).
- `VPN_OPERATOR_TOKEN` alone still works as `default`; merge with a
  colliding id refuses startup.
- Server logs contain the id on success and never a token; the CLF line's
  format is unchanged; existing suite green.

## Per-key egress (keyset extension, implemented)

### Status

Implemented with this record. It amends d078's keyset grammar without
changing what a plain-string value means, and it is explicitly a **v3-era
stopgap**: d104's exit.json carries egress beside the admitted relays, and
when that store lands this member is retired with the rest of the env
surface (d108's generation numbering, d104's VPN-R32 amendment).

### The containment gap

VPN_OPERATOR_KEYS names a bounded set of principals (d078), and every one of
them shares the single egress table from VPN_TUNNEL_EGRESS. A deployment that
admits a work laptop and a less-trusted relay therefore gives both the same
reach; the key id already distinguishes them in the records (d106), but it
buys nothing at the dial.

The v3 bearer is permanent (d104's Problem), so the blast radius of one
leaked token is exactly "whatever the process egress allows". Narrowing that
per principal is the one containment measure available without the v4
credential.

### Grammar

The keyset value is either the token string it always was, or an object:

    VPN_OPERATOR_KEYS='{"laptop":"<token>","relay-a":{"token":"<token>","egress":{"additionalAllowedCidrs":["10.0.0.0/8"],"ports":[443]}}}'

- A **string** value inherits the process table from VPN_TUNNEL_EGRESS.
  Existing env files need no edit, and an object is never required.
- An **object** value requires token and may carry egress, whose members are
  egressConfig's (denyCidrs, additionalAllowedCidrs, ports, refuseIPLiterals).
- A per-key table is built by the same newEgressPolicy as the process table,
  so the default-deny set and the CIDR/port checks cannot diverge between
  the two. It can widen the defaults only the way the process table can — by
  an explicit allowed CIDR — and it never re-enables a guaranteed refusal
  (d163).

### Strictness — the credential surface refuses rather than guesses

- Unknown members anywhere in the object are refused
  (DisallowUnknownFields).
- An empty egress object is refused: unset means "inherit", and a blob that
  names nothing is a typo whose silent reading would be "configured".
- Duplicate ids stay refused, not last-wins (d078). The object form does not
  change the rule.
- The token floor (16 bytes) and the control-character refusal
  (validOperatorToken) apply exactly as they do to a string value.
- The principal cap (maxOperatorKeys) counts entries, not members.

### Why not a second env variable

VPN_TUNNEL_EGRESS stays the process default; a second variable naming a
policy per key would reintroduce the cardinality problem d090 exists to kill
(singular/plural names encoding a data structure). The policy belongs where
the key is, which is also where d104's store puts it.

### What this does not add

- **No per-key rate limit or concurrency cap.** d188 keeps throughput quotas
  out of scope (single-user economy), and this record does not reopen it.
- **No per-key port forwarding scope.** d144's forwards are argv and reach
  the exit's table; a per-key scope for them would need d145's claims model.
- **No new failure vocabulary.** A refusal is still port-denied /
  egress-denied / target-bogon, so the app's problem body and the session
  record agree (d106).

### Consequences of the extension

- One relay's leak no longer reaches another relay's destinations when the
  operator narrows the tables; the records name which principal dialed.
- The keyset is a small schema, so estige must validate it at load — a
  malformed policy refuses the whole tunnel surface (VPN-R26), never a
  partial admit.
- The keyset is now the place an operator edits policy for v3, which is the
  pressure d104's store removes.
- Rotation is unchanged: add the new id (with or without a table), move the
  relay, remove the old id, restart the exit. A staged rotation therefore
  also stages policy.

### Alternatives rejected for the extension

- **A per-key table in VPN_TUNNEL_EGRESS keyed by id.** Two structures in
  one variable, and the same cardinality problem as a second variable.
- **Narrow only: refuse any allow CIDR in a per-key table.** It would make
  the member useless for the one case that motivates it — a relay that
  needs a private range the others must not reach.
- **Merge the per-key table into the process table.** Intersection hides
  what the operator wrote, and union makes the member pointless; the
  principal's table replaces the process table, and inheritance is the
  explicit alternative.
- **Wait for d104.** The v3 deployment is the one shipping; waiting leaves
  the containment gap in place for the lifetime of the bearer.

### Verification of the extension

estige/keyset_test.go drives the grammar (string, object, inheritance,
unknown field, empty table, token floor) and an end-to-end CONNECT where one
key's table admits a loopback target and a plain-string key still hits the
default deny. The records in that test carry the principal's id, and the
token never appears in a line.
