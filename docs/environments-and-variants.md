---
id: environments
type: architecture-design
status: draft
title: "Deployment environments and variants"
parent: architecture
references: ["architecture", "llm-local-inference", "coding-agent"]
tags: ["environments", "matrix"]
---

# Deployment environments and variants

This repo targets several distinct deployment environments. Environments arrive
with different capabilities (GPU or none, container runtime or none, cloud
access or not) and the tree adapts along those functional lines:

- **LLM serving** is split along its two concerns: local GGUF inference is
  ONE llama-swap dir, `llm-local-inference/` — live again per docs/d238
  (generation emits only the
  `config.d/` layers the current host can use — local inference wherever a
  GPU + podman exist (d249); there is no peers-only llama-swap mode),
  and cloud-provider relay is `estige/` — the SSL-VPN tunnel family
  (one binary, two roles — exit node and relay node, docs/d073/d077/d088),
  deployed as a package on every host that can reach the cloud (docs/d120).
- **LLM usage** (the coding agent) lives under `coding-agent/`
- **docs** live here, under `docs/`

> **Direction (docs/d108, docs/d238).** The local llama-swap farm is live work
> again: it is the operator's GPU host, served as the `llama-swap` provider. The
> allowlist relay (legacy reverse-proxy shape) is **gone** — it
> was deprecated as insecure and has been deleted, allowlist and generator
> included; the SSL-VPN tunnel transports replace it. A host still serving
> the old shapes below is running a deployment that predates this tree.

We avoid the old ambiguous "provider" naming in favour of these functional
names.

## Environments

| Name                     | Sandbox / runtime                     | Cloud access | Serving dir(s)                                                    | Usage dir                       |
| ------------------------ | ------------------------------------- | ------------ | ----------------------------------------------------------------- | ------------------------------- |
| **local-inference-host** | rootless podman, SELinux enforced     | direct       | `llm-local-inference/` (local layer) + `estige/` (tunnel service) | `coding-agent/`                 |
| **termux**               | rootless termux, restrictive SELinux, | direct (if   | `estige/` (deb, exit-node service)                                | `coding-agent/`                 |
|                          | non-standard file paths               | any)         |                                                                   |                                 |
| **small-cloud-vm**       | rootless podman or docker             | relay only   | `estige/` (rpm, relay service)                                    | `coding-agent/` (static config) |

**Fedora Atomic hosts** are an OS family rather than a role: the Bazzite
deck/desk host is an Atomic host that also serves as `local-inference-host`, and
each further Atomic node joins the family. Workload isolation there is a
dedicated user profile per workload class rather than a container mount
manifest ([androidfied-bazzite](../androidfied-bazzite/README.md), d252); a host
that is not Atomic gets no profiles, because the design leans on immutable
`/usr`, enforcing SELinux and automatic subuid allocation.

### local-inference-host (full, default)

GPU host (local inference only) — two serving processes, one concern each:

- `llm-local-inference/` — generation (`80-generate-config.mjs`, docs/d254) detects the
  podman + GPU devices and emits the local GGUF layer
  (`10-local-llm-inference.yaml`; snapshot paths baked at generation, docs/d029);
  `run.py` launches the `unified-vulkan` image with GPU
  passthrough + the HF cache on LAN port **9292** (container 8080).
  llama-swap serves the LOCAL catalog and nothing else.
- `estige/` — the SSL-VPN tunnel node (this folder's own `build.mjs`, installed
  as a service or run directly; docs/d120, LAN **8080**, host networking): the tunnel transports (h2-post-unbounded, WebSocket,
  h2-post-windowed; docs/d073/d077/d105, and d241 for the h1.1 floor's
  retirement) under the single reserved path `/vpn`.
  This is the world-visible port — the tailscale funnel serves the
  `<funnel-id>` route to it — and every other path answers the funnel's
  plain 404: the allowlist `/<upstream-host>/<path>` router that shared it
  is deleted (docs/d108), so there is no provider route left to reach.

