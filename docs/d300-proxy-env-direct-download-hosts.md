---
id: d300
type: module-design
status: active
title: "d300 — the chain step keeps npm, GitHub, and Node downloads direct"
parent: estige
depends-on: [d095, d130]
references: [d074, d120, d303]
tags: ["estige", "proxy", "no-proxy", "npm", "github", "nodejs", "chain-step"]
---

# d300 — the chain step keeps npm, GitHub, and Node downloads direct

This record amends the chain step's fixed `NO_PROXY` set from d130 to include
three non-loopback download hosts: `registry.npmjs.org`, `github.com`, and
`nodejs.org`. It does not reopen the host's inherited `NO_PROXY` list or add a
wildcard. The reader is changing `estige proxy-env` or auditing what a child can
dial outside the relay.

## Status

Accepted — the implementing change landed in `estige/proxyenv.go` and its
tests. Amended by d303, which extends the fixed set with the toolchain and
package-registry download hosts.

## Problem

`estige proxy-env` exports `NO_PROXY` and `no_proxy` as the fixed loopback set
`127.0.0.1,localhost,::1`; d130 hardened the chain step to ignore the host's own
`NO_PROXY` entries because any non-loopback entry bypasses the relay and its
egress policy. npm registry traffic, GitHub downloads, and Node downloads
represent most of the useless not-censored bandwidth on the constrained relay,
so those exact hosts need to stay direct.

## Decision

The fixed exported value is
`127.0.0.1,localhost,::1,registry.npmjs.org,github.com,nodejs.org` for both
`NO_PROXY` and `no_proxy`. The host's inherited list remains ignored, the
exceptions are the exact host entries without wildcards, and both spellings
continue to carry the same value.

## Consequences

- A child that honors `NO_PROXY` can dial `registry.npmjs.org`, `github.com`, and
  `nodejs.org` directly and does not send those hostnames through the relay or
  the exit node's egress policy.
- Every other non-loopback destination remains proxied; the exception does not
  authorize host entries, other GitHub or npm hostnames, or arbitrary direct
  dials. Clients differ on suffix matching, so the exported strings stay the
  three explicit hosts.
- `estige proxy-env` still prints nine assignments, with the new value pinned in
  `estige/proxyenv_test.go`.

## Verification

- `go test ./...` in `estige/` passes the proxy-env cases.
- `estige proxy-env` prints `NO_PROXY` and `no_proxy` with the three download
  hosts after the loopback entries.
