---
id: d283
type: architecture-design
status: active
title: "d283 — image base tools come from dnf; the mise node needs libatomic named"
parent: architecture
depends-on: [d051, d082, d137, d139, d243]
references: [d067, d250, d116, d152]
tags: [containerfile, dnf, mise, dependencies, supply-chain, fedora]
---

# d283 — dnf owns the image's base tools; the mise node needs libatomic named

A container image acquires its bytes through two paths at once — the
distribution's package manager and a version manager — and the split had
no rule. Base utilities arrived through the version manager, which
builds them itself and records no system dependency, and that gap is
what made node unusable in this image.

## Problem

The fedora base ships no node, so node came from mise's `mise-registry:node`
backend: `node 24 LTS` resolving to 24.12.0, an unpacked upstream tarball
placed under `~/.local/share/mise/installs/node/24.12.0/bin/node`. Fedora
builds node against `libatomic` — `nodejs24-libs` carries the runtime
`NEEDED libatomic.so.1` — and an upstream build on that same distro links
the same way, while the `libatomic.so.1` the linker wants lives in Fedora's
`libatomic` package and on no default library path otherwise. An
upstream binary's `.node` metadata records no system dependency at all,
so nothing in the image supplied it: node resolves its own libraries and
dies at startup. A missing binary is a loud failure, but this one
survives the build — `mise install` completes, the layer commits, and the
`node` on PATH fails only when a session starts, which is where the whole
image's purpose is discovered broken rather than where the missing package
was.

The same shape sat one step away in four more places. `config.toml` installed
`fd`, `jq`, `ripgrep` and `uv` at `latest` through mise's core
backends, and mise's shim dir leads PATH
(`/home/dev/.local/share/mise/shims`), so whichever of the two a future
`dnf install` added for the same name, the mise copy would shadow it. Two
acquisition paths for one binary, with neither owning the name.

## Decision

**R1 — A system library a linked binary needs is named in the package layer.**
`libatomic` moves into the image's dnf install so a node built by either
path resolves it. A runtime dependency of a binary the package manager does
not manage is invisible to that package manager; stating it beside the
binaries that need it is what makes the failure a build-time fact rather
than a session-time one.

**R2 — A tool the image needs but whose version is not a contract comes from
dnf** (`docs/d243` states the version half of this rule; dnf's package,
Fedora's own build, is the more trusted byte). The set migrated: `fd-find`,
`ripgrep`, `jq`, `uv`, alongside the `git`, `curl`, `ca-certificates` and
`findutils` the layer already carried. The image gains nothing from a
second copy of these, and one more table entry is one more place a name
drifts.

**R3 — A toolchain whose version the image must lock stays in mise.** node
`24` (the pin `./node-run.sh` execs, d051), python `3.14` and
`3.14`-pinned pipx harnesses, the `github:` and `aqua:` harness installs
(thinkrail, pi). Fedora's `nodejs24` package would have answered the
libatomic problem by itself — its build records the dependency — and it
was rejected: `nodejs24` tracks Fedora's rolling LTS (24.18.0, then 24.22.3),
a node whose patch level the repo's pin cannot express, and the switch
would move the whole image off the mise manifest that pins its other
harnesses. The alternative stays available: `dnf install nodejs24` plus
deleting the `node` table entry.

**R4 — The `ENV` surface keeps an entry only while the tool that reads it
stays mise's.** `MISE_QUIET` and `MISE_MINIMUM_RELEASE_AGE` stay: mise still
runs `mise install` as a build-time layer, and the log line-orientation
rule that made `MISE_QUIET` necessary (d045) still binds that layer.

## Consequences

- node needs nothing more of the base image. The `libatomic` line is the
  whole fix; a node built upstream on Fedora resolves it, and a Fedora-built
  node would have carried it on its own.
- The migrated four read from `/usr/bin`, and no mise shim shadows them.
  Their versions become Fedora's (`fd 10.5.2`, `jq 1.8.2`, `ripgrep 16.0.0`,
  `uv 0.13.10` at measurement) rather than mise's, and land inside the
  build's release-age posture: dnf applies no `min_release_age` window,
  so `UV_EXCLUDE_NEWER` keeps guarding uv's own resolver, not uv's
  acquisition.
- uv's interpreter path is unaffected. `python 3.14` still comes from
  mise, and `pipx:mistral-vibe` still names it with
  `--python 3.14`; the pipx backend reaches uv as a PATH command
  (d152 states that dependency), and `/usr/bin/uv` satisfies it.
- mise appears once in the build, not twice: the copr enable and its
  install form the second half of the package layer, after the base
  tools, so the copr repo is not enabled over the packages that need no
  third-party source.
