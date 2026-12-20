---
id: goal
type: goal-and-requirements
status: draft
title: "agentcontainer — requirements (BRD): personal multi-host LLM serving + coding-agent fleet"
tags: ["[root]", "brd", "requirements"]
---

## Goal

Serve LLMs on the owner's own fleet of hosts through **one llama-swap
instance per host**, and configure the pi coding-agent to consume that
catalog — a single-user infrastructure setup, not a product. _(User-confirmed;
local serving paused under docs/d108 and live again under docs/d238, so the goal
this paragraph states is the one the tree is building.)_

The same tree adapts to every host without forking per-host copies.
Generation is capability-driven on ONE axis: **can the host run LLM
inference itself?** — if not, it consumes inference served elsewhere in the
fleet. The second axis this goal originally named — **can the host reach
cloud LLM APIs directly?** — does not change generated config: the host's
own proxy environment decides where a request goes (`NODE_USE_ENV_PROXY=1`
plus `HTTP(S)_PROXY`, docs/d074), and on a restricted network that proxy is
the estige tunnel's loopback endpoint (docs/d108, docs/d188). The alternative
this paragraph once left under study — a TLS-level VPN — is the deployed
answer. The consequence is visible in code: capability detection serves
generation only for local inference (`llm-local-inference/80-generate-config.py`), with no
cloud-reachability probe in the generation path (docs/d072).

## Stakeholders & context

- **Operator**: a single person who owns every host and every key. No
  accounts, no tenants, no trust boundaries between the hosts beyond what the
  sandbox runtimes enforce.
- **The host matrix** (which host gets which capability) is systems-reference
  material, not a requirement: see
  [environments-and-variants.md](environments-and-variants.md).
- **How each requirement was implemented** is decided per-change in the
  decision log (`docs/d0XX-*.md`) and explained by the systems
  reference ([architecture.md](architecture.md)) and per-module design docs.

## Scope

