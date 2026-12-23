---
id: d304
type: module-design
status: active
title: "d304 — single-use evaluation credentials for the estige chain wrapper"
parent: estige
depends-on: [d095, d130, d236]
references: [d094, d130, d163, d171, d272]
tags: ["estige", "chain", "wrapper", "credentials", "loopback"]
---

# d304 — single-use evaluation credentials for the estige chain wrapper

This record defines the two local trust postures of the relay node and the
`estige chain` verb that carries the wrapper posture. The reader is deciding
whether a chained evaluation needs a credential on the loopback doors, or
auditing what a foreign local process can reach while an evaluation runs.

## Status

Accepted — `estige chain -- <command> [args...]` mints one ephemeral
credential per evaluation, gates both loopback doors on it, and revokes it when
the child exits. The standalone relay service is unchanged.

## Problem

VPN-R23 binds the relay's CONNECT and SOCKS5 listeners to loopback, and d095
treats that as the trust boundary of a host service shared by the operator's
own tools. A security wrapper that chains one evaluation shares the host with
untrusted local processes: any of them can open `127.0.0.1:3128` and ride the
tunnel under the evaluation's identity, and `/healthz` exposes the live session
set to the same population. Loopback alone is a shared-host boundary, not an
authentication boundary.

A system-level fix (an egress firewall keyed to the child's UID, or a separate
network namespace) is a host-deployment decision outside this unit. The
wrapper needs a local mechanism that stays inside the binary and leaves the
standalone host service untouched.

## Decision

- **Two postures, one config field.** `relayConfig.credential` is nil in
  standalone `-mode relay`, which implies the trusted-machine posture of d095:
  loopback-only listeners, no local credential. `estige chain` sets a non-nil
  `chainCredential` for the one evaluation it wraps; nothing else constructs
  one.
- **One ephemeral tuple per evaluation.** The wrapper draws 16 random bytes
  each for a user and a password (base64url), binds two `127.0.0.1:0`
  listeners, and replaces the child's inherited proxy variables with the
  credentialed spellings — `HTTP_PROXY`/`HTTPS_PROXY` as
  `http://user:pass@host:port`, `ALL_PROXY` as
  `socks5h://user:pass@host:port`, both cases, the fixed `NO_PROXY` set of
  d300/d303, and `NODE_USE_ENV_PROXY=1`. The inherited proxy variables,
  including the relay's own upstream chain variables (d094), are removed from
  the child's env so no spelling can bypass the credential.
- **404 anything else.** The HTTP doors check `Proxy-Authorization: Basic`
  with constant-time comparison before dispatch; a missing or wrong tuple
  answers the identical Tailscale-funnel 404 of VPN-R34, including on
  `/healthz`. No 407 or 403 distinguishes the relay from an unused port.
  SOCKS5 offers only RFC 1929 username/password method 2; no-auth greeting
  receives `0xff`, a wrong tuple receives auth status `0x01` and a close.
- **Single use means per evaluation, not per request.** A chained tool opens
  many requests inside its evaluation, so the tuple lives for the child's
  lifetime. When the child exits, the wrapper cancels the relay context, waits
  for the listeners to close and the sessions to drain, then wipes the tuple.
  A second evaluation mints a fresh pair of ports and a fresh tuple; no
  credential from an earlier evaluation can open a door.
- **No new secret home.** The tuple exists only in the wrapper's memory and
  the child's environment. It never enters the store, argv, logs, or the
  session records. `relayChainFromEnv`'s upstream chain still uses the host
  env, and `refuseSelfChain` still applies before any bind.

## Consequences

- An untrusted local process on a shared host cannot use the relay without
  reading the child's environment. Every unauthenticated probe sees the same
  camouflage 404 as the exit's public face.
- The credentialed env is a deliberate exception to d236's "no secret has an
  environment spelling" rule, bounded by its 128-bit randomness and by its
  lifetime: it is not a long-lived store credential, and no helper copies it
  into config or argv.
- Credential-bearing proxy URLs are conventional for curl, wget, and Node, but
  clients that ignore proxy authentication cannot use the wrapper posture;
  those deployments use the standalone service on a trusted machine.
- The relay's egress policy, admission proofs, inner TLS channel, and
  degraded-posture gates are unchanged: the credential gates the loopback door
  before a tunnel opens, never the tunnel's own trust decisions.

## Alternatives rejected

- **Credential on the standalone service.** d095's host service is shared by
  arbitrary local tools, many of which do not send `Proxy-Authorization`.
  Adding a credential there breaks the standing chain step without protecting
  a trusted machine from itself.
- **A single global loopback password.** Shared across evaluations, it gives
  any process that observes one child's env access to every later evaluation.
- **A persistent credential store or control socket.** A second secret home
  outside the store's `0700` boundary (d236), with rotation and lifetime
  machinery the per-evaluation tuple avoids.
- **One-time use per HTTP request.** The tunnel is one connection per
  CONNECT; a single-request credential would revoke itself mid-exchange and
  break ordinary HTTP clients.

## Verification

`estige/chain_test.go` pins the credential's randomness and constant-time
matching, the child env's replacement of inherited proxy variables, the
identical camouflage 404 on health, CONNECT, and forward doors without the
tuple, authenticated HTTP and SOCKS5 session establishment with it, and
SOCKS5's refusal of no-auth and wrong credentials.
