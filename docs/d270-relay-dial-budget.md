---
id: d270
type: module-design
status: active
title: "d270 — the relay paces its exit dials and caps live tunnels at six"
parent: estige
depends-on: [d094, d222]
references: [d073, d077, d104, d106, d136, d144]
tags: ["estige", "relay", "dial", "fan-out", "alpn", "limits"]
---

# d270 — the relay bounds what it sends at its exit

A relay opens one fresh tunnel per local connection: VPN-R17 chose one carrier
per CONNECT (d073, d077), d104 makes one authenticated connection carry one
CONNECT, and d144 keeps one fresh tunnel per forwarded connection. Nothing
bounded how fast or how many. The node now spends at most one TCP connection
per 15 ms and holds at most six live tunnel sessions; a request that needs a
seventh waits for one to close. What one probe learned about the edge's ALPN is
remembered for five minutes, so an h2 tunnel costs one connection instead of
two.

## Status

Active — implemented. `dialBudget` and the ALPN memory live in
`relaynode.go`; `relayNode.tunnelDial` wraps every outbound leg, `openTunnel`
takes the session slot and a close wrapper returns it, and `newRelayNode` is
the one construction path. `dialbudget_test.go` covers the pace, the cap, the
slot accounting, the failure path and the SOCKS deadline the wait could expire.

## Problem

Three facts compose into an unbounded fan-out.

