---
id: d247
type: module-design
status: done
title: "d247 — the launcher preserves ~/.thinkrail; ThinkRail's worktrees stay on the data-dir mount"
parent: coding-agent
depends-on: [d216]
references: [d068, d124, d167]
tags: ["coding-agent", "thinkrail", "worktrees", "mounts", "research"]
---

# d247 — ThinkRail worktrees and the launcher's `~/.thinkrail`

This record answers whether `coding-agent/run.mjs` relocates ThinkRail's
`~/.thinkrail`, and what ThinkRail would need to create worktrees on the
repository's mount. It covers the launcher's mount contract and ThinkRail's
managed-worktree path; it proposes no code change. Readers maintaining the
container runner or ThinkRail workspaces need the boundary between the two. The
finding is that the launcher preserves the default path, while ThinkRail always
builds managed worktrees under its data dir, a separate bind mount here.

## Status

Investigation closed on 2026-11-27. No source file changed; the record carries
the evidence and the options.

## Findings

### The launcher keeps the default path

`buildLaunch()` resolves the host dir as
`env.THINKRAIL_DATA_DIR ?? join(home, ".thinkrail")`
(`coding-agent/run.mjs:389`) and mounts it rw at
`join(containerHome, ".thinkrail")` (`:404`). `THINKRAIL_DATA_DIR` is absent
from `vaultEnv` (`:206`), and `render()` forwards only allowlisted names
(`coding-agent/lib/workload-runtime.mjs:389`), so the guest harness receives no
override and resolves its own `~/.thinkrail`. The expected argv pins the pair
at `coding-agent/tests/expect-run-dirs.txt:27`.

A host override changes the host source, not the guest path. State documents
keep the host spelling: harness-state mounts bypass `guestPath()`, so a host
whose `HOME` has a different spelling from the image's `/home/$USER` writes
absolute paths that the guest may not resolve. Podman's `z,U` option
(`workload-runtime.mjs:359`) relabels and chowns the host dir on each launch;
that mutates metadata, not the path contract.

### ThinkRail owns the worktree path

The reference clone at
`~/Downloads/references/github.com/JetBrains/thinkrail.git` was read at
`main` and `v0.3.2`; a DeepWiki cross-check returned the same path formula.
`dataDir()` is `THINKRAIL_DATA_DIR ?? ~/.thinkrail`
(`packages/server/src/persistence/persistence.ts:73`).
`managedWorktreePath()` is
`join(dataDir(), "worktrees", project.slug, branch)`
(`packages/server/src/workspaces/workspaces.ts:130`), and creation passes it to
plain `git worktree add` (`creations.ts:296`) with no filesystem preflight.
`openExistingWorktree()` records a registered external worktree in place.
No setting, env var or CLI flag selects a separate worktree root.

### The checkout and its worktree span mount instances

On this host `/home/deck/agentcontainer` and `/home/deck/.thinkrail` are
separate bind mounts. A `fs.renameSync()` between files in them failed with
`EXDEV`, although both report the same btrfs `st_dev`; a shared device is not
a shared mount instance. `~/.thinkrail/workspaces.json` records worktrees under
`/home/deck/.thinkrail/worktrees/agentcontainer/workspace-N`, while their
`.git` files point at
`/home/deck/agentcontainer/.git/worktrees/workspace-N`. Git's admin data and
the checkout therefore sit in distinct mount instances. The launcher did not
create that split; ThinkRail's fixed path convention did.

## What same-mount worktrees require

- **Relocate the whole data dir.** Set `THINKRAIL_DATA_DIR` to a directory
  inside the repo mount before ThinkRail creates workspaces. Managed worktrees
  then derive from that mount. All app state moves with them, one global
  override cannot give several repos different mounts, and the directory needs
  a git ignore entry. Existing worktrees need migration or recreation because
  their `.git` files and `workspaces.json` hold absolute paths.
- **Patch ThinkRail for per-project paths.** Change
  `managedWorktreePath()` to derive from `project.path`, then update
  `isManagedPath()` (`creations.ts:102`), `worktreesRoot`
  (`host/extensionHost.ts:71`), their tests and the e2e fixtures; rebuild the
  app. Pre-creating worktrees with `git worktree add` under the repo mount and
  attaching them as external worktrees avoids the patch, but ThinkRail does not
  create them itself.
- **Change the runner for a relocated data dir.** A host
  `THINKRAIL_DATA_DIR` never reaches the guest. Add a guest-spelled forward,
  mount the dir at that guest path inside the repo mount or stop mounting it
  separately when it is already inside a DIRECTORY, and update
  `expect-run-dirs.txt`.

## Verification status

- A `buildLaunch()` probe with no override produced
  `host /home/deck/.thinkrail → guest /home/deck/.thinkrail, env []`; with
  `THINKRAIL_DATA_DIR=/srv/tr` it produced
  `host /srv/tr → guest /home/deck/.thinkrail, env []`.
- `git status --porcelain=v1 -uall` was empty in the main checkout and in the
  three ThinkRail worktrees; ignored caches and scratch folders were left
  untouched.
- Cross-mount `EXDEV` was reproduced with `fs.renameSync()` between the repo
  mount and the data-dir mount on 2026-11-27.
