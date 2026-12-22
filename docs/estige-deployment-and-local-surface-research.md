---
id: estige-deployment-and-local-surface-research
type: architecture-design
status: done
title: "estige deployment and local surface research: systemd user units and reverse-proxy security"
parent: architecture
depends-on: [d155, d222, d236]
references: [d077, d103, d120, d135, d163, d169, d242, d271, d284]
tags: ["research", "estige", "systemd", "deployment", "security", "loopback", "auth"]
---

# estige deployment and local surface research: systemd user units and reverse-proxy security

This record answers two deployment questions: whether estige ships example
systemd user units and whether user units are useful compared with the
packaged rootful units, and how estige's reverse-proxy-facing exit and its
loopback relay surface behave under hostile localhost traffic or added
authentication. It does not redesign estige; it records what the current code
and units enforce, where the trust boundary is, and what to probe before
deployment. The reader is an operator choosing between a package service, a
container, or a hand-written user unit, or auditing the local proxy boundary.

## Status

Findings, not a new design decision. The systemd units, relay rules, egress
defaults, and exit admission checks inspected below are the current tree's.
No live systemd `systemd-analyze security` run, multiuser-host test, or
hostile-local-process exercise was performed on this host.

## Systemd units present

estige ships **rootful system units only**, not user units. The installed
inputs are:

- `estige/packaging/ol/estige.service` — exit node, installed as
  `/usr/lib/systemd/system/estige.service`, `User=estige`, `Group=estige`.
- `estige/packaging/ol/estige-relay.service` — relay node, installed as
  `/usr/lib/systemd/system/estige-relay.service`, same dedicated user.
- `estige/packaging/termux/service/` — Termux runit service, not systemd.

There is no `~/.config/systemd/user/` example, no `estige@.service` template,
and no unit in the packaging tree with `WantedBy=default.target` or
`graphical-session.target`. Both systemd units set
`EnvironmentFile=-/etc/estige/estige.env` (or `estige-relay.env`),
`XDG_DATA_HOME=/var/lib/estige/.local/share`, `StateDirectory=estige`, and
`StateDirectoryMode=0700`. Both run as the dedicated `estige` user and start
under `multi-user.target`.

### Rootful hardening in the shipped units

Both units carry the same hardening block:

- `NoNewPrivileges=yes`, `UMask=0077`, `CapabilityBoundingSet=` empty, and
  `AmbientCapabilities=` empty.
- `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`,
  `PrivateDevices=yes`, `ProtectKernelTunables=yes`,
  `ProtectKernelModules=yes`, `ProtectKernelLogs=yes`, `ProtectClock=yes`,
  `ProtectHostname=yes`, `ProcSubset=pid`, `ProtectProc=invisible`.
- `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`,
  `RestrictNamespaces=yes`, `RestrictSUIDSGID=yes`, `RestrictRealtime=yes`,
  `RemoveIPC=yes`, `SystemCallArchitectures=native`,
  `SystemCallFilter=@system-service`, `LockPersonality=yes`, and
  `MemoryDenyWriteExecute=yes`.
- The store is under `/var/lib/estige`, owned by the service user, mode 0700;
  the env conffiles live under `/etc/estige`, root-owned.

The rootful manager applies mount, namespace, cgroup and seccomp restrictions
before the process runs as the dedicated unprivileged `estige` account. A
low-port bind is deliberately not granted; the packaged default `PORT=8080`
works without privilege, and an operator drop-in can add
`CAP_NET_BIND_SERVICE` explicitly (d120, README). The journald detection and
socket path in d155 work under these restrictions because `AF_UNIX` and the
journal socket are available to the unprivileged user.

### A hand-written user unit and what it loses

A systemd user unit can start the same binary under `systemd --user` as the
invoking user, but the mirror ships no example and the security properties are
not equivalent. A user unit would need:

