---
id: d271
type: module-design
status: active
title: "d271 — carrier lifetime: resumption, close vocabulary, and same-host pipelining"
parent: estige
depends-on: [d077, d188, d222, d236, d241, d270]
references: [d073, d103, d104, d131, d136, d203]
tags: ["estige", "vpn", "tunnel", "carrier", "resumption", "close", "pipelining", "mux"]
---

# d271 — carrier lifetime

This record owns what happens to a tunnel session when its carrier ends: a
close vocabulary that keeps a clean end distinct from an abort, and a resumable
session that survives the carrier under it. Both are implemented, so this
record is the design the code follows rather than a register. The bounded
same-host pipelining it also described was dropped from that change, on the
argument that it is a mux in miniature; the section stays as the record of why,
and the general mux stays out of scope (d077's follow-on).

It adds no `VPN-R` id: d188's VPN-R17, VPN-R18 and VPN-R19 already cover the
frame layer, backpressure and payload-free logging, and this record binds them
to the carrier's lifetime rather than extending the register.

## Status

In force for the close vocabulary and for resumption. The wire is v2; both
nodes carry the version and a v1 peer is refused at `HELLO` rather than
mis-read. d222's no-retry rule is unchanged: an h2-post-windowed carrier gains
the vocabulary but no resume form. Same-host pipelining is not built and is not
planned in this record.

## The line not to cross: no further TCP nesting

The tunnel already nests TCP in TCP: an inner target TCP/TLS session rides an
outer h2/WebSocket/TLS/TCP carrier. A reliability mechanism added above the
carrier is one more ordered, retransmitting, buffering stream on that stack,
and its head-of-line blocking composes with every layer under it.

So resumption reuses the carrier's own reliability and never grows a second
one. The invariant is **one reliability state per session, above the carrier**:
one replay ring and one acknowledgement offset pair per session, held by the
session's wrapper, and nothing per stream, per direction or per target. The
consequence to preserve is that [`relay()`](../estige/relay.go) never sees a
pause, a replay or a resume — the wrapper keeps all three under it, and the
pump's control flow is what it was. Its close path did grow the vocabulary,
because a terminal abort and the reset it forces are decisions about the app
socket that only the pump holds: `relay()` gained `frameAbort` handling, the
aborts it sends on a local error and an idle reap, the reset in `stop()`, and
the outcomes `peer-abort` and `carrier-lost`.

## Where a session ends

[`relay()`](../estige/relay.go) ends a session the same way for a clean end and
for a break, and tells the peer nothing in the noisy cases; the wrapper and the
vocabulary sit under it to fix exactly that. `relay()` still owns:

- **Both half-closes cross.** Each direction sends `frameClose` on a clean
  local EOF; `localEOF` and `peerClosed` both set ends the pump as
  `outcomeClosed`.
- **A local socket errors.** An `ECONNRESET` from the target, or any read or
  write error that is neither EOF nor `net.ErrClosed`, is
  `outcomeLocalError` — except on the relay after the peer's CLOSE, where the
  error can only be the client tearing down a direction the peer has already
  finished.
- **The carrier breaks.** Under a resumable carrier this no longer reaches
  `relay()`: the wrapper parks the read, re-dials, and the read returns the
  next frame. It surfaces only when the pause expires or the exit refuses.
- **The idle reap fires.** No readable frame for `tunnelIdleTimeout` is
  `outcomeIdleTimeout`, and it now narrates itself to the peer before closing.

The h2-post-windowed rotation stays inside the carrier's read path
([`h2windowed.go`](../estige/h2windowed.go)), so `relay()` cannot mistake a
graceful rotation for a break. That property is unchanged and it is why d222's
carrier gains the vocabulary without a resume form.

## Close handling

Four ends must stay distinguishable on the far side, because a client reacts
differently to each: a browser or a pipelining proxy that receives a reset
fails its in-flight requests, while a clean EOF finishes them.

- **A FIN stays a FIN; an abort stays an abort.** `frameClose` keeps its
  half-close meaning and carries no payload. `frameAbort` is terminal, carries
  one reason byte, ends the session where it arrives, and is never replayed and
  never followed by data.
- **A reset after the peer's CLOSE is a clean end.** The peer half-closes only
  after sending every byte of its direction, so the local error that follows is
  the client's teardown of a finished exchange, not a truncation: a pooled TLS
  client destroys a socket whose peer closed first while the `close_notify` is
  still unread, and the kernel turns that close into a reset. The session
  records `closed` and answers with `frameClose`, so a completed exchange never
  reaches the exit as `peer-abort` and its already-finished target is left
  alone.
- **The reason vocabulary records only what a sender can observe.** Two reasons
  exist: `local-error` (the target reset, refused or errored) and `idle` (the
  reap fired). A third — `carrier-lost` — was removed rather than shipped: the
  one case that would send it is a resume that never arrives, and that case has
  no carrier to speak on, so the token had no sender.
- **An abort resets the app socket, a clean end closes it.** `abortLocal` sets
  `SetLinger(0)` and closes, so the peer's client sees a reset rather than an
  EOF it would read as a complete response. This is the whole point: before
  this record a broken carrier produced a plain local `Close()`, which a
  client could read as a clean end — worse than what the record first assumed.
  `degradedGuard.SetLinger` carries the knob.
- **The reason reaches the log, not the app.** The receiver's close record
  carries `outcome=peer-abort abort=<reason>`; reason bytes never reach a
  payload-free log line (VPN-R19), so the wire carries bytes and the record
  carries names.
- **A refused resume says why.** `frameResumeErr` carries `unknown-session` or
  `session-busy`, which is what lets the relay stop retrying instead of burning
  its window on a session the exit no longer holds. A third reason — "this
  carrier has no resume form" — was removed: the ladder, not the exit, decides
  which carriers are resumable, so an exit is never asked that question.
- **The vocabulary is closed.** `frameAbort`, `frameAck` and the three resume
  frames are the only additions, `definedFrameType` refuses everything else,
  and `TestSessionVocabularyIsClosed` pins the range so a future frame cannot
  be added without a decision.
- **The last frames must survive the close.** A carrier that ends its write
  side with an error rather than an end-of-stream discards the frames still
  queued under it, and the peer then sees a break where the session ended on
  purpose. The h2 POST carriers' close therefore ends the request body with
  EOF, not with an error, and waits (bounded) for the peer to end the response
  before closing the response body: closing that first cancels the h2 stream
  and discards the queued terminal frames just as an errored write does.
- **The cleartext forward adapter speaks the same vocabulary.** Its
  byte-stream wrapper maps a clean local end to CLOSE, a local error or
  cancellation to ABORT, answers the peer's ABORT as terminal, and waits for
  the peer's CLOSE before closing the carrier; a bare carrier Close there was
  the same defect as closing the h2 response first.
- **Both halves drain before teardown.** Once both directions have half-closed,
  the session drains until both ends are done; the read side is not closed at
  the first FIN.

## Resumption

The unit is the **frame**, not the byte and not the window. The carrier is
reliable while it exists, so the only gap a resume must cover is the frames
written but not read when it died, and both sides can name that gap in units of
whole frames: the sender's replay ring starts at a frame boundary and the
receiver's offset always lands on one. Byte offsets would need a partial-frame
resume on the sender and a partial-frame write on the receiver for no gain.

What the session does:

- **The relay pauses instead of stopping.** On a carrier error with a resumable
  session, the wrapper holds frames within a bound and re-dials; `stop()` is
  never reached, both app sockets stay open, and the application sees a stall
  of at most the pause window instead of a reset.
- **Acknowledgement is timer-free.** Each side counts the session-frame bytes
  it has read and sends `frameAck` every 4 KiB or 8 frames. Acks are consumed
  by the wrapper's read path, never reach `relay()`, and are never replayed.
  Offsets therefore advance on evidence of the peer's progress, not on a clock.
- **The replay ring is bounded at 1 MiB and blocks when full.** A full ring
  blocks the writer through the same condition the ring already uses, so
  backpressure is VPN-R18's, not a new mechanism. Nothing is dropped and
  nothing is truncated: a session that cannot make progress stalls its own app,
  which is what TCP backpressure does anyway.
- **The exit owns the state and is the only holder.** A session that pauses on
  the relay side reaches a session record that was already there; the exit
  keeps it in a registry keyed by session id, and a resume re-binds that record
  instead of opening a target a second time. The application's TCP connection
  to the target is created once per session and never re-created by a resume.
- **A resume re-authenticates and names its session.** It is a normal carrier
  dial — fresh admission proof (d131), fresh inner TLS — carrying the resume
  header and, after `HELLO`, `frameResume` with the receiver's offset instead of
  `CONNECT`. The exit authorizes on the session id **and** the admitting key id:
  the id travels in a carrier request and is not a credential, so a resume under
  a different principal is refused rather than rebound.
- **Resume is a handshake, not a rewind.** The exit answers `frameResumeOk`
  with its own receive offset; the relay replays from there. A stale
  acknowledgement costs redundant replay, never duplication. The answer _is_ the
  takeover — `RESUME_OK` is written inside the critical section that binds the
  carrier — because the relay reads one frame and replays on it, so a session
  that cannot take the carrier must answer with a refusal rather than with an OK
  it follows up with an error. A refusal is terminal: the relay stops, the
  session ends as `carrier-lost`, and the app socket is reset rather than closed.
- **The registry refuses a session that is not live.** Registration precedes the
  exit's `CONNECTED` and removal happens as the session's carrier ends, so a
  resume is either attached to a live session or refused with `unknown-session`
  — never attached to a dying wrapper. The ordering matters on the relay's side
  too: `CONNECTED` is what tells it a session exists, so a break right after
  that frame must find the session already registered.
- **The wire moves to v2.** v1's decoder rejects non-zero stream ids and unknown
  flags, so the new frames and the resume header need the version bump; the
  stream id stays reserved. Both nodes ship together and a v1 peer is refused at
  `HELLO`.
- **The timers are the record's, not the code's, to settle.** The pause window
  is 45 s (how long an exit holds a session for a returning relay), the relay
  retries for 30 s at 200 ms doubling to 2 s. They are provisional: no
  measurement backs the 45 s against a browser's or an agent harness's patience,
  and S1 is still open.

## Same-host pipelining

Registered, not built, and dropped from the change that landed the rest on the
argument that it is a mux in miniature: it buys setup latency for parallel
connections to one origin, and no measured goodput, while adding a queue, a
scheduler decision and a fan-out accounting path. A browser opens several
parallel TCP connections to one origin; today each becomes its own carrier and
d270 caps them at six. Pipelining would carry several CONNECTs to one **same**
target host on one carrier, serialized, behind a small bounded queue.

- **Why it would be safe.** One target means one egress verdict, no
  cross-target scheduler and no interleaving, so there is no priority inversion
  and no connection-level window for a bulk stream to drain. A slow stream
  delays only its own host's traffic; every other host keeps its own carrier.
- **Framing.** The reserved stream id (VPN-R17) is the hook and the carrier
  stays a single ordered byte stream. That is pipelining, not a mux.
- **Bounds.** A fixed queue depth, the same bounded-in-flight rule as `relay()`,
  and the fan-out slot returned when the last queued CONNECT ends.
- **What it would collide with.** Resumption is per session, and a shared
  carrier has several sessions on it; whoever builds this decides whether a
  break resumes the carrier (one ring for all its sessions) or pauses each
  session's frames separately. The one-reliability-state rule allows the first
  and forbids the second per stream.

## What this record does not decide

- The general mux (d077's follow-on): per-stream flow control, a connection
  window and a frame scheduler.
- Whether same-host sessions would share one inner TLS session.
- Persisting a cleartext h1.1 forward (d103 keeps one exchange per tunnel).
- Whether an idle reap should be survivable by a resume instead of terminal.

## Open items

- Characterize S1 (the Funnel/DERP reap budget) and set the keepalive and the
  pause window from the measurement.
- Add the transport ladder's circuit breaker (d077 leaves it unspecified).
- Measure a carrier break's cost to a browser and to an agent harness, and
  settle the 45 s pause window against it.
- Measure same-host pipelining's setup saving against d270's fan-out budget
  before reviving it.

## Verification

Implemented and tested in [`estige`](../estige): `resume.go` (the wrapper, the
ring, the ack path, the pause and the re-dial), the vocabulary in
`tunnelproto.go`, the abort path in `relay.go`, the ladder's resume rungs in
`relaynode.go`, and the exit's registry and resume routing in `tunnelserver.go`.
The end-to-end proof is a 256 KiB body over a relay node and an h2 edge whose
carrier a chain hop severs 32 KiB in: the body arrives complete, in order and
exactly once, and the target sees one connection.

The change fixed two defects the record had not recorded. A local error ended
in a plain `Close()`, so a truncated stream could read as a clean EOF at the
client — the vocabulary now resets the app socket. And the h2 unbounded
carrier's close discarded the frames still queued under it, so a clean end
looked like a break and parked the peer for the pause window half the time.

Not verified here: `-race` (no C toolchain on the host that ran the tests) and
the 45 s window against a real browser.
