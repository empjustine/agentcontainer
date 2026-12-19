---
id: architecture
type: architecture-design
status: active
title: "Architecture: self-contained runners + base config generators"
parent: goal
tags: ["topology", "standalone-rule", "generators"]
---

# Architecture: self-contained runners + base config generators

This repo is a set of small, self-contained mini-projects. Each lives in its
own folder and must be copyable onto a host in isolation. This page documents
the split and the one rule that lets some folders reuse others.

## Functional split

| Side        | Responsibility                                                                                                                                                                        | Instance                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **serving** | run llama-swap (`llm-local-inference*`, LOCAL GGUF only; live again per d238) and estige (`estige/`, SSL-VPN tunnel family only — the reverse proxy is deleted, d108; docs/d188/d077) | `llm-local-inference/` (local layer, capability-gated) + `estige/` (exit node + relay node) |
| **usage**   | run the pi coding-agent (`coding-agent*`)                                                                                                                                             | `coding-agent/`                                                                             |

The serving side is split by concern: llama-swap
(`llm-local-inference/`) is a **single local-GGUF instance** on GPU-capable
container hosts — there is no peers-only llama-swap mode — while estige is the
tunnel node in both roles (exit and relay), deployable wherever its endpoint is
reachable (docs/d108, docs/d188). A provider request does not pass through it:
the host's own proxy environment decides egress (docs/d074), and that proxy is
the tunnel's loopback endpoint on a restricted network.

The old fixed-purpose split (`openai-completions-gfx1030/` +
`openai-completions-peer/`) and the `coding-agent-peer/` usage variant were
retired — the capability-gated generation pattern (pioneered by
`coding-agent/`) made the variant folders redundant.

Direction (docs/d108, amended by docs/d238): the local llama-swap farm is live
work again — it is the operator's only GPU inference host, served as the
`llama-swap` provider and bound by `pi-tlalocayotl-provider` — while the
allowlist relay (legacy reverse-proxy shape) stays **deleted**
— it was deprecated as insecure (a TLS-terminating edge sees plaintext provider
keys) and the shape dragged route-rewriting generator machinery behind it. The
tunnel transports are the only serving shape left; the prose above that
describes an allowlist route is history, kept because the records it points at
keep their verdicts.

## Standalone rule (copy units)

Every serving/usage folder is **self-contained**, and the
copy unit is the folder **alone** (docs/d113): each unit carries its own `lib/` — a hand
copy of the kernels it actually uses — plus its own `build.mjs`/`generate.mjs`
and its own `tests/`. The `pi-*` extension family carries no `lib/` at all
(docs/d118): their kernels are folder-root modules imported statically by the
folder's own files, because an extension is loaded by the pi host rather than
bootstrapped by a shell script. Nothing one level up is implied by a folder, so
`estige/` can be copied out whole when it becomes its own repository
(docs/d082) and `git filter-repo` carries everything it needs.

