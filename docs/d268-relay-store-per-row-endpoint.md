---
id: d268
type: module-design
status: active
title: "d268 — relay.json carries the endpoint on each exit row"
parent: estige
depends-on: [d132, d133, d236]
references: [d090, d106, d171, d222]
tags: ["estige", "v5", "key-store", "pairing", "rotation"]
---

# d268 — relay.json carries the endpoint on each exit row

`relay.json`'s dial `endpoint` moves out of the top level and into each `exit[]`
row. A relay can therefore pin several exits that answer at different URLs, and
the lingering question of what a shared endpoint means for a second peer stops
having an answer, because the grammar stops expressing it.

```json
{
  "exit": [
    {
      "endpoint": "https://exit-home.example.com/vpn",
      "name": "exit-home",
      "public": "MIIBIjANBgkq…"
    },
    {
      "endpoint": "https://exit-vps.example.net/vpn",
      "name": "exit-vps",
      "public": "MIIBEjCBxaADAgECAh…"
    }
  ]
}
```

## Why the endpoint belongs to the row

The top-level spelling forced a relay to be a node with one exit. It could hold
several pinned identities (that is what d133's staged rotation needs) but only
one address, so every row described the same peer's URL, and the second URL had
no spelling at all. The workaround was to re-point the single `endpoint` at the
other exit, which silently re-targets every row: trust stayed pinned, but the
operator could not have two exits reachable at once and could not say which row a
URL belonged to.

The pairing line is the reason the URL cannot live apart from the row. d132
states it as **endpoint ↔ principal ↔ pinned certificate**, three facts that must
be true of each other; a top-level URL belongs to the file, not to any
principal. Moving it into the row makes the file a list of complete pairings, and
selecting a peer (row order, or `-exit`) selects all three at once.

## The grammar

- `endpoint` is required on every row and is validated at load by the one
  `parseStoreEndpoint`, prefixed `relay.json exit[i]:` so a bad row names itself.
  Only `http`/`https`/`ws`/`wss` parse; http/ws normalize to ws, https/wss to
  wss; the URL needs a host and a path and carries no userinfo. The row stores
  the normalized spelling (d090's one-spelling rule), so the staged comparison,
  the log line and the dialed URL are one value rather than three renderings.
- The 32-row `maxStorePeers` cap and the two-rows-per-name staged cap are
  unchanged; they bound rows, not peers or URLs.
- **The top-level `endpoint` is gone, not deprecated.** `readStoreJSON`'s strict
  decoder refuses it as `json: unknown field "endpoint"`, and that error is the
  whole migration story: a store written against the old grammar does not parse,
  so the relay does not start trading on a URL the loader quietly guessed at. A
  lenient reader here would be a second spelling of the same fact, which is
  exactly what d090 forbids.
- **`-endpoint` is retired with it.** It existed to re-route the dial past the
  store, which was only ever needed because the store could not express two
  URLs; keeping it would leave a second, unvalidated pair of precedence rules
  ("argv beats row 3 but not row 5") beside the row grammar. `-exit` remains and
  now names the peer _and_ its URL: `exitRoleRefusal` loses the `-endpoint` case.

## Staged rotation

Two rows under one `name` are the d133 overlap: an old certificate and its
replacement, both accepted until the old row is dropped. The endpoint joins the
`egress` rule — staged rows must agree on it, compared post-normalization, or the
store is refused (`checkStagedEndpoints`). One principal answers at one URL, so a
staged pair naming two URLs is a store the operator did not mean, and row order
must not be what decides the dial target.

The agreeing case is legal but is now **said out loud**. Boot logs
`<peer> is in staged rotation: every pinned certificate for that peer is
accepted until the old row is dropped (docs/d133)`, and `key check` appends
`staged rotation: <peer>` to its relay line. The reason is the failure this state
hides: when a peer presents the certificate its pin was replaced under, the
refusal reads as "the pin is wrong" when the truth is "two pins are live and one
of them is stale". Without a line naming the peer, an operator debugs a
revocation that is only halfway done.

## One selected row, no fallback

The relay dials exactly one row: `-exit <name>`, or the first row when no name is
given. It does not try the other rows when the dial fails, even though their URLs
are now reachable.

Fallback would turn `no rung left` (d236's carrier ladder) from "this endpoint
was unreachable" into "no endpoint was reachable", and the operator's log could
no longer say which peer failed. It would also make a peer's availability depend
on another peer's store row, which is the coupling the per-row grammar exists to
remove. Multiple exits are a choice an operator makes with `-exit`, not a lottery
the relay runs at boot.

## Consequences

- The pinned set is now addressable per peer, and two exits can be reachable from
  one relay at once. Failing over between them is a `-exit`/restart decision, not
  a runtime one.
- The two rows of a staged rotation must be edited together (endpoint and
  certificate), which is the same shape the exit side already has for `egress`.
- A store written for v5's first spelling is refused rather than upgraded; every
  operator has to add `endpoint` to the row. There is no second reader path to
  keep in step.
- `seen_hosts`' relay event still carries the endpoint it dialed (d236): the log
  keeps saying which URL was involved, now read from the row instead of the file.

## Alternatives rejected

- **Top-level `endpoint` with per-row override.** Two spellings for one fact and
  a precedence rule to explain; every reader would have to know both.
- **Top-level `endpoint` kept as a default for rows that omit theirs.** The
  default would let a row mean "wherever the file says", which is the ambiguous
  grammar this change removes — and an omission that silently binds a row to a
  URL is a fail-open edit.
- **First row wins for a staged pair.** Row order deciding a dial target is a
  rule no operator can see, and the disagreement is a provisioning mistake, not a
  preference.
- **Failover across rows.** Rejected above: it costs the per-peer meaning of a
  failed dial.
- **Keep `-endpoint` as an escape hatch.** It would re-create the second
  precedence path, and there is no state it reaches that a row cannot.

## Verification

`go test ./...` in `estige/` plus the suite gates behind this record: a store with
two rows at two endpoints dials the row `-exit` names and the first row when
nothing names one; a per-row `ws://` reaches the degraded gate only when that row
is selected; staged rows with different endpoints are refused; a staged pair that
agrees loads, warns at boot and is named by `key check`; a top-level `endpoint` is
refused as an unknown field.
