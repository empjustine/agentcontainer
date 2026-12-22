---
id: estige-reverse-proxy-hosting-research
type: architecture-design
status: done
title: "estige reverse-proxy hosting research: NetBird and Pangolin free/cloud edges"
parent: architecture
depends-on: [d222, d236]
references: [d077, d108, d134, d136, d169, d284]
tags: ["research", "estige", "reverse-proxy", "netbird", "pangolin", "deployment", "cloud"]
---

# estige reverse-proxy hosting research: NetBird and Pangolin free/cloud edges

This research verifies the NetBird and Pangolin mirrors under
`~/Downloads/references/github.com/` and asks whether each project's free or
cloud reverse-proxy offering can carry estige's `/vpn` tunnel face. It covers
mirror availability, the free/cloud limits visible in the mirrors, and the
protocol and authentication fit for an untrusted estige carrier. It does not
replace d222's NetBird decision or d236's store and admission design.
The reader is whoever chooses a public edge for an estige exit node; the
trust boundary is that every candidate edge is an untrusted carrier, so the
question is whether it can pass the wire shape, not whether it can read it.

## Status

Findings, not a commitment to deploy either product. Both mirrors are present
and current enough to inspect; neither offering was exercised with a live
estige node, and the exact cloud pricing pages are outside the mirrors. A
follow-up probe is the acceptance test for a chosen edge.

## Mirrors examined

| mirror path                                               | tip                                        | date       |
| --------------------------------------------------------- | ------------------------------------------ | ---------- |
| `~/Downloads/references/github.com/netbirdio/netbird.git` | `4638916dfa0753b8c7932c7a9e81ed963a65e7b9` | 2026-12-13 |
| `~/Downloads/references/github.com/netbirdio/docs.git`    | `d01a36748a6638a8717fb1d6b252b30b8fe2962f` | 2026-12-12 |
| `~/Downloads/references/github.com/fosrl/pangolin.git`    | `4993475b236d572854dd6f38dce45477ef256802` | 2026-12-11 |
| `~/Downloads/references/github.com/fosrl/cli.git`         | `9de8903d37026bb8de39319fc54f678f837651eb` | 2026-12-11 |
| `~/Downloads/references/github.com/fosrl/gerbil.git`      | `fb78e44b5342143ff68b3c89b04fc7785dadd9f1` | 2026-12-10 |

All five are bare Git repositories (`*.git`), so they are mirrors rather than
working checkouts. Claims below are source/docs statements from those tips,
not live-service observations.

## What estige needs from a reverse proxy