- `Environment=XDG_DATA_HOME=%h/.local/share` (or another user-owned path) and
  the identity/store provisioned under the user's own data directory.
- An env file under the user's config directory, or no env file; `/etc/estige`
  and `/var/lib/estige` are root-owned and `ProtectSystem=strict` is absent or
  weaker in the user manager.
- `WantedBy=default.target` plus `loginctl enable-linger <user>` for startup
  without an active login session; otherwise the service starts only with the
  user's session.

Some hardening directives can be applied in a user unit where the kernel
allows user namespaces and systemd can set up the mount/namespace sandbox
(`NoNewPrivileges`, `ProtectSystem`, `ProtectHome`, `PrivateTmp`,
`RestrictAddressFamilies`, `SystemCallFilter` are candidates). But a user
unit cannot become or isolate itself from its owning user:

- Its uid is the login user's uid. That user can read the private key and
  certificate under `~/.local/share/estige`, read `/proc/<pid>/environ`, ptrace
  or signal the process, edit the unit file, stop it, and start another copy
  with the same store. The service's memory, key and policy are not a
  boundary against the user who owns them.
- `ProtectHome=yes` cannot protect the user's own home from the user; it is
  the system manager that can hide `/home` from the dedicated `estige` user.
- A user unit cannot bind a port below 1024 through `CAP_NET_BIND_SERVICE`;
  lowering `net.ipv4.ip_unprivileged_port_start` changes a host-wide sysctl
  for every process, which is a worse trade than a rootful drop-in.
- The user manager is not a root-owned supervisor: users can reload or
  replace their own units, and the service's cgroup is under the user's
  session slice.

**Verdict.** Rootful packaged units are more useful for sandboxing and
security. They provide a separate service account, root-owned store/env,
namespace/mount/seccomp restrictions enforced by PID 1, boot supervision and
journal attribution. User units are useful as a convenience for a rootless
single-user development host or a host where root is unavailable, and they can
still use some hardening; they must not be treated as equivalent to the
packaged units or used where the store key must be protected from the local
user's other processes. If a user unit is written, put it outside the package
as an operator artifact and keep the store under the user's own
`XDG_DATA_HOME`; do not claim the packaged sandbox applies to it.

## Reverse-proxy-facing exit surface

The exit node is the side that faces a reverse proxy. Its HTTP surface is
`ServeHTTP` in `estige/main.go` and `serveTunnel` in `estige/tunnelserver.go`:

- The listener binds `:PORT` (`PORT` bare port, default 8080) on all
  interfaces; `PORT_CLOUDFLARE` is an optional second listener for a
  body-capped edge. There is no localhost-only trust branch.
- Only the exact path `/vpn` enters the tunnel handler. Every other path,
  including probes, garbage and old reverse-proxy routes, answers the same
  plain-text `404 page not found` (`writeFunnel404`); the response body and
  headers do not distinguish tunnel presence (d073 VPN-R34, d108).
- Every `/vpn` request must pass `validateRelayAdmission` before carrier
  handling. In the v7 tree this means a canonical `E-Key` id naming a pinned
  certificate, an `E-Relay-Auth` proof over the pinned key for that name, and
  the matching token/key algorithm (`v2` Ed25519 or `v3` ML-DSA-65); a v5
  peer uses the retired `E-Pub` shape and is refused by the current v7 phase B
  anyway (d236, d284). Unknown, malformed, replayed or wrong-key requests get
  the camouflage 404.
- The exit does not trust the reverse proxy's source address, `X-Forwarded-*`
  headers, a Funnel header, or the request's localhost origin. The admission
  proof names the peer and pins the certificate; the certificate pool for the
  inner TLS handshake comes from the admitted peer's store row, not from a
  proxy header.
