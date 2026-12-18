---
id: d108
type: module-design
status: active
title: "d108 — the serving edge moves to tunnel-only: the bazzite llama-swap provider is deprecated for now, the allowlist reverse proxy (legacy mode A) is deprecated as insecure"
parent: estige
depends-on: [d027, d047, d063, d070, d073, d077, d080, d105]
references: [d103, d104, d106]
tags: ["serving", "proxy", "llama-swap", "deprecation", "tunnel", "estige", "mode-a"]
---

# d108 — retire the serving edge toward tunnel-only

## Status

Direction of record; all five removal slices landed — the tree is tunnel-only
and the binary reads no config file.

## Problem

Two surfaces still describe the 2025 serving shape, and they are not in the
same state: one is paused, the other is now judged insecure.

- **The bazzite llama-swap farm is a first-class provider.** It has a
  fact-table row, a generated pi/opencode provider block, a
  `REVERSE_PROXY_API_KEY` bearer, and a tsnet row in the allowlist. It is
  the only local-inference provider, so every generated client carries a
  dependency on one host's GPU state.
- **The allowlist relay is the world-facing edge.** The _allowlist relay_
  (d105's name; the host-form `/<upstream-host>/<path>` table, d047) is the
  default and d073's VPN-R1 says it MUST stay the default. Two costs come
  with that:

  1. **It requires full trust of the proxy.** The Funnel edge terminates
     the client's TLS and hands the proxy plaintext, so the proxy
     necessarily sees provider keys. d073's trust table records this
     plainly: the allowlist relay and authenticated relay both answer
     "yes" to _client trusts the proxy?_; only the tunnel transports
     answer "no". That property is inherent to the reverse proxy, not a
     bug to harden later — and a proxy that sees every provider key is a
     single point of compromise for the whole fleet's credentials.
  2. **It needs route-rewriting generator magic.** Clients must address
     `<base>/<upstream-host><full-upstream-base-path>`; the generators
     therefore probe routes through the edge (`REVERSE_PROXY_BASE_URLS`,
     `route-probe.mjs`), substitute the canonical upstream with the routed
     form at install time (d063/d070), and verify the substitution
     (`check-routed-artifacts.mjs`). Every provider addition and every base
     rotation is therefore a generator change, and every client's URL is
     rewritten rather than used as published.

The trigger for acting on the second surface is deployment evidence: the
first few **v3** tunnel deployments are exercised and working, so the edge no
longer needs mode A to be reachable at all.

## Generations, and which two axes are in play

The rollouts are named by generation, and **this table is the one vocabulary**
for the whole tree: no other record renumbers these. d104's credential
generations were renumbered onto it (its "v1 bearer / v2 Ed25519" reading is
retired — see the history note below).

| Generation | Edge                                                            | Operator credential                                                                                                               | State                                                                  |
| ---------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **v1**     | a trusted reverse proxy with allowlisted hostnames              | none at the edge; provider keys traverse it in plaintext                                                                          | historical — previously deployed                                       |
| **v2**     | the same trusted reverse proxy, with symmetric auth credentials | symmetric credential at the edge                                                                                                  | never implemented or deployed — skipped for simplicity in favour of v3 |
| **v3**     | tunnel transports — h2-POST / WebSocket / h1.1-POST (d073/d077) | shared bearer, injected as env (`VPN_*`)                                                                                          | deployed, working                                                      |
| **v4**     | the same tunnel transports                                      | d104's mutual single-use nonce-bound Ed25519 proofs, with key material in files under `~/.local/share/estige/` rather than env    | skipped — v5 folds its credential into the shipped store (d236)        |
| **v5**     | three tunnel transports, with an inner TLS 1.3 session (d169)   | the blind `e-relay-auth`/`e-exit-auth` proof pair plus a self-signed store-key certificate; the store is the whole config surface | implemented in `estige/` (d236/d241)                                   |
| **v6**     | front-door TLS 1.3 mTLS at the Funnel edge (d211)               | the pinned store-key certificate only; no admission proofs                                                                        | design on record                                                       |
| **v7**     | the v5 edge, proofs and inner session, unchanged                | ML-DSA-65 store-key certificates pinned in the JSON store and named on the wire by key id; `v3` proofs beside `v2` (d284)         | deployed, working (d284)                                               |

Two things this table settles that were previously scattered or ambiguous:

- **v1 and v2 both mean a trusted reverse proxy**, differing only in whether the
  edge authenticates anyone. v2 was designed and then skipped: v3 arrived first
  and made a symmetric-credential proxy not worth building. Recording it keeps
  "v2" from being re-invented to mean something else.
- **v4 changes where credentials LIVE, not what crosses the wire.** The
  envelope, both signatures and the replay discipline are d104's as designed;
  what moves is the material's home (files, not `VPN_*` env). The `VPN_*`
  tunnel variables are deprecated with v4 and retire when it lands (VPN-R32's
  amendment).
- **v5 adds a channel; v6 moves it to the front door.** Both keep the store
  key. v6 drops the admission proofs and the inner session that v5 needs
  (d169, d211). v5 defines `h2-post-unbounded`, `websocket` and
  `h2-post-windowed`, and v7 keeps them; the h1.1 windowed floor retired
  because its window cannot carry a handshake through a buffering gateway
  (d241).
- **v7 changes the identity, not the shape.** It keeps v5's transports, proofs
  and channel, and swaps the store key from Ed25519 to ML-DSA-65, so a v5 node
  and a v7 node cannot admit each other (d284).

A third vocabulary exists and must still not be read across: d073/d077 number
**delivery** generations, where their v2 bundles the allowlist relay _and_ the
WebSocket tunnel and their v3 is the authenticated relay (unadopted). Where
this record and d073/d077 disagree on a number, this record wins — d073/d077
keep their text as history with the supersession noted at the point of use.

The point of the distinction: **v3 is not the security end state.** It proves
the tunnel shape works, and it already removes the plaintext-key problem,
because a tunnel carries a `CONNECT`/SOCKS5 stream and the client validates
the upstream's real certificate end to end. It does _not_ fix the operator
credential — a long-lived shared bearer that any compromised relay or exit can
replay. That is d104's work (v4). d169's v5 adds the channel. d211's v6
folds both into one front-door TLS session. d284's v7 keeps v5's session and
makes the identity behind it quantum-safe. Mode A's deprecation does not
wait for any of them: no credential scheme can make a TLS-terminating proxy
stop seeing plaintext provider keys.

## Decision

### The llama-swap/bazzite provider: deprecated for now

- `llm-local-inference/`, the `llama-swap` fact-table provider, its
  generated client blocks, and the `bazzite.coelacanth-barb.ts.net`
  allowlist row are **deprecated for now**. "For now" is deliberate: no
  removal date is set, the code stays, and the existing generation keeps
  working. Deprecated means _no new clients and no new features_, not
  "deleted".
- New deployments should not add a llama-swap provider or a tsnet row for
  one. A host that still runs the farm keeps working until the code is
  removed.
- Reversing this pause (or removing the folder) is a new decision record,
  not an edit to this one.

### mode A: deprecated as insecure, and estige stops exposing it

- The allowlist relay is **deprecated now**, not held in reserve. It is not a
  fallback, not a supported onboarding path, and not the thing a new host is
  configured for. d073's VPN-R1 (the allowlist MUST remain the default) is
  superseded by this record.
- **estige stops exposing mode A.** The surface goes away — that is the end
  state the removal diffs must reach, not optional cleanup:
  - no `allowHosts` in the configuration schema, and no host-form
    `/<upstream-host>/<path>` routing;
  - `estige generate` no longer emits an allowlist, so `lib/cloud-providers.json`
    stops being the edge's ACL source;
  - no mode selection that can put the binary back into reverse-proxy
    service, and no documentation presenting the shape as available
    (`estige/README.md`/`estige/DESIGN.md` describe it as removed, not as
    an option);
  - the smoke test's mode-A checks go with the code they check.
- **The generators stop depending on mode A.** `REVERSE_PROXY_BASE_URLS` as
  a generator input, `providerRouteUrl()`, the route probes, the
  install-time canonical→route substitution (d063/d070), and the
  zero-canonical verification (`check-routed-artifacts.mjs`) are deleted,
  not kept for compat. Until the generator change lands they keep failing
  closed exactly as they do today: a half-migrated client must not silently
  fall back to direct provider URLs.

The two obligations are ordered by this record, but they are separate
implementing changes (see _Open items_); this record changes no code.

### What stays until the removal diffs

- The mode-A code paths, the tracked `estige/estige.json` `allowHosts`
  block, and the smoke-test expectations stay in the tree until the removal
  diff, so deployed hosts keep their edge while the generators move. What
  changes now is that nothing presents them as the supported shape.
- Historical records (d047, d063, d070) keep their verdicts and their text.
  This record supersedes their _currency_, not their history.
- The tunnel family, the relay/exit entry points, egress policy, and d104's
  credential work are unaffected and remain the active direction.

## Why this direction

- **mode A is insecure by construction.** A reverse proxy that terminates the
  client's TLS sees every provider key in clear, and the edge is
  world-facing. That is not a deployment-hygiene problem: it is the
  architecture. Removing it removes the requirement to trust the proxy host
  with the fleet's credentials.
- **The generator cost is structural too.** A routed base URL is a
  synthesized value; it must be probed, substituted, and re-verified on
  every install. A tunnel changes the transport, not the provider's
  published base URL, so the generators can stop owning route knowledge
  entirely.
- **The evidence is now sufficient.** mode A existed because the tunnel was
  unproven. With v3 deployments working, keeping the allowlist buys
  continuity for hosts that should migrate anyway, and costs a permanent
  plaintext-key exposure plus per-provider generator edits.
- **Local inference is paused, not replaced.** The fleet's provider lineup
  can be cloud-only for now; a future local-inference path gets its own
  decision when there is a reason to spend GPU time on it.

## Consequences

- `README.md`, `docs/architecture.md`, `docs/environments-and-variants.md`,
  `docs/requirements.md`, and `estige/`'s own docs stop presenting mode A
  as supported; the requirement text stays readable, annotated as
  deprecated-in-part.
- `docs/requirements.md`'s FR-S1–FR-S5 and FR-U2 carry the deprecation note;
  the BRD is not rewritten wholesale.
- The coding-agent generators keep their current behaviour (fail closed
  without `REVERSE_PROXY_BASE_URLS`) until the tunnel transport replaces
  that input. A silent fallback is explicitly not part of the migration.
- `estige.json`'s `allowHosts` and the host-form routing code lose their
  forward investment. The file itself is **removed, not shrunk**: with
  mode A gone it holds nothing but exit-role facts, and tree-shaking
  moves them where role facts live — `tunnel.enabled` dissolves into
  credential-presence arming (the file-side veto/assert had no fact of its
  own: wanting the tunnel off is spelled by not loading the credential),
  `tunnel.egress` lands in d104's `exit.json` (d104 owns the store's
  schema; until that store lands it arrives as `VPN_TUNNEL_EGRESS` on the
  env chain), and `listen` dies: a single-port bind is configured by env
  `PORT` alone (d110) — until `loadConfig`, the tracked `estige.json`,
  and `estige.example.json` have no reader left and die with the removal
  diffs.