estige exposes one exact path, `/vpn` (d108's tunnel-only edge), and three
carriers in the current ladder (`estige/README.md`, d077, d136):

- **h2-post-unbounded** — one long-lived streaming HTTP POST with request and
  response bodies open concurrently. Its server-side handler is an ordinary
  concurrent-streaming HTTP/1.1 handler with `EnableFullDuplex()`, so an edge
  that terminates HTTP/2 publicly and forwards HTTP/1.1 to the exit can still
  carry it (the Funnel edge already does this; d077 E2).
- **websocket** — an HTTP/1.1 WebSocket upgrade, used when the unbounded POST
  is refused or unavailable.
- **h2-post-windowed** — a bounded sequence of HTTP POSTs for an edge that
  caps one request body; its detection is the exit's `PORT_CLOUDFLARE` listener
  plus `X-Estige-Window-Bytes`, not a generic fallback for every proxy.

The edge must therefore preserve the `E-Key` and `E-Relay-Auth` / `E-Exit-Auth`
admission headers, stream request and response bodies without buffering them
to completion, pass WebSocket upgrades if the second rung is needed, and avoid
a request-body cap or a hard session timeout that kills a healthy session.
estige itself performs mutual proof admission and pins the peer certificate in
an inner TLS 1.3 session (d169, d236, d284), so the proxy is an untrusted
carrier: it may drop, corrupt or delay traffic and fail closed, but it cannot
forge a peer without the pinned key.

Authentication placed at the reverse proxy is a separate question from
estige's admission proof. Browser SSO, password and PIN flows insert an
interactive login that a non-browser relay cannot complete, and the resulting
redirect or login page destroys the camouflage-404 boundary. Header
authentication is only usable if the estige relay already sends that header;
it does not, so enabling it without a client or fronting-layer change breaks
the relay. estige's own proof is the identity boundary; edge auth can at most
be an extra probe/DoS filter.

## NetBird

### Offering and free/cloud shape

The NetBird mirror and docs describe a managed NetBird Cloud with reverse
proxy as a **beta** feature. Cloud deployments receive free domains of the
form `{subdomain}.{cluster-address}` (for example `myapp.eu1.netbird.services`)
with a `Free` badge and no DNS setup; a subdomain is unique across Cloud
accounts. Custom domains are available through a CNAME verification flow.
The README also documents self-hosted NetBird, including a separate
`netbirdio/netbird-proxy` instance behind Traefik with TLS passthrough; the
mirror's install docs make Traefik mandatory for self-hosted reverse proxy.

The mirror docs do not contain the pricing table, so the exact current free
plan is not re-verifiable from this mirror. d222 records the free plan as
5 users / 100 machines and records that the CLI allows 10 active `netbird
expose` sessions per peer. The docs do state explicitly that the cloud-hosted
reverse proxy is shared and best-effort, and that high-volume or sustained
transfers may be subject to bandwidth limits, rate limiting, and fair-use
policies; those restrictions do not apply to self-hosted NetBird.

### Protocol and streaming fit

NetBird's reverse proxy docs state:

- HTTP services carry WebSocket connections and Server-Sent Events streams,
  and serve clients over HTTP/2 or HTTP/1.1; HTTP/3 is not advertised.
- Toward the backend, the proxy uses HTTP/2 only over TLS; a target with
  protocol `http` is always reached over HTTP/1.1, even when the backend
  supports h2c.
- Source inspection confirms `httputil.ReverseProxy` with `FlushInterval: -1`
  in the direct and chained upstream paths, so response bodies stream rather
  than buffer to completion. The per-account inbound HTTP servers set
  `ReadHeaderTimeout: 30s` and `IdleTimeout: 90s`; the idle timeout applies
  between requests, not to an active streaming body. The direct upstream
  transport has a 30s dial timeout and an optional per-target request timeout;
  no default whole-session deadline appears in the inspected paths.
- The docs warn that the target service must not bind only to `127.0.0.1`;
  it must listen on `0.0.0.0`, `::`, the NetBird address, or a LAN address
  reachable through the tunnel. estige's exit binds all interfaces on `PORT`,
  so it satisfies that requirement.

The HTTP/1.1 backend hop is not a blocker for h2-post-unbounded: estige's
server-side carrier is a concurrent streaming HTTP/1.1 handler with full
duplex enabled (d077; d222's NetBird section). The WebSocket carrier is also
documented as supported, so the ladder has two usable rungs. No per-request
body-size rejection was found in the inspected proxy paths, so
h2-post-windowed is not required for a NetBird edge; d222's conclusion that
NetBird wants an unbounded-allowed exit port (`PORT`, not the Cloudflare
windowed port) still holds.

### Auth and target constraints

NetBird offers SSO, password, PIN, and header authentication on HTTP services,
plus NetBird-Only Access on clusters advertising the `Private` capability.
NetBird Cloud's shared clusters do not currently advertise `Private`;
NetBird-Only Access requires a Bring-Your-Own-Proxy cluster or self-hosting.
For estige, browser auth must stay off. Header auth is not natively usable
because the estige relay sends only its `E-Key` / `E-Relay-Auth` headers, not a
user-configured proxy-auth header. The exit host also needs to be a NetBird
peer or a reachable network-resource target, so the exit machine runs the
NetBird client (or the traffic reaches it through a routing peer).

### Verdict for NetBird

**Yes, conditionally.** NetBird Cloud's free domain/account or a self-hosted
NetBird reverse proxy is technically compatible with estige as an untrusted
carrier: front with `PORT` (unbounded allowed), leave proxy auth off, target
the exit as a NetBird peer/network resource, and expect Cloud's beta,
best-effort bandwidth/rate limits. Use self-hosted NetBird or BYOP if fair-use
limits, `Private` access, or direct upstream to a co-located exit are needed.
A live probe of an h2-post-unbounded session through the chosen cluster is
still required before treating the compatibility as deployed fact.

## Pangolin

### Offering and free/cloud shape

The Pangolin README offers three shapes: Pangolin Cloud (managed, free signup),
Self-Host Community Edition (free, AGPL-3), and Self-Host Enterprise Edition
(open-core, free for personal/hobbyist use and for businesses below USD 100K
gross annual revenue). Cloud free-trial and paid tiers are enforced through
the code's `freeLimitSet` and `tierMatrix`; the free/Basic limit set in
`server/lib/billing/limitSet.ts` is:

| limit             | free/Basic value |
| ----------------- | ---------------- |
| sites             | 5                |
| users             | 5                |
| domains           | 5                |
| remote exit nodes | 1                |
| organizations     | 1                |
| public resources  | 15               |
| private resources | 15               |
| machine clients   | 5                |

The mirror has no active egress-data quota: `LimitId.EGRESS_DATA_MB` exists,
but `FeatureMeterIds` comments that no data is currently charged. The UI
message `domainPickerFreeDomainsPaidFeature` says provided domains are a paid
feature and the domain picker shows a paid-features alert when that gate
applies; a free Cloud account therefore needs a custom domain unless its
current plan includes a provided domain. That entitlement is a live-service
fact and is not settled by the mirror alone. Self-hosted Community Edition is
free and carries no license plan limits in the code path that reads the cloud
limit sets.

### Architecture, protocol and target fit

Pangolin's public HTTP resources are compiled into Traefik dynamic
configuration (`server/lib/traefik/getTraefikConfig.ts`). The default Traefik
entrypoints are `web` (`:80`) and `websecure` (`:443`), with Let's Encrypt TLS
and `respondingTimeouts.readTimeout: 30m` on `websecure`. HTTP routers attach
the `badger` forward-auth plugin middleware, optional path rewrite, headers,
and mTLS policy; the upstream load balancer builds `http://<ip>:<port>` (or
HTTPS where configured) targets from local, WireGuard, or Newt site records.
Traefik supports WebSocket upgrades and HTTP/1.1 streaming upstreams, and no
default request-body-size limit is present in the shipped configs inspected.

The 30-minute `readTimeout` is the concrete risk for estige's long-lived
h2-post-unbounded POST: it is a server read timeout, not an idle timeout, and
a long session can hit it. Pangolin's own config is editable in self-hosting
(`readTimeout` can be raised or removed), but a Cloud-managed edge's value is
not operator-controlled. estige's non-windowed session resumption (d271) can
recover a carrier break, but a recurring 30-minute cut is still a degraded
edge; h2-post-unbounded should be probed, or the WebSocket rung used, before
calling a Pangolin edge production-ready.

Pangolin's `local` site target policy is a second constraint. In the cloud/SaaS
build, `allowLocalSiteInternalTargets` is false by default, so local targets
are refused when they are loopback, unspecified, link-local (including cloud
metadata), multicast, broadcast, reserved, IPv4-mapped, or one of Pangolin's
own service names/addresses (`server/lib/localSiteTargets.ts`). The check
resolves names once and does not catch DNS rebinding on Traefik's later dial.
A co-located estige listening only on `127.0.0.1` therefore cannot be a
Pangolin Cloud local target; run it as a separate host, a container on its own
address, or a Newt site connector. Self-hosted non-SaaS builds skip that
check by default (`allowInternalTargets = build !== "saas"`), which makes a
loopback target possible but also removes a useful SSRF guard. Provided
domains are also documented as unsupported with remote exit nodes.

`badger` sits on every public HTTP router. Resource policy documentation says
a resource left without authentication has no auth; a password, PIN, email
OTP, SSO, or mTLS gate is an interactive client-credential layer that the
estige relay cannot satisfy. For an estige resource, the safe configuration is
no interactive auth on that resource, while keeping source/metadata
restrictions separate from identity. The `badger` plugin source is not in the
mirror, so its exact pass-through behavior for a no-auth resource is a docs
claim rather than a verified code path.

### Verdict for Pangolin

**Plausible, with two caveats.** Pangolin Cloud free (custom domain, one
public resource, one site) or self-hosted Community Edition can front estige
as an untrusted HTTP carrier if the exit is reachable as a Newt site/separate
host and the edge is configured with no interactive auth. The mandatory
30-minute Traefik read timeout on the shipped Cloud config is the main
compatibility risk for h2-post-unbounded; self-hosting can raise it, while a
Cloud user must test whether WebSocket or session resumption is sufficient.
The mirror does not prove the real Cloud edge streams/accepts long-lived
upgrades, so treat Pangolin Cloud as a candidate requiring the same probe,
not as a verified deployment.

## Comparison

| question                      | NetBird                                                                  | Pangolin                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| free/cloud offering           | Cloud free account and free proxy domains; self-host free                | Cloud free signup/Basic limits; self-host CE free AGPL; EE free under conditions                     |
| free limits visible in mirror | pricing table absent; d222 recorded 5 users/100 machines; 10 CLI exposes | `freeLimitSet`: 5 sites/users/domains, 15 public/private resources, 1 remote exit, 5 machine clients |
| public domains                | Cloud free `*.netbird.services` domains available; custom domains        | provided domains are a paid-feature message in the picker; custom domains are the reliable path      |
| front protocol                | HTTP/2 or 1.1 public; backend `http` always HTTP/1.1; WebSocket/SSE      | Traefik HTTP/1.1 or TLS upstream; WebSocket/HTTP/1.1 streaming supported by Traefik                  |
| long-session risk             | `FlushInterval: -1`; no active-body cap found; cloud fair-use warning    | `readTimeout: 30m` on websecure; no body cap found                                                   |
| auth needed for estige        | off; SSO/PIN/password break non-browser relay; header auth not spoken    | off; badger/browser auth breaks relay; no-auth resource leaves the edge to estige                    |
| target constraint             | exit must listen beyond `127.0.0.1` and be a NetBird peer/resource       | Cloud local target rejects loopback/Pangolin's own addresses; use Newt site/separate host            |
| verdict                       | conditionally usable; probe required, prefer self/BYOP for limits        | plausible; check 30m timeout and target reachability; self-host keeps control                        |

## Verification status

- Mirror existence, tips, source files, and docs claims were checked by `git
  rev-parse` / `git show` / `git grep` against the bare mirrors listed above.
- No live NetBird or Pangolin account, DNS zone, or estige node was used.
- The next verification step is an end-to-end probe from an estige relay:
  `relay.json` endpoint set to the chosen public hostname plus `/vpn`, exit
  `PORT` set to 8080 (or a chosen port), one h2-post-unbounded session, then
  one WebSocket session if the edge refuses or stalls the POST. A successful
  session must show `Transport` and target reach the exit with no proxy
  rewrite under `E-Key` / `E-Relay-Auth`; a failed probe must fail closed with
  the camouflage 404 or tunnel-unavailable problem, never a direct dial.