**Port model (all hosts):** ONE front. The tailscale funnel serves the
whole `<uuid>` route to estige on host port **8080** (normal
https port on the wire); behind it sits the tunnel namespace `/vpn` and
nothing else — the host-allowlist route map is deleted (docs/d108), so the
funnel is not a cloud-provider front for external clients.
llama-swap holds
LAN **9292**. The legacy local-inference port **18080** is **deprecated**
with the two-instance squash — nothing listens on it.

The coding agent (`coding-agent/`) uses local models via the llama-swap face
and cloud providers at their canonical fact-table upstreams, reached through the
host's network (its own HTTP(S) proxy env where one exists, docs/d074).

### termux (funnel-only serving)

Hostname `<serial>.sn.mynetname.net` (a Synology/`mynetname` DDNS name — put your
own here). SoC: **EN7562CT** (ARM32v5, 512 MB RAM, 128 MB flash). Resource-constrained host (a phone/router under Termux). It **cannot run the
`llm-local-inference` llama-swap container** at all — Termux has no usable
podman/docker for this — and local llama.cpp inference is impossible anyway.
So there is no llama-swap here at all: the host serves the tunnel only, via a
**native termux build of estige** (compiled for the device).

- `./estige/build.mjs estige-packages` (the folder's own build entry) writes the Termux
  `.deb`, whose payload cross-compiles with the android preset from the
  folder's own `lib/go-build.mjs` (`CGO_ENABLED=0 GOOS=android GOARCH=arm64` —
  so the Android resolver is used instead of the missing `/etc/resolv.conf`;
  docs/d120). `dpkg -i` + `sv-enable estige` is the whole install, and the
  runit service execs the binary against `${PORT:-8080}` (the only bind
  spelling, docs/d110) — no podman/docker, no GPU detection, no image pull, no
  generation step, no shell launcher (docs/d120).
- The service serves the tunnel; there is no allowlist to generate any more
  (docs/d108 — `estige generate` and the shared provider fact table's
  allowlist role are gone). Neither node injects keys; clients keep the
  provider keys themselves.
  See [termux-serving.md](termux-serving.md) for the map of where the
  termux serving documentation lives.

### wsl2 (nonfree-world, funnel-only usage)

No fixed hostname (dynamic). Kernel: `6.18.33.2-microsoft-standard-WSL2`. WSL2 under rootful docker with **no direct cloud access**, so the coding agent
only ever talks through the funnel. `coding-agent/` covers this the way it
covers every host: the per-run generator installs pi's `models.json` and the
opencode overlay into the host dirs (docs/d278), a static pi `settings.json`
carries the operator default (docs/d036), and the `pi-*-provider` extensions
register the cloud providers at their canonical fact-table upstreams
(docs/d070/d108) with key env references pi resolves from the env at request
time.

- **Environment** — `TLALOCAYOTL_API_KEY` (the local farm row's own key) and
  the per-provider keys (`OPENROUTER_API_KEY`, `OPENCODE_API_KEY`,
  `CLINE_API_KEY`, `HYPER_API_KEY`, `GEMINI_API_KEY`, …), exported into the
  process environment (Infisical via ./vault/environment.sh, or exported by hand).
  No `.env` file is read anywhere in the repo, and the retired peer/proxy
  names (`PEER_BASE_URL(S)`, `REVERSE_PROXY_BASE_URLS`) are dead env
  (docs/d071/d108).
- **Serving** (`estige/`): the tunnel node
  (`./estige/build.mjs` — each folder builds itself, docs/d113 — then its
  installed service; docs/d120), as on the other non-GPU hosts.

`coding-agent/`'s node workload runtime (the shell copy left with
`llm-local-inference/run.py`, d170) makes this work on both local-inference-host-style podman and
small-cloud-vm-style docker through the same `workload_*` description: `workload_user` emits
`--userns=keep-id --user uid:gid` (plus `--group-add keep-groups`) on rootless
podman, and just `--user uid:gid` on rootful docker; SELinux relabeling is
automatic (`:z,U` on podman, `:z` on docker) with no per-script flags.