**Ownership, not vendoring.** A copy is not a dependency with an upstream:
there is no sync step, no hash gate, no "update all copies" tool. The unit
that owns a copy may rename, prune, or retune it without touching its
siblings, and divergence between copies is ownership rather than drift
(docs/d113). **Pruning is the point**: `cloud-providers.mjs`/`.json` copies
carry only the rows that unit serves — `coding-agent/` holds the full table
because it is the reference vocabulary docs/d032 writes its checklist
against, each `pi-*` extension holds the one row it pins, and
`llm-local-inference/` and `estige/` carry none (neither serves a cloud
provider route; estige's allowlist edge is deleted, docs/d108).

The price is that a fact edit is **one edit per consumer**: docs/d024's
one-edit law is retired by docs/d113, and docs/d032's provider checklist gains
the step. The rows stay byte-comparable (same canonical serialization,
docs/d050), so divergence is visible in a diff.

Non-base folders must not reach into each other. Examples of what this rule
prohibits (and what was removed):

- `openai-completions-peer/` importing `modelArgs` from `local-llm/...` — the
  helper was inlined in its generator. The HF-cache tooling it came from
  lives flat inside `llm-local-inference/` (docs/d113), its only consumer.
- `openai-completions-arm5/build.sh` searching `openai-completions-peer/
  .env`and`openai-completions-gfx1030/.env`for keys (removed before the
  whole arm5/ MikroTik folder was retired) —
  each runner uses only its own`.env`.

- `llm-local-inference/` is the **local GGUF serving instance** (local
  inference only): it owns the local-llm generator — the whole
  generator (former `gen-lib.mjs`, `generate-general.yaml.mjs`,
  `generate-local-llm-models.yaml.mjs`, docs/d041) is two numbered entries: `30-curate.py`
  writes the download plan from its own `07-model-entries.json` (the numbered
  surface at the unit root, d254) and the committed `lib/hf-manifests/` (the
  param-count/quant-display source, d170), and `80-generate-config.py` renders
  `config.d/00-general.yaml` + `config.d/10-local-llm-inference.yaml` from it —
  emitted only on GPU-capable container hosts, snapshot paths baked at generation
  (`docs/d029` option B) — plus `03-llama-swap-core.json`, `config.d/` and
  `run.py` (entered with `uv run`; d170 added the root wrapper,
  d226 retired it). Cloud/remote
  relaying is NOT here — it moved to `estige/`; the relay layer generators, Termux
  build/serve, and peers-only mode were removed with that handoff.
- `coding-agent/` is the **pi workload baseline generator**: it owns the
  `Containerfile`/`config.toml` image definition and the canonical
  `settings.json`. The `-cloud` and `-peer` runners that
  consumed that image and copied those artifacts are archived; their concerns are handled
  by layered generation inside `coding-agent/` itself.

Retired variant runners and scrapped tooling are **not kept in the worktree**:
they live only in the external archive (the github mirror). Docs record the
retirement and the decisions behind it, but never point at worktree paths that
don't exist.

## Each unit's own `lib/`, and what stays at the repo root

There is **no repo-level `lib/`** (docs/d113). Every kernel below exists as one
hand copy per unit that uses it — inside that unit's `lib/`, or at the folder
root where the unit is a pi extension (docs/d118).

The **interpreter runners are the one exception** (docs/d138): `node-run.sh`
and `npm-run.sh` sit at the repo root, one copy each, and they ARE the entry
point — `./node-run.sh <unit>/<entry>.mjs [args]`,
`./npm-run.sh <unit> <script>`, with no per-entry `.sh` shim in between. A
version pin is a single fact, so a copy per unit is a fork waiting to happen
(`estige/build.sh` had inlined the pin as a function before d138) — and a runner
is invoked, not imported, so no unit's _code_ depends on the root. What that
costs is stated where it belongs: a folder copied out of this tree ships its
code, not its way of being started.

- `workload-runtime.mjs` — the workload-api spec's implementation (contract
  in `docs/container-tooling.md`), carried by `coding-agent/` alone: a
  description in, a `container run` argv out, which is why that unit needs no
  `jq` on the host (docs/d119). The shell pair (`workload-runtime.sh` + its
  `workload-*.jq` filters) is gone: `estige/` retired its copy with the
  packaging change (docs/d120) and `llm-local-inference/` with the runner move
  to python (`run.py`, d170). Secrets are NOT part of it: loading is the
  explicit `./vault/environment.sh` chain (below). It was the one kernel with more
  than one consumer, so its copies were the ones most likely to diverge —
  deliberately (d113); one consumer is left.
- `log.sh` / `log.mjs` / `log.py` — the structured loggers (per language), one
  copy beside the files that call it. A `pi-*` folder carries no logger at all
  (docs/d118): the pi host owns the report surface, and the extension's only
  output is the error it returns or notifies, so the copy was the one thing in
  the folder with no caller.
- `node-run.sh` — the pinned-node runner, at the repo root, invoked as a
  command (docs/d138): `./node-run.sh ./coding-agent/run.mjs <args>`,
  system node on Termux and `mise exec node@24` elsewhere. It is a program
  rather than a sourced function, so `exec`, `flock` and non-shell callers all
  reach the same pin — and nothing has to stay resident to carry a status back.
  The two entries that keep a `.sh` of their own do so for `flock`
  (`git/maintain.sh`, `git/-forge-mirror.sh`), never for the interpreter.
