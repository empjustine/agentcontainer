---
id: d271
type: module-design
status: draft
title: "d271 — carrier lifetime: resumption, close vocabulary, and same-host pipelining"
parent: estige
depends-on: [d077, d188, d222, d236, d241, d270]
references: [d073, d103, d104, d131, d136, d203]
tags: ["estige", "vpn", "tunnel", "carrier", "resumption", "close", "pipelining", "mux"]
---

# d271 — carrier lifetime

This record registers three carrier-lifetime details the tunnel does not have:
a resumable carrier, a close vocabulary that keeps a clean close distinct from
a carrier break, and the bounded same-host pipelining that is the cheapest step
toward VPN-R17's mux. It is documentation, not a change: the record exists so a
later implementer does not re-derive the reasoning, and so the current
one-carrier-per-CONNECT wire is not quietly reinterpreted. It does not design
the general mux (d077's follow-on), and it adds no `VPN-R` id. The reader is
whoever changes the carrier next.

## Status

Draft — registered only; nothing here is in force. d188 stays the normative
register and gains a pointer, not a requirement. d222's no-retry rule, d270's
dial budget and d077's ladder are unchanged by this record.

## The line not to cross: no further TCP nesting

The tunnel already nests TCP in TCP: an inner target TCP/TLS session rides an
outer h2/WebSocket/TLS/TCP carrier. A reliability mechanism added above the
carrier is one more ordered, retransmitting, buffering stream on that stack,
and its head-of-line blocking composes with every layer under it. So resumption
reuses the carrier's own reliability, pipelining reuses the frame layer, and
neither grows a per-stream TCP or a second sequence space. The invariant this
record registers is **one reliability state per session**.

## Where a session ends today

[`relay()`](../estige/relay.go) ends a session in four ways, and each already
carries a distinct outcome for the log:

- **Both half-closes cross.** Each direction sends `frameClose` on a clean
  local EOF; `localEOF` and `peerClosed` both set ends the pump as
  `outcomeClosed`.
- **A local socket errors.** An `ECONNRESET` from the target, or any read or
  write error that is neither EOF nor `net.ErrClosed`, is
  `outcomeLocalError`. A Linux RST surfaces here, which is why an abort stays
  distinct from a FIN.
- **The carrier breaks.** A frame read or write error is
  `outcomePeerDisconnect` or `outcomeProtocolError`; `stop()` closes both
  `s` and `local`.
- **The idle reap fires.** No readable frame for `tunnelIdleTimeout` is
  `outcomeIdleTimeout`.

A local error, a carrier break and an idle reap all call the same `stop()`
and tell the peer nothing. The peer learns of a break from its own read failing
or from its idle timer, so a **carrier break and a clean peer close reach the
far side as the same thing**.

The h2-post-windowed rotation is the one case already handled well: the
rotation happens inside the carrier's read path
([`h2windowed.go`](../estige/h2windowed.go)), so `relay()` never sees the
window's EOF and cannot mistake a graceful rotation for a break. That property
is worth keeping.

## Close handling

The four ends must stay distinguishable on the far side, because a client
reacts differently to each: a browser or a pipelining proxy that receives a
reset fails its in-flight requests, while a clean EOF finishes them. The rules
to hold:

- **A FIN stays a FIN; an abort stays an abort.** `closeWriter`'s half-close
  is the FIN path and `outcomeLocalError` is the abort path, and an abort is
  never rewritten as a half-close. The code already separates them; a carrier
  change must not erase the separation.
- **A carrier break must not read as a clean end.** When the cause is a break,
  the far side answers its local client with a reset or an error, not a
  graceful EOF.
- **A terminal close carries a reason.** `frameClose` is half-close only and
  carries no payload. A terminal variant with a small reason — target refused,
  target reset, idle, carrier lost — lets the peer end cleanly and tells a
  resumable session not to retry. A reason field or a new frame type is a
  version bump: `decodeFrame` rejects unknown types and flags, and v1's
  version is `1`.
- **An h2 windowed carrier warns before it rotates.** A graceful rotation
  stays a rotation; only a genuine break ends a session. The rotation stays
  inside the carrier, where `relay()` cannot see it.
- **Both halves drain before teardown.** Once both directions have
  half-closed, the session drains until both ends are done under a bounded
  timeout; the read side is not closed at the first FIN.
- **The provisional timers stay provisional.** `tunnelKeepaliveInterval`
  (30 s) and `tunnelIdleTimeout` (90 s) wait on spike S1; d222 records the
  edge's 125 s read and 30 s write bounds.

## Resumption

The unit is the **window**, not the byte. d236 already re-handshakes inner TLS
per h2-post-windowed window, so a window boundary is the natural resume point
and a replay never crosses a TLS record layer. What resumption requires:

- **The relay pauses instead of stopping.** On a carrier error with a
  resumable session, the relay holds bytes within a bound (TCP backpressure,
  VPN-R18) and re-dials, instead of `stop()` closing both sides.
- **Sequence and acknowledgement.** Per-direction sequence numbers and a
  bounded replay buffer, or resume-with-offset, let the exit drop duplicate
  uplink bytes. That duplication is exactly what d222's no-retry rule refuses
  today.
- **The exit owns the state.**
  `exchangeSessions`/`exchangeStream`
  ([`exchangestream.go`](../estige/exchangestream.go)) already holds state
  that outlives one HTTP exchange, keyed by trace-id. It gains the pinned
  upstream connection, the target, the key id and the sequence/replay state,
  under `maxExchangeSessions` and a TTL.
- **A resume re-authenticates.** It carries a fresh single-use proof (d131)
  mapped back to the same session, and refuses a mismatched principal — the
  `keyID` binding `accept()` already applies to a window is the model. A
  resume never becomes an auth or authority bypass.
- **The wire moves to v2.** v1's decoder rejects non-zero stream ids and
  unknown flags, so resume frames, a close reason and a stream id all need the
  version bump.

## Same-host pipelining

This is the bounded step toward VPN-R17's mux, and it is the form that does not
reintroduce the goodput failure a general mux can. A browser opens several
parallel TCP connections to one origin; today each becomes its own carrier and
d270 caps them at six. Pipelining carries several CONNECTs to one **same**
target host on one carrier, serialized, behind a small bounded queue.

- **Why it is safe.** One target means one egress verdict, no cross-target
  scheduler and no interleaving, so there is no priority inversion and no
  connection-level window for a bulk stream to drain. A slow stream delays only
  its own host's traffic; every other host keeps its own carrier.
- **Framing.** The reserved stream id (VPN-R17) is the hook, and the carrier
  stays a single ordered byte stream. That is pipelining, not a mux.
- **Bounds.** A fixed queue depth, the same bounded-in-flight rule as
  `relay()`, and the fan-out slot returned when the last queued CONNECT ends.
- **Not the general mux.** Different hosts keep separate carriers, so the
  per-stream flow control and the scheduler d077's follow-on needs stay out of
  scope.

## What this record does not decide

- The general mux (d077's follow-on): per-stream flow control, a connection
  window and a frame scheduler.
- The exact resume grammar and the replay-buffer size.
- Whether same-host sessions share one inner TLS session.
- Persisting a cleartext h1.1 forward (d103 keeps one exchange per tunnel).

## Open items

- Build the wire: version bump, resume frames, a terminal close reason.
- Characterize S1 (the Funnel/DERP reap budget) and set the keepalive from the
  measurement.
- Add the transport ladder's circuit breaker (d077 leaves it unspecified).
- Measure same-host pipelining's setup saving against d270's fan-out budget.

## Verification

Registered against the code as it stands at this record's writing:
`relay.go`, `tunnelproto.go`, `h2windowed.go`, `exchangestream.go`,
and d222, d236, d270. Nothing here is implemented, so `go test ./...` is
unchanged by this record.
