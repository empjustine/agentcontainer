---
id: d250
type: module-design
status: active
title: "d250 — harness home roots: literal overrides, immutable container HOME, and a bind denylist"
parent: coding-agent
depends-on: [d216, d247]
references: [d066, d068, coding-harness-persistence]
tags: ["coding-agent", "mounts", "environment", "denylist"]
---

# d250 — harness home roots, literal overrides, and a bind denylist

This record owns how `coding-agent/run.mjs` turns a host harness variable into
a container mount. It covers the value's spelling, the env pin the sandbox
sees, the read-only parents, and the sources the launcher refuses. It does not
restate the workload API (docs/container-tooling.md) or the per-harness state
contents (coding-harness-persistence.md).

## Status

In force as of 2026-11-28. The launcher, its recorded argv, and the persistence
table carry the behavior described here, with one amendment below.

## Amendment — the RO shapes are retired (2026-11-28)

The empty `$HOME/.agentcontainer/home` RO helper over `/home/$USER` is gone,
and so are the RO XDG-base binds and the `~/.cache` tmpfs this record's mount
model table carries. Two findings forced the retirement:

- crun creates each nested mount target inside the already-mounted parent, so
  an RO parent over HOME made every launch fail at the first harness bind with
  `mkdir: read-only file system` — pre-creating the targets inside the helper
  would only have re-grown the launcher a directory list to keep in step with
  the mount list.
- The XDG bases are special, not mountable: `~/.config` and `~/.local/*` carry
  other applications' state and credentials, the same surface a whole-HOME
  bind would. Only individually-named harness dirs cross the boundary, and an
  `XDG_*` override that names HOME or `$HOME/.ssh` is refused at the same exit
  as a HOME bind — with the bases unmounted, the refusal can no longer ride on
  the mount scan and the launcher checks the overrides directly.

The container HOME is the image's own home, writable, ephemeral with the
rootfs. The immutability contract is consciously weakened, not replaced: a
harness write that misses its mount now lands in the ephemeral rootfs and is
lost with the container, silently. That trade was accepted to unblock
launches; replacing the silent loss with an isolation model that does not need
a per-mount directory list is the androidfied-bazzite work (d252). The
denylist, the literal-override rule, the harness mounts and the env pins are
unchanged; `~/.cache` stays the image's own — the tmpfs it wore existed to be
the one writable parent of a read-only home, and that home is gone.

## Upstream path contracts

Each harness resolves its own global state through one or more variables. The
launcher reads the same names on the host; it does not invent a parallel
configuration language.

| harness      | variable                                                                                      | upstream reference                                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| mistral-vibe | `VIBE_HOME`                                                                                   | `vibe/utils/vibe_home.py:7-13` — value wins over `Path.home()/.vibe`; `vibe/core/paths/_vibe_home.py:16-45` derives config, `.env`, logs/session, worktrees and caches from it; `vibe/core/config/layers/user.py:26` reads `config.toml` from it; `vibe/cli-rust/src/utils/paths.rs:6-12` mirrors the rule in Rust |
| Cline (CLI)  | `CLINE_DIR`, `CLINE_DATA_DIR`                                                                 | `sdk/packages/shared/src/storage/paths.ts:158-166` resolves the root; `:186-191` resolves data as `CLINE_DATA_DIR` or `<clineDir>/data`; `apps/cli/src/commands/config.ts:32` uses the root for agent config; `apps/cli/README.md:365-378` documents the env surface                                               |
| OpenCode     | `OPENCODE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | `packages/cli-rs/crates/local/src/paths.rs:32-46` builds config/data/cache/state roots and gives `OPENCODE_CONFIG_DIR` precedence for config only; `packages/util/src/global-roots.ts:5-8` is the TypeScript equivalent; `packages/util/src/global.ts:79` applies the config override                              |
| pi           | `PI_CODING_AGENT_DIR`                                                                         | the generator's install target and pi's own config dir; its `sessions/` child carries the session store (docs/d054, docs/d216)                                                                                                                                                                                     |
| ThinkRail    | `THINKRAIL_DATA_DIR`                                                                          | `dataDir()` in `packages/server/src/persistence/persistence.ts`; the launcher's existing contract (d247)                                                                                                                                                                                                           |

The mirrors were read at `fb7511a7` (mistral-vibe v3.1.5),
`cbc7d1419a` (Cline v4.1.28) and `449c128a5b2` (OpenCode).

## Values are literal

A variable's presence decides the host source. An empty value is a set value;
an incorrect value is the operator's choice, not a launcher normalization.

The launcher neither trims nor expands the value. Absolute values stay
absolute. Relative values resolve against the launcher's CWD, so a literal
`~/.vibe` names `$(pwd)/~/.vibe`, not `${HOME}/.vibe`; a literal
`/home/user/.cline` names exactly that directory. This is the same rule the
shell applies when it assigns a quoted value: no second expansion happens in
the consumer.

## Guest pins follow presence

A harness variable set on the host is pinned inside the container, always to
the container spelling of its mountpoint. An unset variable is a mount helper
only: the harness finds its state at the container default and the container
environment carries no pin. The set is
`PI_CODING_AGENT_DIR`, `THINKRAIL_DATA_DIR`, `VIBE_HOME`,
`CLINE_DIR`, `CLINE_DATA_DIR`, `OPENCODE_CONFIG_DIR`,
`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and
`XDG_STATE_HOME`.