- `go-build.mjs` — the go toolchain probe + android/host build-env presets
  (docs/d120): one probe (`go version` must actually EXECUTE — mise shims
  answer PATH lookups even with no version set) so a builder never guesses.
- `artifact.mjs` / `canonical-json.mjs` — the write choke point and the
  canonical serialization it applies (docs/d050). They travel together: an
  `artifact.mjs` copy without its `canonical-json.mjs` sibling cannot write.
  No `pi-*` folder carries either (docs/d118): an extension hands pi a model
  list at request time and commits nothing, so there is no artifact to write
  (docs/d190).
- `cloud-providers.mjs` — the cloud-provider fact table (id / label / key env /
  real base URL), pruned per unit as above (docs/d024, amended by d113). No
  `pi-*` folder carries the table: `coding-agent/lib/cloud-providers.mjs`
  is the reference copy, `pi-coding-agent-provider` bakes the six pi-native rows
  as literals (docs/d235), and a reading extension keeps only its own upstream's
  canonical URL in `sources.mjs` (docs/d118).
- `07-model-entries.json`, `hf-manifests/` — the vendored data tables,
  each in the unit that reads it: the GGUF footprint data and HF listings live
  in `llm-local-inference/lib/`, their only consumer
  (docs/d113). The models.dev catalog and the provider listings are
  NOT data tables in this sense: they are fetched per run and never
  committed (docs/d191), so `coding-agent/lib/` carries code only.
