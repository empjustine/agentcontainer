---
id: d301
type: module-design
status: active
title: "d301 — fold full clones back into their bare mirrors"
parent: git
depends-on: [d044, d113, d228]
references: [git-non-bare-issues, d121, d229]
tags: ["git", "mirrors", "clones", "disk", "folding", "tooling"]
---

# d301 — fold full clones back into their bare mirrors

`git/fold-back.mjs` reclaims disk from a full-clone root (`~/gruponosrms`)
against an existing bare-mirror root (`~/refs-gruponos-gruponosrms`) without
losing local work. It classifies every full clone as `prune`, `orphan-empty`,
or `leave`, and performs an action only with `--apply`. Mirror acquisition,
migration and maintenance remain the jobs of `-forge-mirror.sh`,
`migrate-to-bare.mjs` and `maintain-mirrors.mjs`.

## Problem

The bare mirror root already holds the canonical repository for most full
clones. A full clone's checked-out tree duplicates a committed tree, and its
object store duplicates objects the mirror already has. Deleting the clone
outright can destroy uncommitted files, ignored scratch data, stashes, or
local-only branches and commits the mirror never received. Converting the
clone with `migrate-to-bare.mjs` answers a different question: it builds a new
mirror under a separate destination root instead of verifying the mirror that
already exists.

The requirement is a three-way outcome over the full-clone root:

- a clean clone that adds nothing to its existing mirror is removed;
- a clean clone whose committed state is not fully mirrored is preserved in
  `.git` while its checkout is emptied;
- a clone with uncommitted work, ignored or untracked files, or a nested clone
  is left untouched.

## Decision

### Match each clone to its bare mirror

The default roots are `~/gruponosrms` for full clones and
`~/refs-gruponos-gruponosrms` for bare mirrors, overridable with `--root` and
`--mirrors`. A clone maps first to the parallel path
`<mirrors>/<group-with-lowercase-and-hyphens>/<repo>.git`. When that path is not
a bare repository, or its origin disagrees with the clone's, the mirror index
matches a normalized `remote.origin.url` with userinfo and trailing slashes
removed. Overlapping `--root` and `--mirrors` values are refused. The tool only
reads mirrors; every mutation belongs to the full-clone root.

### Prune only a clone fully contained in its mirror

`prune` requires all of:

- no staged, unstaged, untracked or ignored path in the checkout;
- no stash;
- every local branch has a same-name branch in the mirror, and the local tip
  is an ancestor of or equal to that mirror tip;
- every local tag exists in the mirror with the exact same object id;
- a detached `HEAD` is reachable from a mirror ref.

An aligned clone may sit behind its mirror: only local objects the mirror lacks
block pruning. `--apply` re-verifies the clean worktree, empty stash, bare
mirror and ref containment immediately before removing the clone directory
(docs/d228 R5, R10). The mirror and its refs survive untouched.

### Preserve clean non-mirrored clones at an orphan empty commit

`orphan-empty` covers a clean checkout whose committed state is not fully
represented by the mirror, including a missing mirror, a local-only branch or
tag, an ahead or diverged branch, or a stash. The action keeps `.git` intact
and points `HEAD` at a new root commit with an empty tree on
`refs/heads/fold-back/orphan-empty`, then runs `git reset --hard` to that
commit.

- Every original branch, tag and stash remains reachable in `.git`.
- A detached `HEAD`'s commit is first anchored on
  `refs/heads/fold-back/detached-<short-oid>` before `HEAD` moves, so it cannot
  become unreachable.
- The orphan commit is created with an explicit author/committer identity, not
  repository config.
- An existing `fold-back/orphan-empty` branch is reused only when it is that
  root empty-tree commit; any other shape is refused before mutation.
- A clone already on that branch is reported as `leave`, so rerunning the tool
  is idempotent.

The checkout is empty after the action; restoring the working tree is one
`git switch <branch>` away.

### Leave uncommitted work and nested clones alone

`leave` is the outcome for any clone with staged, unstaged, untracked or ignored
paths, any clone whose working tree contains another discovered clone, and any
clone already on the fold-back orphan branch. Ignored paths are part of the
checkout even though `.gitignore` hides them, so they block both `prune` and
`orphan-empty`. The default run is a dry run; `--apply` performs only the
`prune` and `orphan-empty` actions. `--json` emits the structured report,
`--only` and `--exclude` filter clones by relative path, and `--jobs` and
`--max-depth` control execution and discovery depth.

## Verification status

`git/tests/git-fold-back.test.mjs` covers the end-to-end contract in seven
tests: dry-run versus `--apply` prune, ignored/untracked/unstaged leave, local
branch and stash preservation at the orphan commit (including rerun
idempotence), no-mirror preservation, normalized origin-URL fallback, root
filters, and overlapping-root refusal. A dry run against the 35 full clones in
`~/gruponosrms` reported 11 `prune`, 6 `orphan-empty`, and 18 `leave` outcomes.

## Consequences

- A pruned clone is reproducible from its mirror; a mirror update can advance
  past the clone before pruning because containment is one-way, from clone into
  mirror.
- An `orphan-empty` clone costs only `.git`; the working tree is recovered by
  switching to any original branch.
- The default dry run makes every path observable before disk is changed.
- The action does not rewrite the mirror's refs, so a clone with local-only
  commits never leaks them into the upstream mirror farm.

## Alternatives rejected

- **Delete every clean clone without mirror containment.** Local-only branches,
  tags, detached commits and stashes would disappear even though the clone's
  worktree is clean.
- **Run `migrate-to-bare.mjs` again for every clone.** It creates another mirror
  tree instead of folding into the existing mirror root, and it has no
  three-way preservation rule for uncommitted or ignored work.
- **Push local-only refs into the mirror.** The mirror farm is read-only
  reference material; writing local refs there also needs credentials the
  folding host does not have.
- **Fold dirty clones to an empty checkout.** Removing a working tree with
  uncommitted or ignored files loses data that no commit can reconstruct.
- **Delete a clone with only an orphan branch left as a marker.** Keeping all
  original refs in `.git` preserves every commit and stash; deleting `.git`
  would discard the very local work the preservation branch exists for.