- Server limits are `ReadHeaderTimeout=30s`, `MaxHeaderBytes=16 KiB` (the
  generation's worst admission request is about 4.5 KB), and
  `IdleTimeout=5 minutes`. There is no write timeout or read-body timeout, by
  design for streaming tunnels. Every POST carrier enables full duplex so an
  early refusal/response does not deadlock against an open request body.
- After admission, `wrapChannel` runs the inner TLS 1.3 session with the
  peer's pinned certificate, `SessionTicketsDisabled`, and the pinned
  `X25519MLKEM768` group. The reverse proxy sees the outer HTTP metadata
  (`/vpn`, key id, proof envelope, timing, sizes) but not the tunneled
  CONNECT target or payload; the payload is inside the mutually authenticated
  inner TLS session. A proxy that strips `E-Key`/`E-*-Auth`, buffers the body,
  rewrites headers or drops the connection causes a fail-closed 404 or
  handshake/session failure, not an impersonation.

### Can malicious localhost traffic break the exit?

**Confidentiality/integrity: no admission bypass.** A local process that can
reach `127.0.0.1:PORT` or the host's other addresses gets the same treatment
as a public request: exact-path dispatch and mutual proof admission. Without
the pinned private key and a matching proof it cannot open a tunnel, and it
cannot ask the exit to reach a target. A local process that can read
`prv/<principal>.der` or the store directory is the service identity and is
outside the protocol boundary; the OS/user isolation from the systemd unit is
the control that protects that file.

**Availability: not hardened against local DoS.** The exit has no global rate
limit or authentication gate before request parsing and proof verification;
unauthenticated traffic can spend CPU on admission parsing/verification and
fill the access log. The `seen_hosts` hint has a 32-events-per-minute budget
(d236), but ordinary request logging and socket work remain. Malicious
localhost traffic can therefore deny service or flood the journal; that is a
host/OS availability problem (firewall, systemd limits/journald burst limits),
not a protocol identity breach. The 16 KiB header cap and 30s header timeout
bound one request's allocation and slowloris window, not request volume.

**Auth on the exit side.** estige already has mutual cryptographic admission
and inner mTLS; adding SSO/PIN/password or an operator header at the reverse
proxy is not an identity boundary for estige. Browser auth breaks the
non-browser relay and the camouflage 404; header auth is not spoken by the
relay and would have to be injected by a fronting layer (and the proxy itself
is an untrusted carrier). A front edge can use access restrictions or a shared
header as an extra probe/DoS filter, but estige's proof remains the authority,
and the reverse proxy cannot be trusted to attest the peer.

## Loopback relay surface

The relay node (`relayNode`) is the local proxy side. Its listeners are
structurally loopback-only via `requireLoopback` (d073 VPN-R23): HTTP proxy
`127.0.0.1:3128`, SOCKS5 `127.0.0.1:1080`, optional `-L` forwards, and the
loopback `/healthz`. `estige proxy-env` exports the loopback HTTP/SOCKS
spellings to the child process.

- **HTTP CONNECT / cleartext forward.** `ServeHTTP` accepts `CONNECT`, an
  absolute-form `http://` or `ws://` request, and `GET /healthz`; everything
  else answers 405. `handleConnect` parses `host:port`, refuses the relay's
  guaranteed-bogon names/addresses, and then opens a tunnel. `handleForward`
  rewrites an absolute-form cleartext request and sends one tunneled HTTP
  exchange with `Connection: close`; `https://` and `wss://` absolute-form
  remain on the blind CONNECT path (no TLS termination, d103).
- **SOCKS5.** `handleSOCKS` implements a no-auth RFC 1928 greeting, CONNECT
  only, domain and IP address types. The comment at the handler is explicit:
  the listener is loopback-only, so a credential check there would be theater.
- **Target gate.** `localTargetRefusal` refuses `localhost`, the
  `.localhost` TLD, the `/etc/hosts` localhost family, and guaranteed-bogon
  addresses before any lookup or tunnel (d163). The exit applies the same
  policy plus resolve-once-and-pin dialing (`dialValidated`, VPN-R36) and the
  operator egress table (`egress.go`).
- **No local authentication.** There is no `Proxy-Authorization` check, no
  per-user identity, and no handshake credential on the loopback listeners.
  The relay's own tunnel to the exit is authenticated with the pinned
  certificate/proof; the local client is not.

### Can it survive malicious localhost traffic?

The relay is intentionally unauthenticated and assumes the local host is the
trusted side. A malicious local process that can reach the loopback listeners
can therefore use the relay as a tunnel client: open CONNECT/SOCKS5 tunnels
to any target the exit's egress policy allows, and consume the relay's dial
budget (6 live sessions, 15 ms pacing; d270) or logs. The local target gate
stops pivots to the relay host's own loopback/guaranteed-bogon space, and the
exit refuses the same names/addresses, but it does not stop a local client
from reaching other allowed destinations.

The default exit egress posture is deliberately not deny-all (d242):
`defaultDenyCidrs` is empty, default ports are `80` and `443`, and only
guaranteed-bogon space is always refused. Private RFC1918, link-local and
cloud metadata addresses are reachable unless the operator adds them to
`exit.json`'s `egress.denyCidrs` (or a relay row's narrower table). A hostile
local process using the relay can therefore reach `169.254.169.254:80` or
private services by default; the operator must reserve metadata/private
ranges for a real boundary. The relay's `-L` forwards also accept any local
client that reaches their loopback bind.