- d243's pin table is untouched: it governs dev-host gate tools, and
  this rule governs the image. `dev-tools.sh` keeps installing jq and uv
  through mise on a dev host, which is a different trust question from a
  container layer.
- The `mise install` layer is now smaller — four fewer tools — and the
  image carries no mise copy of a utility Fedora already ships.

## Verification status

- `dnf repoquery --requires nodejs24-libs` lists no `libatomic`
  explicitly: the link is a runtime `NEEDED` entry on the shared object,
  resolved through the package's own requires — the reason a version
  manager's unpacked tarball has nothing to check it against.
- `command -v node` in the un-fixed image:
  `/home/dev/.local/share/mise/installs/node/24.12.0/bin/node`, an
  unpacked upstream binary rather than a packaged one — the acquisition
  path that carries no system dependency record.
- `dnf -q repoquery fd-find ripgrep jq uv` resolves all four on Fedora
  45 (`fd-find` 10.4.2 / 10.5.2, `jq` 1.8.2, `ripgrep` 15.2.0, `uv`
  0.12.19 / 0.13.10).
- `dnf -q repoquery 'nodejs24*'` lists `nodejs24` at 24.18.0 and
  24.22.3 in the base and updates repos — ahead of mise's 24.12.0, which
  is R3's reason for keeping the lock in mise.
- `mise ls` against the edited `config.toml`: `node 24`, `python 3.14`,
  `pipx:mistral-vibe`, `github:JetBrains/thinkrail` and `pi` resolve with
  no `fd`, `jq`, `ripgrep` or `uv` entry, so the manifest still parses
  after the four lines left it.