- External clients that use `<funnel>/<host>/<path>` keep working until the
  removal diff, but are not the supported onboarding path and will not be
  carried forward.
- `llm-local-inference/` keeps its generated artifacts and run path; the
  folder is marked deprecated in its own design doc and the README map.

## Alternatives rejected

- **Keep mode A as a fallback.** A fallback edge keeps the plaintext-key
  exposure alive and keeps the generators coupled to routed base URLs; the
  tunnel is proven, so there is nothing left for the fallback to protect
  against.
- **Freeze mode A instead of removing it.** Freezing still documents,
  generates, and tests a shape whose trust model is rejected; the surface
  would be re-adopted by the next provider addition.
- **Delete the edge in this change.** The generators still emit routed base
  URLs; deleting the edge before they move would break installed clients
  with no replacement path. The sequencing is deliberate and lives in _Open
  items_.
- **Keep the allowlist but stop rewriting routes.** Clients would still have
  to carry the host-form path and the proxy would still see plaintext; it
  removes the generator magic without removing the trust problem.
- **Extend the host allowlist to the forward surface.** d080 already settled
  this: the forward surface carries egress policy, not a host set.
- **Replace route rewriting with a new rewriting layer.** Any layer that
  synthesizes client base URLs re-creates the same coupling.

## Open items

