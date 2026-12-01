---
id: d077
type: module-design
status: active
title: "d077 — tunnel transports (h2 POST → wss → h1.1 POST) trusting external TLS, with SSE-carrier and inner-TLS studies"
parent: estige
depends-on: [d073, d031]
references: [d027, d047, d070, d071, d072, d081, d084, d093, d105, d128]
tags: ["serving", "proxy", "vpn", "ssl-vpn", "http2", "websocket", "sse", "tailscale", "middlebox"]
---

# d077 — Tunnel transports, trusting external TLS

## Status

Adopted in part. This record refines d073
§5.1's single-transport choice (`wss://` only) into three sibling tunnel
transports selected by protocol negotiation — the h2-POST tunnel (HTTP/2
streaming POST), the WebSocket tunnel (the deployed v2), and the h1.1-POST
tunnel (HTTP/1.1 stop-and-wait) — in preference order h2-POST → WebSocket →
h1.1-POST. The transports are named by mechanism; the C/D/E letters this
record originally used survive only as historical aliases (§9). Two studies
(SSE response carrier, TLS-inside-TLS) are analyzed but **not adopted**. The
h2-POST and h1.1-POST tunnels were built; d084 superseded L3 and d081's
amendment removed the L4 build gate, demoting L1/L4 to characterization. Superseded in part by d222: on an edge
that caps a single request body, the h2-POST rung is **h2-post-windowed** and
the ladder ranks **websocket** first after one request-initiation refusal; the
single long-lived POST shape above still holds as **h2-post-unbounded** on an
uncapped edge. The C/D/E letters below are historical aliases (d105); current
prose, logs and code use the carrier names.

## 1. Why three ordered transports

d073 solved feasibility against one middlebox posture: Tailscale Funnel, TLS
terminated at the edge, WebSocket upgrade passing through (its Verdict, §13's
S3). The actual deployment surface is wider, and hostile in different ways per
environment:

- **Upgrade-stripping API gateways** — `Connection`/`Upgrade` removal on
  `CONNECT`-alike traffic is common default policy. That kills the WebSocket tunnel (v2) at
  the handshake, before any byte moves.
- **h1-only ALPN** — older ingress offers only `http/1.1`; HTTP/2 clients must
  degrade, and the mux/full-duplex properties come with h2, not with us.
- **Response-buffering proxies** — anonymous `chunked` responses get held; a
  streaming tunnel direction dies of latency or of a flush that never comes.
- One transport assumption per client means a support call per environment;
  an ordered family makes the fallback a code path.

The order h2-POST → WebSocket → h1.1-POST makes _compatibility probability and performance agree_:
the mechanism modern gateways pass is also the fastest, and the floor
degrades last.

## 2. Evidence base (measured vs. synthesized vs. repo-verified)

Claims in §3–§5 cite E-numbers here; items without evidence are §8 spikes.