- The amendment's runner measurement: a stub `uv` first on PATH is the one
  the `pipx:` backend invokes (`uv tool install oci-cli==3.97.1 …` in the
  stub's own log), and with no uv on PATH the install fails naming the
  requirement; `pipx` and `python3` exist as Fedora 45 packages
  (1.18.16, 3.15.2).
- The amendment's recipe measurement: `npm:markdownlint-cli2` installs
  under `PATH=/usr/bin` with no node anywhere (the npm backend's
  `npm.shell_out = false` resolver), and the installed shim then fails
  with `exec: node: not found` on the same PATH — the install/run split
  the amendment names.
- The bionic claim is stated from the artifact shape, not measured on a
  Termux host: the mise-installed `rg` carries `NEEDED libc.so.6` with
  `GLIBC_*` symbols and a baked `/lib64/ld-linux-x86-64.so.2` interpreter,
  which is what a glibc artifact is and what bionic is not. No Termux
  device ran these commands.
- The second amendment's package facts, measured on Fedora 45:
  `nodejs24` 24.22.3 in the updates repo with `nodejs24-npm` 11.19.1 as a
  separate rpm requiring `nodejs24 = 1:24.22.3`; `python3.14` 3.14.10
  x86_64 matching `.python-version`; `python3` at 3.15.2 (not installed);
  no `python3.14-pip` subpackage exists; `dnf repoquery --requires
  nodejs24-libs` names no `libatomic`, which is why the explicit line
  stays.
- `node-run.sh` needs no edit for the image: it already execs bare
  `node` on a Termux prefix and `mise exec node@24` elsewhere, and the
  repo tree is not mounted into the image (d056) — the image's node is
  dnf's `/usr/bin/node`, a 24.x satisfying both the major pin and the
  22.21 proxy floor (d074).
- The third amendment's mechanics, from the downloaded rpms
  (`rpm -qp --dump`): `nodejs24-bin` ships `/usr/bin/node → node-24`,
  `nodejs26-bin` ships `/usr/bin/node → node-26` (symlink mode 0120777,
  different targets); `nodejs24-npm` ships `npm-24`/`npx-24` beside the
  unsuffixed pair; no `%post` or trigger scriptlets exist in either
  `-bin`, confirming no update-alternatives registration.
- Co-install safety: `--conflicts` is empty for both stream metas and
  both `-bin`s; the libs sonames differ (`libnode.so.137` vs
  `.147`); the bare `nodejs` meta requires `nodejs22 = 1:22.23.1`
  exactly — the reason for R7's excludepkgs.
- The fourth amendment's matrix, measured per tool with the glob
  (`dnf repoquery '<tool>*'`, then binary-path `provides` for the four
  absent names): `ruff` 0.17.6 and `ShellCheck` 0.11.0 equal the dev
  pins; `ty` resolves 0.0.107 and 0.0.84 (0.0.107 taken); `patch` 2.8;
  `just` 1.59.0 exists but no justfile exists in the tree, so it is not
  installed; biome/oxfmt/oxlint/shfmt resolve nothing by name or
  binary path. All four absent tools' d243 pin versions resolve in
  mise's registry (`mise ls-remote`).
- pnpm: `dnf repoquery 'pnpm*'` — the glob the first query omitted —
  resolves `pnpm` 10.33.0, `pnpm11` 11.27.0 and `pnpm12` 12.23.0
  x86_64. From the downloaded `pnpm12` rpm: it ships the bare ghost
  names and registers them in its `%post` (`update-alternatives
  --install /usr/bin/pnpm pnpm /usr/bin/pnpm12 12`, slaves
  pnpx/pn/pnx); it conflicts with the 10.33 `pnpm` rpm only; its
  binary links glibc and bundles Rust crates, so it needs no node at
  runtime.
- No container tool on this host, so the image build itself is not
  run here: the layers are not executed, and the node startup failure is
  reported from the operator's session, not reproduced.

## Amendment — which mise entries can yield to a system package

Measured after the migration landed: the four utilities are not the only
mise entries whose bytes dnf could own, and the two remaining classes
behave differently. The distinction is not the backend's name — it is
whether mise invokes the tool as a **runner** (an executable it calls by
name, resolved through PATH) or as a **recipe** (an install it performs
itself, by fetching and unpacking).

**A runner yields.** `pipx:oci-cli` (and every `pipx:` entry, d116) shells
out to `uv`/`uvx`/`pipx` as PATH commands. A stub `uv` placed first on
PATH was the one invoked — `FAKEUV tool install oci-cli==3.97.1 …` — and
with no PATH entry at all the install refuses rather than falling back
("pipx is required to install pipx:oci-cli but was not found"). So
`dnf install -y uv pipx` plus dropping the mise `uv` entry is a supported
shape, on one condition: PATH order, because mise's shim dir leads it and
would shadow `/usr/bin/uv` the moment a mise `uv` entry returned — the
same two-owners-of-one-name trap the migration removed. The `--python`
argument follows the same rule: it must resolve at run time, and on the
image `--python /usr/bin/python3` fails with "No interpreter found" since
python comes from mise (3.14, d152).

**A recipe does not.** `npm:markdownlint-cli2` installs with **no node on
PATH at all** — the npm backend defaults to `npm.shell_out = false` and
fetches and unpacks the package itself (the installed tree carries its
own `aube-lock.yaml`), calling node only for `--version`. The failure
moves to run time: the installed shim ends in `exec node …` and dies with
"exec: node: not found" on a PATH without one. An image can therefore
install npm-delivered CLIs without any node manager, but every one still
needs a node on PATH when the agent runs it — which this image cannot
avoid, since pi itself is node-based. The same split holds for `aqua:`
and `github:` entries: mise performs the install; the only external
choice is the runtime interpreter.

**Termux.** The runner yield does not transfer to the repo's second
runtime target (d051, d082), for two reasons that make mise-managed
versions there cursed regardless of backend:

1. **Nobody builds dynamic binaries for bionic.** mise's backends fetch
   upstream release artifacts, and upstream toolchains target glibc/musl —
   `rg` from the aqua backend carries `NEEDED libc.so.6` with
   `GLIBC_2.2.5`-versioned symbols and a baked `/lib64/ld-linux-x86-64.so.2`
   loader. Termux runs bionic, and a release built against glibc neither
   loads against bionic nor knows Termux's linker path. Even the projects
   that do ship Android builds produce them against the NDK with Termux's
   prefix assumptions absent, not as mise's `linux-aarch64` artifact.
2. **The non-FHS prefix breaks the rest.** Termux roots everything under
   `$PREFIX` (`/data/data/com.termux/files/usr`, the string d139's
   `dev_tools_is_termux` matches): no `/usr/bin`, no `/lib64`, and —
   decisive for scripts — **no `/bin/sh`**, so a shebang of `#!/bin/sh`
   does not resolve. mise's own shims and aube's bin shims are shell
   scripts with exactly that shebang, so even a binary that somehow loaded
   would not be reachable through the shim layer that mise's PATH relies
   on.

That is the reason d139's Termux profile is `none` — acquire nothing, let
`pkg` own every binary — and why this amendment does not propose the
runner yield for it: on Termux the host package manager is not merely the
more trusted byte, it is the only byte that runs.

## Second amendment — the runtimes move to dnf too

The first amendment's rejected alternative for node is now adopted, and
python follows it, on a ground the first record did not weigh: **the two
runtime targets should take their runtimes from the same kind of place.**
Termux has no mise and `pkg` owns node, python and npm (d051, d082); the
image keeping its runtimes in mise made the two hosts differ in kind —
one ran the distro's node, the other a re-resolved upstream tarball —
and every patch-level difference between them was a silent divergence in
what "the same harness" ran on. d243's rule was one environment across
hosts; the runtimes are the largest part of that environment.

**R5 — the runtimes are base tools.** `nodejs24` (the current LTS stream,
24.22.3 at measurement) and `python3.14` (3.14.10 — the exact version the
repo gate pins in `.python-version`) join the dnf layer, with
`nodejs24-npm` named explicitly because npm is a separate rpm and the
layer installs with `install_weak_deps=False`. The consequences the first
record rejected R3's switch for are accepted here as the cost of one
shape:

- `nodejs24` tracks Fedora's rolling LTS (24.18.0 → 24.22.3 within the
  measurement window), so the image's node patch level follows the base
  image's update cadence instead of a manifest pin. The pin d051 protects
  is the **major** — `node-run.sh` execs `node@24`, and the API floor is
  node >= 22.21 for `NODE_USE_ENV_PROXY` (d074) — both of which a
  Fedora-built 24.x satisfies by construction. A patch bump now arrives
  through `dnf` in a base-image refresh, visible in the build log, rather
  than through a lockfile re-resolution.