**Every local connection is a new tunnel.** The relay has no session reuse:
one CONNECT, one carrier, one authentication (d073's VPN-R17, d104), and one
fresh tunnel per forwarded connection (d144). The h2 rungs add a disposable
ALPN probe — a complete TLS handshake whose connection is thrown away before
the carrier dials its own — so a single tunnel can cost two TCP+TLS legs.

**The exit is one host, shared by one relay's whole workload.** d268 pins one
endpoint per relay row; every local client of that relay lands on the same
exit, and d136's measurement table records what the edge will not promise
(bandwidth, idle timeouts, backend concurrency). A client that fans out twenty
parallel connections — an agent doing it deliberately, a browser opening
per-host keep-alives — sends twenty setups in a burst.

**Nothing bounded it.** `serveSOCKS` spawns a goroutine per accept, the
`http.Server` runs a handler per request, `serveForward` accepts per forwarded
connection, and each of those dials immediately.

d136 records the connection-storm reasoning for the muxed carrier design it
describes: "one dial per channel would be a connection storm and a fingerprint".
That multiplexer is not this wire — VPN-R17's one-carrier-per-CONNECT is what
ships — so the bound has to sit on the dials themselves.

## Decision

Two limits, held by one `dialBudget` on the node:

```go
const (
	relayDialInterval = 15 * time.Millisecond
	relayDialInFlight = 6
)
```

Provisional, in d073's spike-before-a-constant sense: the numbers are a
starting point for a shared, unmeasured edge, not a measurement of one.

### Every outbound connection pays at `tunnelDial`

`relayNode.tunnelDial()` is the one TCP leg every carrier rides (d094):
`alpnNegotiate`, both h2 POST carriers through `h2Transport`'s `DialContext`
(which also covers a windowed session's re-dials), `wsDial`, and the chain
hop when one is configured — the budget wraps the configured leg as a whole.
Wrapping there means no carrier can dial around the budget, a new carrier
inherits it, and the pace is one reservation under one mutex rather than a
timer per call site. A reservation clamps to `now` and sleeps until its
instant, so the queue leaves in arrival order.

### The slot is the live tunnel, not the dial

The exit's load is live connections, not setup events. A cap on dial
concurrency releases at the first byte, so the connection count climbs again
immediately after the cap and the exit still sees twenty legs. The slot is
therefore held for the tunnel's whole life:

- acquired in `openTunnel` before the ladder, so the probe, the failed rungs
  and the retries all belong to the one session that holds it — one slow dial
  cannot consume several slots;
- returned by `budgetedStream.Close`, which is the one event every path
  reaches: `relay()`'s `stop`, the forward branch's deferred `conn.Close`, and
  `openTunnel`'s own failure cleanup (a separate `defer` covers failures
  before the wrapper exists). `sync.Once` makes the return exactly once.

The cost is stated plainly: the seventh concurrent tunnel waits for one to
close. Six is reachable by ordinary traffic — a browser's per-host connection
limit is six — so a busy relay will queue.

### Wait, do not fail

The request is legitimate and the relay is busy, so the seventh request waits.
Acquisition selects on the caller's context: a client that walked away or a
daemon shutting down leaves the queue with the existing `dial-failed` refusal,
which is what a dial that never started is. No new refusal token is minted,
because nothing new failed. The failure is reported through `noteError`, so
`/healthz`'s `last_error` can show saturation like any other tunnel failure.

One door had to change with the wait: `handleSOCKS` arms one absolute
handshake deadline at entry, and the queue wait now runs inside that window, so
the door re-arms the deadline once the tunnel opens. Without it a request that
queued past the window would establish a tunnel, then write its SOCKS reply
against an expired deadline — an exit connection paid for and thrown away,
which is the failure this budget exists to prevent.

### The ALPN answer is remembered for five minutes

`alpnNegotiate` opens a TLS connection, reads the negotiated protocol and
closes it. Probing per tunnel made the h2 path pay two connections for every
session — the probe was half the fan-out. `negotiatedALPN` stores a successful
answer with `alpnMemory = 5 * time.Minute` and re-probes once it expires.

The window, not the process lifetime, because the answer belongs to the edge:
a changed ALPN offer is rediscovered by the next probe instead of needing a
relay restart. `h2Posture` freezes a refusal for the process (d222) because a
port's role is a deployment fact; an ALPN offer is a TLS posture that can move,
and five minutes is the staleness this tree is willing to pay. A stale `h2`
costs one wasted rung attempt — the ladder still routes around a failed
carrier — and only a success is stored, so a probe error is retried on the next
dial.

## Consequences

- Six live tunnels is a hard ceiling, and the seventh waits. A client with six
  long streams parks everything behind them until one ends.
- A saturated relay is silent in the records — a waiting request writes nothing
  — and visible only when a wait fails (`noteError` → `/healthz`).
- On an h2 edge the outbound connection count per tunnel drops from two to one
  after the first probe in each five-minute window.
- The budget belongs to the node, so a second relay process is a second door;
  and the two numbers are constants with one edit point beside the keepalive
  and idle constants, not knobs an operator raises while the exit still feels
  the burst.
- The ALPN memory is optimistic across the window: an edge that stops offering
  h2 costs one failed attempt per tunnel until it expires, then one probe.

## Alternatives rejected

- **Cap dial concurrency only.** Releases at the first byte, so the exit's live
  connection count is exactly as unbounded as before.
- **One slot per dial, acquired around each connection.** Two slots per h2
  tunnel for one session, and the counted object — a dial — is not the object
  that loads the exit.
- **Fail fast (503, SOCKS refusal) when the cap is reached.** Turns a busy
  relay into a failing proxy; a CONNECT the client already sent cannot be
  retried transparently, and the request was legitimate.
- **Environment or argv knobs for the two numbers.** The environment describes
  the deployment, not the verbosity or the tuning (d060); and a limit an
  operator can raise is a limit the exit still absorbs.
- **A process-lifetime ALPN cache.** Cheaper for the h2 path and wrong for an
  edge whose posture can change; the refusal already has that trade (d222) and
  needs no second one.
- **Multiplexing many CONNECTs over one carrier.** The real answer to fan-out —
  d136's rule that everything multiplexes over the carrier — and a wire change:
  authenticated session state, per-channel framing and a version bump. It
  remains d077's follow-on; until it ships, the bound belongs at the dial.