- Removal sequencing, as separate implementing changes: (1) documentation
  stops presenting mode A (landed), (2) the coding-agent loses the
  route-substitution input (`REVERSE_PROXY_BASE_URLS`, `installRouted()`,
  the installed-route verifier — landed), (3) `allowHosts` +
  `estige generate`'s allowlist emission (landed: the subcommand, its
  artifact, its examples, and the canonical-JSON sorting it needed are
  gone), (4) the reverse-proxy code and its smoke-test checks (landed:
  `provider`/host-form routing/proxy error classification/`smoke-test.go`
  deleted, leaving the shared funnel-404 and CLF plumbing the tunnels
  always used), (5) tree-shake `estige.json` out of the tree (landed:
  `loadConfig`, the `config`/`tunnelConfig` types, `shouldArmTunnel`, the
  `-config` argv, the launcher's `CONFIG` and its container mount are all
  gone; the binary reads no file, `egress` arrives as `VPN_TUNNEL_EGRESS`
  until d104's `exit.json` owns it, and arming is credential presence
  alone).
  Slice 5 was sequenced after d104's store because `egress` needs a home
  before the file can die; the store is not built yet, so the interim home
  is the env chain — the one place the exit node already reads credentials —
  rather than a new file that would have to be deleted again.
- d084's tri-state `tunnel.enabled` is **superseded**: the file that carried
  it is gone with slice 5, and the env is now the only arming signal. d084
  and d085 keep their text as history; the file-side veto/assert is not a
  live contract.
- ~~Where the v2/v3/v4 generation vocabulary lives.~~ **Closed by this record's
  own generation table**: it now spans v1–v7 and is the one vocabulary, with
  d104's credential numbering renumbered onto it. d105 owns transport _names_,
  not generations.
- What, if anything, serves local models after the llama-swap pause.
- How external (non-fleet) clients are onboarded onto the tunnel.