### small-cloud-vm (small cloud VM, funnel-only serving)

The host only
relays cloud providers. The relay is estige — one Go binary, ~13 MB
RSS, no model routing and no secrets, installed as a service from the `.rpm`
(docs/d120), so the 1 GB budget is not a constraint.

- **Serving** (`estige/`): just `./estige/build.mjs` and the installed
  `estige.service` (no generate step — estige has no generator since
  docs/d108) — the exit
  node serves the tunnel namespace on LAN
  `${PORT:-8080}` (host-network container or native binary; one port, one knob,
  docs/d110). The allowlist route table it used to generate is gone with the
  reverse proxy (docs/d108).
- **Usage** (`coding-agent/`): static provider config; there are no
  path-routes to point at any more (docs/d108).
- **Keys**: the proxy injects nothing — clients carry the provider keys
  (`OPENROUTER_API_KEY`, `OPENCODE_API_KEY`, `CLINE_API_KEY`,
  `HYPER_API_KEY`, `GEMINI_API_KEY`, …) themselves, from Infisical via
  ./vault/environment.sh.

This is the relay-only deployment documented as a first-class environment —
the realistic option for hosts that can't afford the `unified-vulkan` image
or the local GPU/VRAM (local-inference generation simply fails there — there
is no peers-only llama-swap mode anymore).

> Note: `local-inference-host`, `termux`, and `small-cloud-vm` are **static**
> reference hosts with known hostnames and hardware. `wsl2` is **dynamic** —
> it has no fixed hostname and is instantiated ad-hoc.
>
> The previous MikroTik **arm5** (e50ug / RouterOS 7) variant has been
> retired — its environment row, runner, deploy scripts, and tailscale helper
> live only in the archive.

## Shared support file

`<unit>/lib/workload-runtime.mjs` (one hand copy per unit, docs/d113 — carried by
`coding-agent/` alone, docs/d119) is a **description-driven workload runner**: run
scripts declare _what_ they need and the tool renders _how_ for the active
backend — rootless podman or rootful docker — It is
the single place that detects the backend and computes `SCRIPT_DIR`
(the only "where do I live" logic), so run scripts never re-detect podman/docker
or guess their own paths inline. The shell implementation and its two remaining
consumers retired with the runner moves (docs/d120, d170): the node copy is the
whole API. PRoot was removed as a backend (see
[container-tooling.md](container-tooling.md)); a qemu/libvirt VM backend is
assessed in [d020-libvirt-qemu-sandbox.md](d020-libvirt-qemu-sandbox.md).

See [container-tooling.md](container-tooling.md) for the full `workload_*` API.

## Image / mode per instance

There is ONE llama-swap serving folder (`llm-local-inference/`) with ONE
mode: the local GGUF layer. A host without podman + GPU
cannot serve llama-swap at all — `80-generate-config.mjs` renders nothing there
and the launcher exits rather than guessing (docs/d060, d249) — and egress, when
the host needs a tunnel for it, runs estige's packaged service (docs/d108; the
`run.sh`, `vpn-exit.sh` and `vpn-relay.sh` names retired with docs/d095 and
`docs/d120`):

- llama-swap: `ghcr.io/mostlygeek/llama-swap:unified-vulkan` (local
  llama.cpp needs the GPU/Vulkan runtime), GPU devices passed through, HF
  cache tree mounted, LAN **9292** (container 8080).
- estige: one Go binary, deployed as a package + service (docs/d120) —
  containerized with host networking or direct on the host, for example, the termux
  cross-build — LAN **8080**, no secrets mounted: the funnel front holds the
  operator's tunnel keys, provider keys stay with the clients.

llama-swap is launched with `-config-dir <dir>/config.d`; the termux
path has no container and no llama-swap at all — it runs estige's installed
service (docs/d120).