- **`git/` has one more layer than a copy unit needs** (docs/d121): its `lib/`
  is a _core library_ — beside this folder's hand copies of the kernels above,
  it holds the floor every `git/` entry runs on (`git-core.mjs`'s
  non-interactive `git`, `forge-remotes.mjs`'s tenant URL normalization) and
  the plumbing they share (`cli.mjs` argv tables + the report tail,
  `retry.mjs`'s backoff policy with an injected clock, `farm-lock.mjs`'s view
  of the mutation lock, `farm-posture.mjs`'s caps and scrubbed spawn). The
  same record left every top-level `.sh` in that folder an interpreter shim,
  and d138 deleted all but two of them: `git/maintain.sh` and
  `git/-forge-mirror.sh` remain because `farm-lock.sh` — `flock` in fd mode
  around the repo-root `node-run.sh`, holding the lock in the caller's own
  process — is behavior, not indirection.

What stays at the repo root is **not importable by any unit** — nothing a unit
imports lives up there — with the two runner exceptions above, which units
execute rather than import. The rest is operator files and the QA sweep.

- `node-run.sh`, `npm-run.sh`, `log.sh` — the runners every unit executes
  (docs/d138), and the sweep's own copy of the shell logger.
  `./npm-run.sh <unit> <script>` runs a unit's
  `package.json` script under the pinned node without ever putting `npm` on the
  path, which is how the `pi-*` family — whose folders ship no shell — is built
  and generated (docs/d118).

The secret chain is the one file that moved off this root: it
became the `vault/` unit (docs/d255), because it is the opposite of a root file
— every consumer runs it, and it is where a second acquisition path must be
able to appear. `vault/environment.sh` is THE environment loader: `infisical
run` fetches the vault and spawns the named script with it as plain env
(`./vault/environment.sh ./node-run.sh coding-agent/run.mjs`, docs/d046).
Consumers read plain env and never load secrets themselves; a failing vault is
fatal there via the CLI's own exit code, and exactly one loader per repo is the
invariant (docs/d113). `vault/provision-infisical.sh` builds the CLI where no
release binary exists (Termux), and `vault/build.mjs` is the unit's own build
entry — device provisioning stopped being a stage of somebody else's build.

- `npm-tools.sh` — the one install path for the npm-pinned JS gates
  (docs/d107): `npm ci --ignore-scripts` from `package-lock.json` when the
  lock changes. The same lock carries the Android Biome/oxc builds, so Termux
  and the container hosts run identical gate versions.
- `dev-tools.sh` — the dev-host half of that split (docs/d139): one pin table
  for the tools that are NOT npm packages (go, golangci-lint, shellcheck, jq,
  shfmt, oxfmt, ruff, uv, ty) and one acquisition path — `mise exec` on a host
  that has mise, the host's own binary on Termux/mise-less hosts, nothing
  installed anywhere else (`DEV_TOOLS_PROFILE=none`). `./dev-tools.sh` with no
  arguments is the one-command dev setup; the sweeps source it, so no gate names
  a way to obtain its tool. mise stays out of every RUNTIME path (docs/d051,
  d082): a root `mise.toml` is still not committed, and a harness-written one is
  gitignored.
- `lint.sh`, `check-types.sh`, `unit.sh`, `test.sh`, `vm-bench.sh` — the repo-wide
  QA sweep: QA is the maintainer's view _across_ units, so it lives outside all of
  them and no unit imports it. The two test runners split by job (docs/d279):
  `unit.sh` runs the cheap legs and stops at the first red test, `test.sh` runs
  every leg, keeps going, and prints one TAP stream with a point per test file. It owns **no test of its own** — every test sits
  in `<unit>/tests/` beside the code it exercises (docs/d113), including
  docs/d050's committed-manifest guard, which followed its manifests into
  `coding-agent/tests/` once d108 left it a single unit. `test.sh`'s globs
  (`*/tests/test_*.py`, `*/tests/*.test.mjs`, `*/tests/*.sh`) are the contract; a glob that matches
  nothing is skipped, not an error, because no unit has to ship a shell test
  (docs/d118 turned the last two into `*.test.mjs`, and docs/d121 left the
  repository with no shell test at all — the globs stay as the contract).
  Go suites are the ones the globs cannot see (in-package `*_test.go`), so
  `test.sh` runs each Go unit explicitly (estige, otel-flightrecorder), acquiring
  the pinned toolchain through `dev-tools.sh` and skipping loudly only where
  acquisition is unavailable (docs/d123, d139).
  `lint.sh` also carries the `spec graph` leg — `docs/spec-check.mjs` against
  `docs/spec-graph-standard.md` (docs/d140) — and the `documentation code` leg —
  `docs/code-check.mjs` against `docs/writing-style.md`'s "Code in documents"
  (docs/d272), which is the fence tags, `./` paths and relative links a document
  carries.
- `freshness.sh` — the sweep's one **network** gate (docs/d122). The offline
  gates cannot see a stale cache: it parses, its tests pass, and plain
  `generate` would rewrite it without complaint, so staleness was a
  review catch that caught nothing in practice. Each unit answers with its
  own contract through `./npm-run.sh` (the offline HF manifest audit for
  llm-local-inference); the `pi-*` extensions carry no generated data file —
  their sources are live reads and their `generate` scripts are stubs, so the
  leg skips them rather than counting a no-op as a pass (docs/d190, d122). A
  key-gated listing without its key is skipped loudly rather than failing the
  gate, and `coding-agent` stays out because its generator's per-source
  fallbacks make byte-equality a property of the host. `lint.sh` and `test.sh`
  remain offline by contract — lint and test read the working tree and fetch no
  subject data, freshness is the one question that cannot. (Acquiring a gate
  TOOL may need the network once, through `dev-tools.sh`; that is an install,
  not a data fetch, and it is the same first-run cost `npm ci` pays — docs/d107,
  d139.)

The probe/facts/refresh modules (`route-probe.mjs`, renamed from
`peer-probe.mjs` (docs/d071), `pi-models.mjs`,
`provider-facts.mjs`, `catwalk-facts.mjs`, `refresh-models-dev.mjs`) are
single-consumer and live in `coding-agent/` (docs/d039).

Runner run-scripts source their lib modules relative to their own location
(`$SCRIPT_DIR/lib`), so a checkout may live anywhere and a copied folder keeps
working. No unit reads a root `lib/` — the folder is gone (docs/d113).

## Per-unit generate and build (docs/d083/d113)

**A unit builds and generates itself.** There is no root sequencer (docs/d113
deleted `build.mjs`/`generate.mjs` and their shims): you invoke the folder you
are working on, through the root runner (docs/d138).

- `uv run llm-local-inference/30-curate.py`, then `80-generate-config.py` (capability-gated: emits both config.d
  layers only on an inference endpoint), `./npm-run.sh coding-agent generate`
  (network-heavy: catalogs + model layers), and `./node-run.sh estige/build.mjs` — estige
  has **no generator**: docs/d108 deleted `estige generate` with the
  allowlist.
- The `pi-*` family carries a `package.json` `generate` script that is a
  **stub** stating there is nothing to generate (`./npm-run.sh <unit> generate`,
  docs/d118): the model list reaches pi through `refreshModels` at request time,
  so the folder owns no artifact and commits none (docs/d190, d273).
- `./node-run.sh estige/build.mjs`, `./npm-run.sh coding-agent build` and
  `uv run llm-local-inference/build.py` build for THIS host: container images in
  parallel on podman/docker hosts, Termux provisioning + the android binary
  strictly serialized on ~1 GB devices. Each accepts target names
  (`./node-run.sh estige/build.mjs <target>…`, docs/d083) — each entry selects
  its unit's targets in its own build entry (`build.mjs`, or `build.py` in the Python-only `llm-local-inference` unit). Capability gates key target registration on
  hardware/network facts: the llama-swap pull needs an inference endpoint —
  render devices plus the RAM floor (docs/d087; d083's coding-agent free-disk
  gate retired with the image's shrink) — and estige's container targets
  register only while outbound cloud networking is reachable, its native target
  always.
- The repo-wide sweep stays at the root and is the only cross-unit view:
  `./lint.sh` (shellcheck, shfmt advisory,
  oxfmt markdown, biome, oxlint, knip, ruff, `uv sync --frozen`, ty, the
  capability-URL/runner-copy/retired-root-lib text gates, the spec-graph
  contract of docs/d140, the documentation-code contract of docs/d272, and
  golangci-lint whose Go rule set is
  each Go unit's own `.golangci.yml` — docs/d107/d137), `./check-types.sh` (tsc over every
  unit's JS), `./unit.sh` (the node sweep plus the shell tests that need no host
  capability; stops at the first failure, docs/d279), `./test.sh` (runs every
  `<unit>/tests/` plus the Go units' in-package suites as one TAP stream, and owns
  none of them), `./vm-bench.sh` (docs/vm-build-bench.md),
  and `./freshness.sh` (docs/d122) — the one sweep that needs the network,
  because a stale committed cache is otherwise a valid artifact that only
  review could catch. `./dev-tools.sh` is not a sweep: it is the dev host's
  one-command toolchain install the first two consult (docs/d139).

Runners NEVER build or generate: the launcher stages the COMMITTED config and a
stale/missing artifact is a loud failure pointing at the generator, never an
implicit regeneration.

## Local vs cloud (two modules, two instances)

**Local llama.cpp (GGUF) model support lives only in `llm-local-inference/`** —
`config.d/10-local-llm-inference.yaml`, generated by the folded
`llm-local-inference/80-generate-config.py` (docs/d254) from `07-model-entries.json`,
and only on hosts where generation detects podman + GPU devices (d249).
`config.d/` carries exactly two layers:

| Layer                         | Role                | Generated by                                                                                                                          | When                  |
| ----------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `00-general.yaml`             | globals + macros    | `llm-local-inference/80-generate-config.py`                                                                                           | always                |
| `10-local-llm-inference.yaml` | local GGUF `models` | `llm-local-inference/80-generate-config.py` (from its own `07-model-entries.json`; snapshot paths baked at generation, `docs/d029` B) | podman + GPU detected |

Cloud providers are NOT a config layer, and nothing in the tree relays them:
the harness talks to the provider's canonical upstream through the host's own
proxy env (docs/d074), which is the tunnel's loopback endpoint where egress is
restricted (docs/d108, docs/d188). The former `peer-cloud.yaml` and
`22-peer-gfx1030.yaml` layers — and the layer snapshot/rollback machinery
they required — were removed with that handoff.

(The old fixed-purpose `openai-completions-gfx1030/` / `openai-completions-peer/`
folders and the `coding-agent-cloud/`/`coding-agent-peer/` usage runners are
retired — the capability-gated layered generation pattern made
the variant folders redundant.)

| Folder                        | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | What makes it work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `llm-local-inference/`        | local GGUF serving only (GPU container hosts; hard-fails elsewhere; live again per d238)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `30-curate.py` + `80-generate-config.py` (plan, then both layers; d041, d254) + `roofline/` (d294) + `03-llama-swap-core.json`, `config.d/`, `run.py`, `build.py`                                                                                                                                                                                                                                                                                                                                                                    |
| `otel-flightrecorder/`        | the supervisor OTLP front end from docs/d157: per-run Unix-socket OTLP/gRPC logs+traces, fixed-slot fair-share ring keyed by trace id, fault-projection dumps (OTLP JSON), optional upstream pass-through; `otel.go`/`lib/log.mjs`/`lib/log.py` first-step SDK wiring lives in the units it observes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Go module `otel-flightrecorder/` with `build.mjs`, `README.md`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `estige/` (tunnel-only, d108) | the SSL-VPN tunnel transports (h2-post-unbounded, WebSocket, h2-post-windowed; docs/d073/d077/d105/d241) in one binary in two network positions (docs/d088): the **exit node** (funnel front + tunnel server, egress enforced from `tunnel.egress`) and the **relay node** (loopback CONNECT/SOCKS5, served as a host service; the chain step that points a child at it is the binary's own `estige proxy-env`, docs/d095) — each installed as a service by the deb/rpm package (docs/d120). One reserved path (`/vpn`) serves the tunnels; **every other path answers the plain funnel 404** (d073 VPN-R34) — the allowlist reverse proxy that served those paths (docs/d047/d063/d070) is deleted, not disabled (d108). WebSocket tunnel deployed; h2-post-unbounded tunnel default-on (d084); v5 (d236) — the store under `$XDG_DATA_HOME/estige` is the whole config surface (host key + certificate, `relay.json`'s endpoint and pin, `exit.json`'s admitted relays and egress), env keeps only the bind (`PORT`, d110) and the optional log label, and every admitted exchange carries the direction-paired `e-relay-auth`/`e-exit-auth` proof plus an inner TLS session; standalone-repo boundary defined in docs/d082 (split-time CI findings in `estige/CI.md`) | `main.go`, the tunnel family — `relaynode.go`, `relaychain.go`, `tunnelserver.go`, `tunnelproto.go`, `modec.go`, `websocket.go`, `relay.go`, `egress.go` — plus the `packaging/` tree (pure-Go deb/rpm writers + the Termux and Oracle Linux service inputs, docs/d120); the POSIX launchers and the shell+jq workload library are deleted (docs/d120), as are `generate.go`, `estige.json`, `estige.example.json` and `smoke-test.go` with the allowlist (docs/d108); built by its own `build.mjs` |
| `coding-agent/`               | base pi workload image + artifacts (includes Thinkrail)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `generate.mjs` orchestrator + stage generators, `Containerfile`, `config.toml`, `run.mjs`, `settings.json`; image built by its own `build.mjs`                                                                                                                                                                                                                                                                                                                                                      |

The former "next planned step" sketch (a simplified config-generator system
split by concern) is archived at
[archive/future-config-generator-system.md](archive/future-config-generator-system.md)
— d030/d037 implemented its generator split, d041 the unified entrypoints.
Document typing follows the spec-graph standard
(`docs/spec-graph-standard.md`): every doc carries one type
(goal-and-requirements / architecture-design / module-design /
submodule-design / task-spec) and one lifecycle status; the `d0XX` decision log
is the history (d042 for the numbering constraint that binds). Placement
follows the parent edge (docs/d117): a living doc that guides one unit lives in
that unit's folder — `llm-local-inference/`'s runbooks and generated tables,
`coding-agent/`'s harness persistence and proxy-override notes — and `docs/`
holds only what spans units or describes the repo itself.
