---
id: d303
type: module-design
status: active
title: "d303 — the chain step keeps toolchain and package-registry downloads direct"
parent: estige
depends-on: [d095, d130, d300]
references: [d074, d120, d139, d219]
tags:
  [
    "estige",
    "proxy",
    "no-proxy",
    "chain-step",
    "downloads",
    "mise",
    "go",
    "java",
    "python",
    "nodejs",
  ]
---

# d303 — the chain step keeps toolchain and package-registry downloads direct

This record extends the fixed `NO_PROXY` set of `estige proxy-env` (d130, d300)
with the hosts mise, Go, Java, Python, and Node use to fetch toolchains and
package dependencies. It does not reopen the host's inherited `NO_PROXY` list
or add a wildcard. The reader is changing `estige proxy-env` or auditing what a
child can dial outside the relay.

## Status

Accepted — the implementing change landed in `estige/proxyenv.go` and its
tests.

## Problem

The d300 set (`registry.npmjs.org`, `github.com`, `nodejs.org`) covered the
largest downloads in the Node toolchain, while the same install and build paths
also mass-transfer through mise's version host and the Go, Maven, and PyPI
download hosts. Those transfers are not censored, and routing them through the
relay spends its low bandwidth on traffic that can go direct. GitHub release
assets also leave `github.com` on a redirect to
`release-assets.githubusercontent.com`, so the existing `github.com` entry does
not cover the bytes.

Measurement with mise 2026.12.15, Go 1.27, Maven 3.10.2, Python 3.14, and Node
24 identified these dependency-fetch hosts:

| host                                   | ecosystem             | path observed                                                                                 |
| -------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| `mise-versions.jdx.dev`                | mise                  | `/data/{node,go,python,maven,...}.toml`, release and attestation metadata                     |
| `mise-java.jdx.dev`                    | Java via mise         | `/jvm/ga/linux/x86_64.json`                                                                   |
| `dl.google.com`                        | Go toolchain          | `/go/go1.27.5.linux-amd64.tar.gz` and `.sha256`                                               |
| `go.dev`                               | Go downloads          | `/dl/...` redirects to `dl.google.com`                                                        |
| `proxy.golang.org`                     | Go modules/toolchains | default `GOPROXY`, `/module/@v/...`                                                           |
| `sum.golang.org`                       | Go modules            | default `GOSUMDB` checksum database                                                           |
| `archive.apache.org`                   | Maven distribution    | `/dist/maven/maven-3/...`                                                                     |
| `repo.maven.apache.org`                | Java/Maven            | Maven Central default repository                                                              |
| `pypi.org`                             | Python                | simple index and `/pypi/{}/json`                                                              |
| `files.pythonhosted.org`               | Python                | wheel and sdist downloads in `uv.lock`                                                        |
| `release-assets.githubusercontent.com` | GitHub                | release-asset redirect for mise tools, Temurin JDK, python-build-standalone, uv, ruff, and ty |
| `nodejs.org`                           | Node                  | `/dist/...` tarballs and `SHASUMS256.txt` (d300)                                              |
| `registry.npmjs.org`                   | Node/npm              | pnpm and mise npm package installs (d300)                                                     |
| `github.com`                           | GitHub                | release pages and metadata before redirect (d300)                                             |

`pypi.org` and `files.pythonhosted.org` are the only fetch hosts in `uv.lock`:
all 42 registry packages resolve from `https://pypi.org/simple` and their
artifact URLs point at `files.pythonhosted.org`. `pnpm-lock.yaml` files use the
default registry `https://registry.npmjs.org/` and contain no git, URL, or
non-registry sources. Maven declarations in `sbex/` add no repository, so
Central's default `https://repo.maven.apache.org/maven2` is the sole artifact
host.

## Decision

`estige proxy-env` exports the fixed value

```text
127.0.0.1,localhost,::1,registry.npmjs.org,github.com,release-assets.githubusercontent.com,nodejs.org,mise-versions.jdx.dev,mise-java.jdx.dev,dl.google.com,go.dev,proxy.golang.org,sum.golang.org,archive.apache.org,repo.maven.apache.org,pypi.org,files.pythonhosted.org
```

for both `NO_PROXY` and `no_proxy`. The host's inherited list stays ignored, the
exceptions remain exact host entries without wildcards, and both spellings
continue to carry the same value.

## Consequences

- A child that honors `NO_PROXY` can dial these dependency hosts directly
  without crossing the relay or the exit node's egress policy.
- Every other non-loopback destination remains proxied. Host entries cover the
  whole host, so `dl.google.com`, `archive.apache.org`, `pypi.org`, and the
  GitHub hosts also cover other paths on those services.
- `estige proxy-env` still prints nine assignments, with the new value pinned in
  `estige/proxyenv_test.go`.

## Verification

- `mise install -n <tool>@<version>` and `mise lock --dry-run -p linux-x64`
  logged the mise, Node, Go, Java, Maven, and Python metadata and artifact URLs
  in the table above.
- `curl` observed the GitHub release-asset `302` redirect from `github.com` to
  `release-assets.githubusercontent.com`, and the `go.dev` redirect to
  `dl.google.com`.
- `grep` over `uv.lock` found only `pypi.org` and `files.pythonhosted.org`;
  `pnpm config get registry` and `npm config get registry` return
  `https://registry.npmjs.org/`.
- `go test ./...` in `estige/` passes the proxy-env cases.