`PI_CODING_AGENT_SESSION_DIR` stays out. Sessions live in the one agent-dir
mount (docs/d216).

## Mount model

The container HOME is immutable. An empty host helper at
`$HOME/.agentcontainer/home` is bound RO at `/home/$USER`; the image's own
home is never writable. Only nested RW mounts persist state.

| layer        | host source                                                                           | guest                                           | mode  |
| ------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------- | ----- |
| home helper  | `$HOME/.agentcontainer/home`                                                          | `/home/$USER`                                   | ro    |
| XDG bases    | host config/data/state roots                                                          | `~/.config`, `~/.local/share`, `~/.local/state` | ro    |
| cache        | none                                                                                  | `~/.cache`                                      | tmpfs |
| harness dirs | pi, opencode config/data/state, Cline root/data, ThinkRail, Vibe, plus each DIRECTORY | each harness default                            | rw    |

The RO bases carry no `z,U`, because relabeling a home or an XDG tree on every
launch is the cost docs/d066 removed for the HF cache. The RW harness dirs
keep `z,U` so rootless podman can write them as the invoking user. The cache
base is the writable exception: tools need scratch space without a host bind;
a DIRECTORY naming `~/.cache` overlays the tmpfs.

Two roots joined the manifest with this decision: OpenCode state
(`$XDG_STATE_HOME/opencode`, holding locks and service registration) and
Cline data (`$CLINE_DATA_DIR`, holding provider settings, global state and
sessions). They were previously invisible when their overrides pointed outside
the parent root.

## Denylist

The host HOME is never bound to the container. A read-only bind of HOME would
still expose credentials and would defeat the point of naming each mountpoint
individually.

`requireAllowedBindSources()` compares every assembled mount source with a
denied set before `ensureHostState()` creates anything and before a backend
spawns. The set always contains HOME, its canonical spelling, `$HOME/.ssh`
and that path's canonical spelling. `CODING_AGENT_BIND_DENYLIST` adds
delimiter-separated host paths. Its values follow the literal rule above: no
trim, absolute stays absolute, relative resolves from CWD.

A match throws exit 90 with the offending path in the error fields. The
existing DIRECTORY guard reaches the same refusal through the same code. A
harness override pointing at HOME or `$HOME/.ssh` therefore stops the launch
instead of silently widening the sandbox.

## Consequences

- A host override cannot accidentally expose the whole home. Operators who
  keep harness state at HOME must move it; the failure names the path.
- The container image's home files are no longer visible. Shell startup files
  from the image are hidden by the empty helper mount.
- Explicit pins make the sandbox's contract observable in argv. An unset
  variable adds no pin, so a harness reading a stale env value cannot shift
  its state away from the mount.
- The denylist is additive. Removing `$HOME/.ssh` from protection requires a
  launcher change, not an operator setting.
- A root-only runtime that needs to install packages while HOME is RO must
  target a writable path; the empty helper deliberately makes no exception.

## Alternatives rejected

- **Bind host HOME read-only.** It exposes every credential-shaped file and
  makes the per-harness mount list cosmetic. It also needs a recursive relabel
  on SELinux hosts.
- **Pin every harness variable unconditionally.** An unset host variable then
  becomes a container value the operator never set, which hides the difference
  between a default path and a deliberate override.
- **Trim and expand values.** Normalization makes two distinct operator
  choices resolve to one directory and moves correctness from the operator to
  the launcher, which has no way to know the intended path.
- **Treat `$HOME/.ssh` as an optional extra guard.** A container that can
  rewrite host keys is the exact exposure the mount list exists to avoid.

## Verification

- `coding-agent/tests/check-run-dirs.test.mjs` renders the argv for defaults
  and for every override name, asserts the RO/RW/tmpfs layers, and refuses
  HOME, `$HOME/.ssh` and a denylisted path before launch.
- `coding-agent/tests/expect-run-dirs.txt` records the mount and env words;
  it carries no bind whose source is HOME.
- The upstream references above were read from the pinned local mirrors, not
  from documentation sites.