- The harness manifest shrinks to what Fedora cannot ship: `pi`,
  `github:JetBrains/thinkrail` and `pipx:mistral-vibe`. The pipx backend
  reaches uv and the `--python 3.14` interpreter as PATH commands (the
  runner rule above), so it runs against dnf's uv and
  `/usr/bin/python3.14` with no mise-managed interpreter — the runner
  yield, now the image's actual shape.
- `libatomic` stays in the install line: neither `nodejs24-libs` nor the
  upstream tarball declares it, so the explicit name is what keeps the
  dependency a build-time fact whichever node the image ends up running.
- `python3` (the bare name, Fedora's 3.15 default) is deliberately absent:
  the image's only python consumer is uv/pipx, which names 3.14, and a
  second interpreter is a second version to keep in step with the gate's
  `.python-version`. Fedora ships no pip for 3.14 — uv is the pip path,
  as it already was.

## Third amendment — both LTS node streams, and where pnpm stays

**R6 — the runtimes the image wants are installed as streams, and the
unsuffixed name is pinned at build.** Both current-LTS streams are
co-installable — `nodejs24` and `nodejs26` declare no `Conflicts:`, their
shared libraries are distinct sonames (`libnode.so.137` / `libnode.so.147`),
and each `-bin` carries the `alternative-for(nodejs-bin)` token. But the
mechanism is **not** update-alternatives: the rpms carry no scriptlets, and
each `-bin` ships `/usr/bin/node` as a plain symlink with its own target
(`node-24` / `node-26`; the npm pairs are the same shape over
`node_modules_24` / `node_modules_26`). With both streams installed, the
unsuffixed symlink belongs to whichever transaction wrote it last. The
image therefore pins it explicitly in the layer after the package install —
`/usr/bin/node → node-24`, `/usr/bin/npm` and `/usr/bin/npx` into
`node_modules_24` — because d051's pin is the 24 major and a
transaction-order-dependent default is the silent flip the first
amendment warned about. The pin is deterministic for the image's lifetime
(the build is the only writer, d067's no-sudo rule) and re-established on
every build; 26 stays reachable as the versioned names `node-26`, `npm-26`,
`npx-26`, which neither stream's transactions disturb.

**R7 — the bare `nodejs` meta and the `nodejs22` stream are excluded.** The
meta requires `nodejs22` exactly — a third alternatives candidate that a
future `dnf install nodejs` would drag in against the pin — so
`excludepkgs=nodejs nodejs22*` lands in `/etc/dnf/dnf.conf` in the same
layer, turning that transaction into a loud protected-packages failure
instead of a third symlink writer.

**R8 — pnpm joins the dnf layer through the parallel-stream name.** Fedora
45 packages pnpm the way it packages node and python: `pnpm` (10.33.0),
`pnpm11` (11.27.0) and `pnpm12` (12.23.0) as co-installable parallel rpms,
and `pnpm12` is exactly the version the Termux host bundles (d243's
measurement) — so the dnf layer installs `pnpm12` and nothing needs a mise
entry. `pnpm12` is a self-contained compiled binary (bundled Rust crates, a
glibc link — no node at runtime), and its postinstall registers the bare
name classically: `update-alternatives --install /usr/bin/pnpm pnpm
/usr/bin/pnpm12 12` with `pnpx`, `pn` and `pnx` as slaves. It conflicts
with the 10.33 `pnpm` rpm, which the image does not install — the one
package the exclusion would have hidden behind a wrong query.

**A method note the miss earns: query the glob, not the name.** The first
check ran `dnf repoquery pnpm` — exact-name — and concluded "Fedora has
only 10.33", which then produced a mise pin for a tool dnf shipped all
along, in the same parallel naming the record itself had just documented
for node (`nodejs22`/`nodejs24`/`nodejs26`) and python
(`python3.10`…`python3.14`). `pnpm12.x86_64` existed the whole time. Every
future does-it-exist check in this record runs the glob.

## Fourth amendment — the gate stack takes the same split

**R9 — a gate tool moves to dnf when Fedora ships its binary, and stays a
locked mise entry when it does not.** Measured across the nine tools the
dev stack uses:

| tool       | dnf 45        | version | vs the dev pin (d243)                                       |
| ---------- | ------------- | ------- | ----------------------------------------------------------- |
| ruff       | `ruff`        | 0.17.6  | identical                                                   |
| shellcheck | `ShellCheck`  | 0.11.0  | identical                                                   |
| ty         | `ty`          | 0.0.107 | one patch behind the 0.0.108 pin — accepted                 |
| patch      | `patch`       | 2.8     | not pinned                                                  |
| just       | `just` 1.59.0 | exists  | **not installed** — no justfile exists anywhere in the tree |
| biome      | absent        | —       | mise, 2.6.9 (the lockfile version)                          |
| oxfmt      | absent        | —       | mise, 0.79.0 (mise's ceiling; Termux 0.80.0)                |
| oxlint     | absent        | —       | mise, 1.95.0 (the lockfile version)                         |
| shfmt      | absent        | —       | mise, 3.14.1 (Termux ships a `devel` build)                 |

Two consequences are named rather than smoothed over. The image's `ty` is
0.0.107 where a dev host runs the 0.0.108 pin — the dnf-first rule wins,
and the skew is one measurable patch with a date, which is d243's own
definition of an honest divergence. And the four mise entries are **exact
pins, not `latest`**: an image gate tool that re-resolves per build is
the adhoc-version shape this migration exists to remove. Where a gate
needs absolute locking beyond these, the project's own lockfile owns it —
d243's R4 already puts the JS pair (biome, oxlint) there, and the image's
standalone copies mirror the lockfile versions so the two stay one number.

The four keep the runner shape: they are self-contained binaries whose
only runtime inputs are the dnf-owned runtimes (node for biome/oxlint's
npm backends, nothing for oxfmt/shfmt's aqua ones).

## Fifth amendment — pi's X11 clipboard addon needs libxcb

**R10 — a shared library a mise-shipped native addon links is named beside the
runtimes.** A full `ldd` sweep of the image's executables and native modules
found exactly one unresolved reference: `libxcb.so.1`, named by pi's
`native/linux/prebuilds/linux-x64/linux-platform-x11.node` in both the mise
install and the repo's `pi-tui` packages. Fedora's `libxcb` package supplies
it and pulls `libXau`; the addon falls back to command-line clipboard tools
when the library is absent, so the omission never failed a build. The package
layer now carries `libxcb`, and a `libxcb.so.1` dlopen of the addon under
`node-26` succeeds. Node 26 itself needs no further package: a fresh
installroot of the dnf layer resolves every `NEEDED` entry of `node-26`
(`libnode.so.147`, `libatomic`, `libstdc++`, `libgcc_s`, and the rest) and runs
`node-26` 26.12.1, `node:sqlite`, zstd and FFI; the only extra library the
upstream `mise` tarball names beyond the base is `libatomic`, which is already
named.

## Alternatives rejected

- **Install `nodejs24` from dnf and drop mise's `node` entry.** It fixes
  the dependency by making the package manager own the binary, and it
  abandons the pin: Fedora's rolling LTS is not the version
  `./node-run.sh` execs, and the image's harness manifest would then
  split across two tables.
- **Leave node in mise and skip `libatomic`, pinning node to a
  version that happens not to need it.** The link is a property of the
  build, not of the release, so the next patch bump restores the
  unsatisfied dependency with no edit to explain it.
- **Keep the four base tools in mise for uniformity with the harness
  pins.** Uniformity across tools that differ in kind — a locked toolchain
  versus a utility the image only calls — is the shape that produced
  both problems here: no dependency record, and two owners of one name.
- **Have the launcher detect a missing library at session start.** The
  image is the artifact at fault, and the build is where a missing
  package is cheap to state; a runtime probe would report a broken image
  rather than fix it.