- **E1 — measured (2026-10-24, this deployment's Funnel edge).** The edge
  negotiates h2:

  ```
  $ openssl s_client -connect bazzite.coelacanth-barb.ts.net:443 \
        -servername bazzite.coelacanth-barb.ts.net -alpn h2,http/1.1
  ALPN protocol: h2
  $ curl --http2 https://bazzite.coelacanth-barb.ts.net/
  * ALPN: server accepted h2   * using HTTP/2   [HTTP/2] stream OPENED
  ```

- **E2 — synthesized from `tailscale/tailscale` source by DeepWiki
  (THIRD-PARTY; verify against the deployed tailscale version).** Verifiable
  anchors named by the synthesis: `serveTLSNextProtos()` offers `h2` +
  `http/1.1`; `serveWebHandler` proxies via `httputil.ReverseProxy`
  (`TestServeWebHandlerHTTP2PreservesContentType`,
  `TestServeProxyHTTP2PreservesContentType` — chunked bodies tested);
  WebSocket `Connection: Upgrade` passes the same proxy; **the Funnel
  edge→localhost hop is HTTP/1.1** (`shouldProxyViaH2C` gates h2c to gRPC
  content only); Funnel serves TCP ports 443/8443/10000.
- **E3 — repo-verified.** d073 spike S3's verdict: the `101` passes
  `ReverseProxy` + `loggingResponseWriter` (CLF records 101); Go stdlib
  `ReverseProxy` upgrade/hijack behavior on the pinned Go version.

Unverified by anything above: SSE media type through Funnel (L1), concurrent
h2 streams through Funnel's proxy (L3), and any property of the work
environment's gateways (L2, L4).

## 3. The three tunnel transports

All three trust the external TLS: d073 §7's certificate table, VPN-R28/R29/R55
apply unchanged, and there is no inner cryptographic layer — see §3.0.

### 3.0 Trust posture (read before the transports)

The family inherits d073's trust model exactly: TLS terminates at the Funnel
edge; the client validates the edge certificate against **system roots** with
no skip knob; between client and edge, anything that terminates TLS sees the
bearer credential and the capability path in plaintext. That exposure is
accepted for v2 today and remains accepted here; the countermeasures are
the env-only credential chain (VPN-R32/d078) and the camouflage 404
(VPN-R34) — the old prefix-never-logged rule (VPN-R44) died with the
prefix itself (d085). What would change this posture
— and why it is deliberately not changed — is §7 (Study B, inner TLS).

### h2-POST tunnel — HTTP/2 POST streaming (preferred when ALPN offers h2)

- **Shape.** One long-lived `POST` per local TCP connection on the same
  capability path: streaming request body (client→target bytes) and streaming
  response body (target→client bytes) open concurrently — legal and full-duplex
  within an h2 stream. h2's stream id is the demuxer; no `Upgrade` header ever
  appears on the wire, which sidesteps the most-filtered mechanism entirely
  (§1).
- **Server-side reality (E2).** Funnel's edge→localhost hop delivers h1.1
  requests regardless of what the public leg negotiated. The server therefore
  implements the h2-POST tunnel as _concurrent streaming HTTP handlers_ — one goroutine per
  request, bodies forwarded unbuffered — and the h2 benefit (multiplexing, no
  head-of-line blocking, no upgrade) lives purely on the public leg. Direct-h2
  serving (no Funnel) would need no server change: `net/http` negotiates h2
  only when it terminates TLS itself, which the server never does (VPN-R25).
- **Framing.** `tunnelproto` frames ride in the bodies (§5). Half-close is
  the existing `CLOSE` frame (VPN-R18) — no HTTP-level trailer/EOF tricks,
  because h1.1 trailers across Funnel's proxy hop are unproven.
- **traceparent.** `trace-id` = local-connection identity for cross-hop
  logging (designed-to-be-logged, the mirror image of the scrubbed prefix);
  `span-id` changes per request hop, per W3C semantics. `tracestate`: unused
  initially (every propagated header is another mangle/log surface — YAGNI).
- **Status:** built and tested (h2-POST suite: a full session through an h2
  front to an h1.1 backend — E2's shape — plus six concurrent sessions and
  the camouflage 404s), **default-on since d084** (deploy-first; the L3
  default-flip gate is superseded); d093 retired the `-modes` knob, so the
  offer is the constant full ladder.

### WebSocket tunnel — HTTP/1.1 (the deployed v2, unchanged)

- Exactly d073 §5.1–§5.3 as implemented: `tunnelproto` over an RFC 6455
  subset, one `wss` per CONNECT (VPN-R17), handshake-header auth (VPN-R12),
  keepalive/idle (VPN-R14), reverse-proxy upgrade (VPN-R13, E3). **Zero
  changes**; it is the middle transport, not a rewrite.
- Reached when ALPN yields `http/1.1` and the upgrade probe answers `101`.
  WS-over-h2 (RFC 8441) is **not** assumed to exist anywhere on the path.
- **Status:** built and tested (v2 suite).

### h1.1-POST tunnel — HTTP/1.1 POST, stop-and-wait (the floor)

- **Shape.** No upgrade, no h2, no long-lived single connection: sequential
  `POST` transactions carry the tunnel. `traceparent` changes meaning
  versus the h2-POST tunnel — here it is the **real demux**: `trace-id` groups the sequential
  POSTs belonging to one local connection, `span-id` is the sequence position,
  and the first (bearer-authed) POST mints per-`trace-id` server state (the
  target connection) under the same bounded-idle discipline as v2 (VPN-R39:
  reap, never leak). Unknown `trace-id` → camouflage 404.
- **Response direction** is streamed; media type `text/event-stream` is the
  _preferred_ framing for the anti-buffering and resume reasons in §6 —
  pending L1/L4, so the transport is specified media-type-neutral today.
- **Cost (accepted).** One round trip per exchange on a latency-accumulating
  path (Funnel edge + gateway buffer policy). This transport exists for
  correctness-through-hostile-h1 environments, not speed.
- **Failure.** A gateway that buffers until completion or drops the stream
  trips the transport timeout → the client answers locally (502/400) — VPN-R26
  fail-closed, never a direct dial.
- **Exchange mechanics — settled (d081's L4 amendment), not measured:**
  per-exchange request/response windowing, decided by the hostile model
  itself — a long-lived body dies with the connection and needs
  cross-reconnect state exactly where the link is least trustworthy, while
  each windowed exchange stands alone (a dropped window retries; nothing
  to resurrect). The window bytes and the idle-poll interval ship as
  PROVISIONAL constants (the `relay.go` S1 pattern): conservative defaults
  everywhere, characterized after the fact by L4 — never gated on it.
  The dispatch discriminator is `traceparent` presence (§4): the first
  authed POST (span 1) mints per-`trace-id` state; every later window
  carries the same `trace-id` with the next `span-id`.
- **Status:** built, then retired with v5 (d241). It cannot carry the inner TLS
  session through an upgrade-stripping gateway — the window answers only after
  the request body ends — and v5 refuses to serve it unprotected. The suite
  this bullet described went with the carrier; h2-post-windowed keeps the
  windowed machinery (d222).

## 4. Negotiation — protocol, not path

The transport is set by **protocol negotiation**, never by path: one Funnel path
serves the whole family, and ALPN/`Upgrade`/method are what separate the
transport family (§9 restates what this claims against VPN-R42). Per tunnel session,
decided once, **sticky**:

```
dial TLS ── ALPN ─┬─ h2        → h2-POST (upgrade never attempted on this conn)
                  └─ http/1.1  → probe upgrade once ─┬─ 101 → WebSocket
                                                     └─ refusal/failure → h1.1-POST
```

- **Unbuilt transports are blocked.** Routing around an implementation we
  have not built is the same code path as routing around a path that refuses
  it: the ALPN offer set — the constant full ladder, historically spelled by
  the client's `-modes` flag — and the upgrade probe include only built
  transports, so an unbuilt h2-POST tunnel never surfaces as a failed h2
  session and an unbuilt h1.1-POST tunnel never surfaces as a failed exchange:
  the client demotes to the next built transport exactly as it would for a
  censored mechanism. Built transports stay available throughout; fail-closed
  (VPN-R26) applies only when no built transport remains. The offer history:
  WebSocket only (the legacy `-modes` default `d`) when this record landed;
  h2-POST + WebSocket (`cd`) since d084 (deploy-first superseding L3); all
  three (`cde`) with the h1.1-POST tunnel built (d081's amendment — same
  arm-by-default law: the ladder is the point, so the h1.1-POST tunnel must be
  _on offer_ to demote into, and it takes traffic only when both the h2 and
  WebSocket probes fail, which makes the normal path unchanged in healthy
  environments and complete in damaged ones).
- Demotion never reverses within a client session; the chosen transport is logged
  as a `transport` outcome field (h2 | wss | post) — transport choice is
  operational debugging data, not a secret.
- **Re-probe policy: one session, one decision — and the next session starts
  over.** A client session here is one tunnel session (VPN-R17: one carrier per
  CONNECT, no mux), so the client re-runs the ALPN probe and the upgrade probe
  for **every local connection**, and the process keeps no transport state
  between them: no rung can be latched off for the process's life, which is the
  failure this bullet used to worry about. The cost of that choice falls on a
  _persistently_ broken higher rung — every connection re-pays its probe (a TLS
  dial for ALPN, plus a failed POST in the h2 case) instead of skipping it. A
  **circuit breaker** — N consecutive failures of a rung, a cooldown, then one
  half-open trial — is neither implemented nor specified: it would buy that
  per-connection cost back, at the price of a heuristic that has to decay
  correctly once the edge is repaired, and it must never let a skipped rung
  become a trusted one (fail-closed, VPN-R26, stays the only verdict either
  way).
- **Why not one path per transport.** A distinct path per transport would turn the
  transport choice into a route the edge config must expose and a filterable
  handle, and would split the camouflage namespace. Funnel keeps mapping
  **one path** to the tunnel (VPN-R42 intact); the handler branches on
  ALPN/method/`Upgrade`/`traceparent` presence. R42 constrains _Funnel
  configuration_, not handler-internal dispatch.

## 5. What every transport shares (the non-transport contract)

Transports are byte-pipes; everything above the pipe is identical:

- **Auth:** per-request constant-time bearer on every HTTP request of every
  transport (VPN-R12's _intent_ — R12's handshake-header wording applies to the
  WebSocket tunnel);
  camouflage 404 before anything is hijacked or opened (VPN-R31–R34).
- **Framing:** `tunnelproto` frames in request/response bodies (the h2-POST and
  h1.1-POST tunnels) or in the WS message stream (the WebSocket tunnel). Frame
  vocabulary, `CLOSE` half-close,
  keepalive and idle reap semantics carry across transports unchanged
  (VPN-R17–R19). The vocabulary is wire v2 and includes the session-level
  `ACK`/`RESUME` pair and a terminal `ABORT` (docs/d271); every carrier but
  h2-post-windowed can be resumed, because only that one rotates on a bound
  and re-handshakes inner TLS per window (docs/d222/d236).
- **Egress:** resolve-once-pin-dial, IP-literal refusal, port/deny tables —
  `dialValidated` and friends are transport-independent (VPN-R20/21/22/35–R38).
- **Client surface:** HTTP CONNECT + SOCKS5 listeners, `/healthz`, fail-closed
  refusal (VPN-R23/26/27) — never sees which transport is live.
- **One carrier implementation per transport** of the session's `tunnelStream`
  interface — read/write exactly one framed message, a read deadline, a
  violation signal, a transport tag — feeding the same handshake and relay
  pump. The interface is message-shaped, not byte-shaped, because a transport's
  message boundary _is_ its transport fact: WS messages arrive framed, body
  carriers delimit with the length prefix (§3), and `protocolViolation` /
  `transport()` hold vocabulary the relay must not know (close frame vs.
  body end; `h2` | `wss` | `post`). That is the whole implementation surface
  delta between transports.

## 6. Study A — `text/event-stream` as the h1.1-POST response carrier (recorded; partially adopted)

**Thesis:** The h1.1-POST tunnel's response direction should _declare_ SSE rather than
anonymous `chunked`.

- **Gain 1 — the anti-buffering norm.** SSE is the one streaming content type
  gateways are _expected_ to pass unbuffered (`Cache-Control: no-cache`,
  `X-Accel-Buffering: no` are conventions, not hacks; dashboards/chats/tickers
  run on it). Gateways that buffer anonymous chunked bodies often have an
  explicit SSE passthrough mode. This may decide whether the h1.1-POST tunnel works at all.
- **Gain 2 — boredom as camouflage.** The surface reads as a live-feed
  subscription on a legitimate LE-certified `*.ts.net` endpoint — the 404
  policy's "nothing distinctive" extended to the streaming direction
  (llm-reverse-proxy/DESIGN.md).
- **Gain 3 — a standardized resume contract.** `id:`/`Last-Event-ID` is SSE's
  built-in reconnect semantics; mapping `trace-id` → stream, `span-id` →
  event id gives the h1.1-POST tunnel's stateful continuation for free, with bearer re-auth
  on every request as today.
- **Costs:** `data:` framing forces base64 (~33% — acceptable, the h1.1-POST tunnel is the
  slow transport); the stream must be _conformant_ (a malformed SSE stream is its
  own signature); and SSE is framing, not concealment — under a
  TLS-terminating interceptor the content is plaintext regardless (§3.0).
- **Evidence status:** E2 establishes Funnel's ReverseProxy streams bodies;
  it cites no SSE-specific test. Funnel-carrier SSE is spike **L1**.
- **Verdict:** preferred response media type for the h1.1-POST tunnel, adopted in _intent_
  only; h2-POST/WebSocket framing is untouched (h2 DATA frames and WS frames need no
  media-type norm).

## 7. Study B — TLS inside the family's TLS (recorded; NOT adopted)

**Thesis:** splice an inner TLS session across the family's byte-pipe, so a
middlebox that terminates the _outer_ TLS still cannot read the tunnel —
and, because the inner session authenticates the real server, cannot
transparently substitute itself either.

**Layering:** outer = any transport as carrier (SSE/POST byte-pipe); inner = a TLS
session carried as payload bytes, exposed locally as a `net.Conn`; tunnel
protocols (even the WebSocket tunnel's upgrade) then negotiate _inside_ the inner
session where no gateway parses them. The capability path and bearer travel
only inside inner TLS.

**Adversary matrix** (the framing question: "if outer TLS is broken, the
traffic is suspect anyway — should it just be broken?"):

| interceptor posture                                                    | family (§3) alone                                 | + inner TLS                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------- |
| arbitrary rule-blocks (path/token/keyword matching — the named threat) | **exposed** — plaintext post-MITM, rule-matchable | **defeats it** — zero inspectable content   |
| active DPI (payload fingerprinting)                                    | classifiable                                      | TLS-in-TLS fingerprint → classify-and-block |
| destination-layer (SNI/DNS of `*.ts.net`)                              | dead                                              | dead                                        |

**The non-negotiable condition:** inner TLS must validate against a **pinned
trust anchor** (the Funnel chain — for example, ISRG Root X1 only), **never system
roots**. If the corporate CA is in the trust set the interceptor re-signs the
inner handshake and the layer buys nothing — a false sense of the protection
just added. Pinned anchor means: no MITM → inner validates (redundant,
harmless); MITM → inner fails → fail-closed (VPN-R26), unless the interceptor
forwards blindly, in which case it works and reads nothing.

**Costs:** (a) an inner ClientHello inside POST/SSE payloads is a known
fingerprint an _active_ DPI drops — but that adversary could equally drop the
capability path today, so the trade is "readable + rule-matchable" →
"opaque + classifiable", which is the right direction for arbitrary blocks;
(b) +1 RTT per tunnel setup (resumption amortizes); (c) the carrier's physics
do not improve — inner TLS carries records over stop-and-wait as-is;
(d) under a corp-CA MITM the inner handshake _fails closed_, turning today's
transparent-but-readable tunnel into a blocked one — a deliberate policy
choice, consistent with the framing question above.

**Verdict: not adopted.** This would be a deliberate change of §3.0's trust
posture, justified only by evidence that content rules at the interceptor
actually read the capability path/token. Trigger to re-open: a gateway log or
policy showing path/token-based blocking of this tunnel (L5).

## 8. Spikes (each gates a transport or study item)

- **L1 — Funnel SSE.** `text/event-stream` streamed through Funnel
  end-to-end (gap in E2). **Pass bar:** a chunk written by the server arrives
  at the client within **33 ms** of the write — one 30 fps frame interval;
  added delay below that is indistinguishable from network jitter, so 33 ms
  is the line between "streaming" and "buffering". Sustained ≥33 ms means
  Funnel's leg buffers regardless of media type: Study A's anti-buffering
  gain (§6) then rests on the gateway legs alone, and the h1.1-POST tunnel stays
  media-type-neutral for this path.
- **L2 — gateway posture.** Three measurements against the work ingress:
  (1) ALPN offer — `openssl s_client -connect "$INGRESS" -servername
  "$INGRESS" -alpn h2,http/1.1`, expecting `h2`; (2) `Upgrade`
  pass-through — an RFC 6455 handshake `curl` with the capability path and
  bearer, expecting `101` (unauthenticated control: expecting camouflage
  404, VPN-R34); (3) streaming flush — a timed two-chunk stream, arrival gap
  judged by L1's 33 ms bar. **Working expectation: all three pass.** The
  restricted work environment is expected to offer h2 and pass the upgrade,
  so the h2-POST and WebSocket tunnels are both reachable there and L2 confirms rather than
  discovers; a deviation reorders §9's build order. L2 decides which transport the
  work environment will _use_ (and therefore which to build first), not which
  transport is preferred.
- **L3 — h2-POST concurrency.** N ≥ 6 concurrent streaming POSTs through
  Funnel → N concurrent h1.1 backend requests with bodies streamed and
  overlapping in time (verifies E2's key claim live). N = 6: a browser's
  parallel-connection count — the load this environment's clients actually
  generate.
- **L4 — h1.1-POST timing.** Measured round-trip cost incl. gateway buffering
  (buffering judged against L1's 33 ms bar). **Demoted by d081's
  amendment: characterization only** — it validates the h1.1-POST tunnel's shipped
  provisional constants and carrier choice after the fact; it gates no
  code and blocks no build.
- **L5 — inner-handshake tolerance** (Study B only; fires on §7's trigger).

## 9. Relationship to d073 and delivery

- d073 is `proposed`, and its §5.1 VPN-R11 already carries a "Transport
  revision (proposed)" pointer here. This record does not lean on that
  pointer alone: every claim it makes that goes beyond d073 as written is
  restated below with its citation, so the deltas are checkable without
  re-reading the family:
  - **Naming** — the three transports are named by mechanism: the h2-POST
    tunnel (HTTP/2 streaming POST), the WebSocket tunnel (the deployed
    `wss://` shape), and the h1.1-POST tunnel (HTTP/1.1 stop-and-wait). This
    record originally wrote them as modes C/D/E; those letters are historical
    aliases only (d105), not names to use in new prose. Delivery phrasing is
    "v2 = allowlist relay + WebSocket tunnel" (d073 §2, §16), not a letter
    pair. The rename has been applied across d073, the BRD note, README, and
    the tunnel documentation; code identifiers and log strings still use the
    letter aliases until a separate mechanical pass (d105).
  - **Transport exclusivity** — VPN-R11's "MUST be `wss://`" becomes "the
    WebSocket tunnel MUST be `wss://`; the tunnel transport MUST be one of the
    negotiated transports", with the WebSocket tunnel binding v2 as built
    (d073 §5.1, VPN-R11).
  - **Scope of d073's original tunnel requirement block** — R11–R30, written
    for the original tunnel, scope the whole transport family from here; the
    transport-shaped ones (R11's wss shape, R12's handshake auth, R13's
    upgrade hijack, R14's upgrade keepalive) bind the WebSocket tunnel as
    written and bind the h2-POST and h1.1-POST tunnels through §5's analogues
    (d073 §5–§7).
  - **Auth placement** — VPN-R12 puts the credential on the WebSocket
    handshake; the h2-POST and h1.1-POST tunnels carry the same credential as
    a per-request constant-time `Authorization` on every HTTP request (d073
    §5.1, VPN-R12). The rule itself is unchanged: authenticate before relaying
    anything, camouflage 404 otherwise (VPN-R12, VPN-R34).
  - **Dispatch** — VPN-R42's "mode dispatch is by PATH only" keeps its
    meaning for _namespace_ selection (allowlist relay vs authenticated relay
    vs the tunnel path); the transport split inside that path is protocol
    negotiation, not path (§4). R42 constrains Funnel configuration, not
    handler-internal branching (d073 §10, VPN-R42).
    All other requirements stand as written.
- Delivery: the WebSocket tunnel shipped with v2; the h2-POST tunnel is built
  and default-on since d084 (L3 superseded); the h1.1-POST tunnel is built with
  no spike ahead of it (d081's
  L4 amendment — characterization after, never a gate) and joins the
  default offer `cd` → `cde`. L2 decides which transport the work environment
  _uses_, not all three (§8).
- Spikes S1/S2 (d073 §13) remain the Funnel-lifetime/streaming baseline for
  the WebSocket tunnel; L1–L4 are additive and do not replace them.

## Amendment — what the edge's h2c gate means (gRPC, Connect RPC, WebSocket-over-h2)

Upstream evidence added after this record was written, checked at drafting and
third-party throughout (not measured here). None of it moves the transport
family; it settles three questions the record left implicit and closes one that
would otherwise be re-proposed every year.

**The gate in the evidence base has a reason: gRPC.** The edge proxies a request
to a plaintext backend over h2c only when its content type is `application/grpc*`,
and that special case exists precisely to make gRPC work — upstream
`ipn/ipnlocal: proxy gRPC requests over h2c if needed` (tailscale/tailscale#9847,
merged 2023-10) added it so gRPC services can be published through
serve/funnel at all. So gRPC is a _supported_ Funnel workload, not a lucky
accident, and the backend hop is HTTP/1.1 for every other content type.

**The gate is gRPC-only, and already known to be too narrow.** Connect RPC is
also HTTP/2-only and is not covered by the sniff (`application/connect+proto`,
`application/connect+json`) — an open upstream issue, tailscale/tailscale#18483 —
and an open upstream change, tailscale/tailscale#18871, proposes deleting the
content-type sniff so any HTTP/2 request to a plaintext backend is proxied as
h2c.

**Nothing in the family moves today.** The h2-POST tunnel's multiplexing lives on
the public leg, and the server is built to receive ordinary streaming HTTP/1.1
handlers — the shape every spike and the deployed h2 front validated. Backend h2c
is also not reachable any other way: the server never terminates TLS (VPN-R25),
so h2c would be its only route to h2 on that hop, and no transport needs it.

**If #18871 lands, one thing becomes possible and worth characterizing, not
building on.** An exit node could accept prior-knowledge h2c on its loopback
listener and get real per-stream multiplexing on the backend leg, collapsing
"one backend connection per tunnel stream". That is a follow-on decision gated on
an unmerged upstream change; it is recorded here so the next reader does not have
to re-derive why the family refuses backend h2 today.

**gRPC as a transport is rejected on merit, and the rejection is the point of
this amendment.** The gate above proves gRPC traverses Funnel, which makes it
look attractive on feasibility alone — feasibility is not the question. Against
the h2-POST tunnel it buys nothing: identical public leg, irrelevant backend h2c,
and typed framing/codegen irrelevant to an opaque byte pump. It costs three
things that matter here: `content-type: application/grpc` is a first-class DPI
signature, the opposite of what a hostile-path transport is for; gRPC requires
request trailers, unproven across the edge's proxy hop where the `CLOSE` frame is
measured; and it adds a protobuf toolchain to a family that needs none.

**WebSocket-over-h2 (RFC 8441) is now refused structurally, not just
observationally.** The WebSocket transport already declined to assume it exists
anywhere on the path; the stronger statement holds: for a byte pump it cannot
beat h2 streaming POST, because it _is_ an h2 stream plus a handshake plus a
framing layer over h2's own, and it needs extended-`CONNECT` support on every
hop that h2 POST does not. Upstream behavior (an upgrade is not proxied once the
client negotiates h2) points the same way. The operational consequence stands
wherever the WebSocket transport runs: it is HTTP/1.1 and its dial must keep ALPN
at `http/1.1` — true today by construction, since Go's WebSocket dialers speak
h1.1, and load-bearing the moment a client library starts offering h2.

**One confirmed trap for the WebSocket transport's credential placement.** The
edge strips the query string on an upgrade request (tailscale/tailscale#18651),
so VPN-R12's handshake-header credential is not a preference: a query-string
credential would silently arrive empty and the tunnel would authenticate nothing.

**Throughput is not a transport property.** The edge's bandwidth is capped and
the cap is neither configurable nor published, so it is a constant across the
family — no spike should report a per-transport bandwidth win, and the L-series
bars stay latency/streaming bars.