So the relay survives malicious localhost traffic **only within its stated
trust model**: it refuses loopback/guaranteed-bogon targets and the exit
enforces the egress table, but it does not isolate untrusted local users or
untrusted same-uid workloads. A container or sandbox workload does not share
the host loopback netns, so the relay is unreachable from it by construction;
do not map host loopback into that workload (d127, d135). On a multi-user or
untrusted-local-process host, use its own network namespace/uid or firewall
so the listener is not shared, and narrow exit egress to the destinations the
host actually needs.

### Would auth help, or is it untrustworthy everywhere?

Auth on the loopback relay is **not a boundary for same-uid local
processes**. A token delivered through `HTTP_PROXY`/`ALL_PROXY` userinfo, an
environment variable, or a file readable by the client user is readable by
that same user's other processes, `/proc/<pid>/environ`, and any child that
receives the proxy environment. The client that is supposed to be
authenticated is the untrusted party in a prompt-injected or compromised
workload, so handing it the secret makes the check theater; d135 makes the
same point for a container-facing proxy and calls the credential "scoping and
attribution, never the boundary." It can add a small obstacle against a
different local user who can reach loopback but cannot read the token, and it
can make logs attributable, but it does not stop a local process that already
shares the uid or a proxy environment. If a real boundary is needed, use
network namespace/uid isolation, firewall rules, and per-principal exit
egress; or put a credential-checking broker such as agent-vault in front and
treat its token as scoping/attribution backed by the network rule, as d135
describes.

The same conclusion applies in reverse on the exit side: reverse-proxy auth
is not estige's identity boundary and cannot be trusted end to end because
the proxy terminates it outside the pinned proof and inner TLS. It can filter
probes or satisfy a provider policy, but estige must still verify every
admission proof itself, as it does. Localhost traffic from the proxy is
therefore not trusted by location; authentication is only meaningful where
the credential is kept from the party being checked and the listener crosses
a real network/user boundary.

## Verification status

- Unit files, hardening directives, `requireLoopback`, `handleConnect`,
  `handleSOCKS`, `localTargetRefusal`, `egress.go`, `ServeHTTP`,
  `writeFunnel404`, and admission/channel checks were read in the current
  tree.
- No live hostile-local-process test, multi-user host test, or
  `systemd-analyze security` score was executed here. A follow-up on a host
  should run `systemd-analyze security estige.service estige-relay.service`
  for the rootful units and a two-uid loopback test with the store permissions
  and a denied-metadata egress table.