- **Serving** — `llm-local-inference/` (live again per docs/d238; see
  `llm-local-inference`): local llama.cpp
  GGUF inference where the host can do it, cloud providers everywhere else
  (the host's proxy env decides the path; see the goal paragraph above),
  published on LAN :9292 and reachable from outside the host through its own
  tsnet `tailscale serve` hostname (FR-S3). Port 8080 belongs to estige's
  tunnel, which fronts nothing else (docs/d108).
- **Usage** — `coding-agent/` (see `coding-agent`): the pi coding-agent's
  container image, the per-run generated `models.json` and opencode overlay
  installed to the host dirs (never committed — docs/d278), static settings,
  and credential handling.
- **Per-unit infrastructure** — each folder's own `lib/` (see `workload-api`):
  backend-agnostic workload runner, structured logging, the provider/model
  fact tables, pruned to what that folder serves (docs/d113).
- **Cache tooling** — flat inside `llm-local-inference/` (see
  `llm-local-inference-cache`): provision and audit the HuggingFace cache that
  local inference serves from (folded in by docs/d113).
- **Docs & decision records** — `docs/` (typed per
  `docs/spec-graph-standard.md`: goal-and-requirements / architecture-design /
  module-design / submodule-design / task-spec, plus the `d0XX` decision log
  and archived research).

**Delivered (docs/d187, docs/d188):** the SSL-VPN tunnel family in
`estige/` is the whole serving edge — the allowlist relay and the
authenticated relay are deleted (docs/d108). [d188](d188-tunnel-contract.md)
is the requirements register (end-to-end TLS with no MITM, guarantee-first
egress, the loopback client); [d077](d077-ssl-vpn-transport-ladder.md) owns
the transport carriers (h2-post-unbounded, WebSocket, h2-post-windowed) and
[d187](d187-tunnel-family-complete-arms-by-default.md) the arming and the
offer (the whole ladder, chosen per dial; the store is the arm signal,
docs/d236/d085/d093). The tunnel's operator credential is the mutual
`e-relay-auth`/`e-exit-auth` proof pair plus an inner TLS channel (docs/d104, d131-d133, d169,
d236) over the bounded principal set of
[d078](d078-ssl-vpn-operator-keys.md) (the NFR-5 exception). The h1.1 windowed
floor retired with [d241](d241-estige-v5-carrier-coverage.md). FR-E1 is
the one BRD row about the tunnel credential itself; the fuller requirements
(`VPN-R*`) live in [d188](d188-tunnel-contract.md).

## Functional requirements

> **Direction changed, twice (docs/d108, amended by docs/d238).** FR-S1–FR-S4 (the
> llama-swap serving path) were paused by d108 and are live work again under
> d238: the operator's GPU host is the fleet's only inference host, served as the
> `llama-swap` provider and bound by `pi-tlalocayotl-provider`. FR-S5's
> reverse-proxy mode (legacy allowlist relay) and FR-U2's route substitution are
> **gone**: a TLS-terminating edge sees plaintext provider keys, so the allowlist
> relay and the client-side route form were removed outright — generators emit
> canonical upstream URLs only, and the SSL-VPN tunnel transports replace the
> mode. FR-U4's env allowlist remains for the coding-agent. The requirement text
> below is unchanged, so the record of what was required stays readable; the
> implementation status is d108's and d238's.

### Serving — `llm-local-inference/`

- **FR-S1** — Each host that can serve models locally runs exactly ONE
  llama-swap instance serving LOCAL GGUF models; a host without that
  capability gets no llama-swap at all — serving is never delegated to
  another host's instance.
- **FR-S2** — Local inference config is capability-gated: generated only where
  podman AND GPU devices are detected (d249: the serving flow is podman-only),
  and generation fails hard elsewhere.
- **FR-S3** — The instance is published on LAN :9292 (upstream llama-swap's own
  example port, docs/d224) and reachable from outside the host only through its
  tsnet `tailscale serve` hostname, which maps onto that port (a tailnet-only
  endpoint; the allowlist row that fronted it is deleted, docs/d108).
  Port 8080 belongs to estige. Backend ports are internal: llama-swap assigns
  each llama-server its port (`startPort` plus the `${PORT}` macro), so
  llama.cpp's own default (9931) is never part of this surface. The credential
  is the tlalocayotl provider row's own TLALOCAYOTL_API_KEY — one provider's
  key, not a fleet-wide secret.
- **FR-S4** — Model provisioning (downloading GGUFs) is cache tooling's job,
  never the serving module's: serving reads the HF cache read-only; a cache
  miss at generation time is an error, not a download.
- **FR-S5** — Cloud/remote provider relaying is a separate module
  (`estige/`): path-prefix routing over the FULL provider catalog
  (pi-ai ∪ models.dev ∪ catwalk, priority in that order — docs/d038),
  byte-faithful passthrough (headers, streaming, upstream errors as-is), no
  credential handling, uniform non-distinctive 404s on unknown prefixes,
  RFC 9457 problem details only for failures inside the proxy. _Host
  allowlist routing (docs/d047 — by decision the only HOST-policy transport,
  docs/d080): `/<host>/<path>` → scheme://host root, the client carries
  the upstream base path, ~36 owner-set hosts, deny-by-absence for
  everything else; the tunnel/forward-proxy surfaces carry egress policy
  instead (docs/d080)._

### Usage — `coding-agent/`

- **FR-U1** — The pi coding-agent runs in a pre-built container image that
  provides pi, opencode, and Thinkrail, configured by committed
  static inputs (`settings.json`, `config.toml`, `Containerfile`).
- **FR-U2** — Model/provider configuration is GENERATED, layered
  (`model-*.json` overlays merged lexically per-provider), and capability
  gated on local inference: generation emits what the host can serve itself,
  and every other provider routes through the fleet's relay (proxy-only,
  docs/d063) — a failed generation fails closed rather than falling back to a
  committed artifact (docs/d070's `SKIP_GEN` retirement).
- **FR-U3** — Scoped models: the agent uses pi's own model catalog; generators
  emit provider overrides (base URLs, key refs), never client-side model
  catalogs.

  _Deprecated: the `enabledModels` setting._ No coding-agent tooling is
  expected to set it — not the generators, not the launcher, not a committed
  `settings.json`. The requirement that survives is the second half of FR-U3
  (generators emit overrides only); how an operator scopes their own model
  list, if they choose to, is operator state in their own settings file and
  nobody's contract. `settings.json` as committed carries no such key,
  which is correct, not an omission.

- **FR-U4** — Credentials: vault secrets are loaded ONCE on the host (the
  explicit `./vault/environment.sh` chain) and forwarded into sandboxes through a
  declared `workload_env` allowlist; nothing inside a sandbox touches the
  vault, and the host login state is never staged into it.
- **FR-U5** — Generated runtime config (`~/.pi/agent` settings/models.json,
  opencode.json) is ephemeral and overwritten by design on every generation:
  no merge logic, no preservation contract; pi re-persists its runtime fields.
  **`mcp.json` is the deliberate, documented exception**: the agent dir is
  shared with the host pi and an operator's MCP servers exist nowhere else,
  so committed entries are defaults merged UNDER what is already there
  (docs/d061; flagged as intentional, docs/d072).
  _(Operator-confirmed.)_
- **FR-U6** — Runners never build or generate: `run.mjs` mounts the
  generator-installed config (`PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`,
  docs/d054); a stale or missing artifact is a loud failure pointing at the
  generator, never an implicit regeneration (docs/d232 — the launcher gates no
  harness config at all, docs/d227).

### Edge — `estige/`

- **FR-E1** — The tunnel's operator credential is **mutual**: each direction is
  signed by its own principal's Ed25519 private key, the verifier holds only
  public keys, and no shared secret exists — so neither end can mint the other's
  direction, and a verifier cannot impersonate the peer it authenticates
  (docs/d104). Key material lives in a role-scoped store on the host that holds
  it (0700, PKCS#8 DER, never in env, never in git, never through the vault
  chain step) with public keys embedded in the pairing helpers, and freshness is
  a single-use nonce, both ends consuming what they verify — no clock anywhere in
  the auth path (docs/d131, docs/d132). Failures are indistinguishable from the
  allowlist relay's camouflage 404, and every configuration ambiguity refuses at
  boot rather than guessing (VPN-R26/R33/R34). The transport requirements
  themselves live in [d188](d188-tunnel-contract.md) (`VPN-R*`), superseding
  d073's register; the mechanics are d077's, the auth d104/d131-d133, and d133
  owns operating it.

### Copy units and per-unit infrastructure

- **FR-L1** — A folder is the copy unit (docs/d113): every serving/usage
  folder carries its own `lib/` — a hand copy of the kernels it uses — plus its
  own build/generate entry (`build.mjs`/`generate.mjs`, or `build.py` in the Python-only `llm-local-inference` unit) where it has one, and tests colocated beside their subject as `*.test.mjs`, `*_test.py` or `*.test.sh` (docs/d297), so it can be copied out whole.
  There is no repo-level `lib/`. Copies are owned outright, not vendored: no
  sync step, no hash gate, no shared upstream. Reaching into a sibling unit is
  not allowed: a unit's tests exercise that unit and read only its own folder,
  and the repo-wide sweep exists to run them all, not to add its own.
- **FR-L2** — Secrets flow through ONE explicit chain step
  (`./vault/environment.sh <script>` at the repo root): `infisical run` fetches the
  vault and spawns the target with it as plain env (docs/d046); consumers read
  plain env and never load secrets themselves. No `.env` files, no in-script
  loaders, no fallbacks, no second loader.
- **FR-L3** — Fact-table copies are **pruned per consumer** (docs/d113): the
  cloud-provider table, the models.dev catalog, the catwalk cache and the GGUF
  model definitions exist only in folders that read them, carrying only the
  rows that folder serves. `coding-agent/lib/cloud-providers.mjs` is the full
  reference table; a `pi-*` extension carries **no** fact table at all (docs/d118)
  — it registers the host's own catalog and reads the vendor's listing at
  request time — and the serving units carry none. A fact edit is one edit per
  consumer (retiring docs/d024's one-edit law), and the rows stay
  byte-comparable (docs/d050) so divergence is visible in a diff.
- **FR-L4** — Toolchains are provisioned uniformly without a shared dependency:
  the interpreter runner (`node-run.sh`) is a single repo-root copy, each JS/TS
  subproject owns its `package.json` and `pnpm-lock.yaml` with pnpm dev tools
  and script gates (`lint`, `typecheck`, `test`), `docs/package.json` owns the
  documentation tools, and `dev-tools.sh` pins only residual host tools and
  language runners with roles (docs/d138, docs/d295, docs/d226). The go builder
  probe is per unit; `lint.sh` orchestrates the package scripts and the
  non-language gates, and `npm-run.sh`/`npm-tools.sh`/`check-types.sh` are
  retired.

### Documentation

- **FR-D1** — Every doc carries exactly one type from the spec-graph
  standard (`docs/spec-graph-standard.md`: goal-and-requirements /
  architecture-design / module-design / submodule-design / task-spec) and one
  lifecycle status (`draft` / `active` / `stale` / `done` / `deprecated`);
  discovery is the frontmatter, and `README.md` states the type patterns and a
  reading path without enumerating documents (docs/d042, AGENTS.md).
- **FR-D2** — Decision records (`docs/d0XX-*.md`) are history, not
  immutable: a record is never rewritten wholesale to change what was decided
  or why (supersession points forward via a newer record), but mechanical
  upkeep that keeps it honest — a path rename, a census count, the file list
  of the refactor that record itself describes — may be edited in place so it
  never lies about the tree (docs/d072).

## Non-functional requirements

- **NFR-1** — Idempotent generation: same inputs → same outputs; generated
  live config is overwrite-by-design (FR-U5), and build idempotence comes
  from caches, not presence-skips (docs/d041).
- **NFR-2** — Loud failures over silent fallbacks: missing artifacts, stale
  paths, a failing vault, and unreachable upstreams surface as errors at the
  step that owns them. (A successful-but-EMPTY vault is the one deliberate
  exception — the chain does not detect it, docs/d046; consumers'
  tolerate-missing-keys contract covers it downstream.)
- **NFR-3** — Offline where possible: generation that needs no network
  (local serving, the proxy routing table) must work without one.
- **NFR-4** — Self-contained units: every serving/usage folder is copyable to
  a host on its own (FR-L1) — including a `git filter-repo` extraction into
  its own repository (docs/d082) — and each builds and generates itself;
  retired variants are removed from the worktree, recorded only in docs.
- **NFR-5** — Single-user economy: no rate limiting, tenancy, or hardening
  beyond what the underlying tools ship (see Non-goals).
- **NFR-6** — Design priorities hold of every change: untangled flows, local
  placement, direct code, maintainable and observable shapes, few vetted
  dependencies, terse text (statements and rationale:
  [design-priorities](design-priorities.md)).

## Non-goals

- Not a product or multi-user platform: no account model, no tenant isolation,
  no rate-limiting beyond what llama-swap ships.
- No client-side free-tier catalog scraping: the agent uses pi's own model
  catalog (see `coding-agent`).
- PRoot is not a supported backend; Termux serves natively (see
  `docs/container-tooling.md`). A qemu/libvirt backend is assessed but not
  implemented (`docs/d020-libvirt-qemu-sandbox.md`).
