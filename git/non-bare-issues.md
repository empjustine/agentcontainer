---
id: git-non-bare-issues
type: module-design
status: active
title: "Non-bare reference clones: costs, migration, and pickaxe-fast mirrors"
parent: git
references: [architecture, d041]
tags: [git, references, tooling]
---

# Non-bare reference clones: costs, migration, and pickaxe-fast mirrors

The reference farm (`~/Downloads/references`) is a large collection of git
repositories used as read-only research material by the coding agent. It was
built as a set of ordinary full clones. This note records why that shape is
expensive, what the audit of the current farm actually found, and the tooling
in this folder that converts it to bare mirrors and keeps them useful for deep
history search.

## TL;DR

- A working tree is **pure overhead** for reference material: every history and
  pickaxe query works against a bare repo, but a checkout multiplies the file
  count and the disk.
- The concrete cost is not disk alone: podman's `z,U` mount options
  (`lib/workload-render.jq`) recursively relabel + idmap **every file** of the
  bind-mounted tree on **every** container launch. The farm measured
  **1,661,492 files / ~296 GB**, which is ~39 s of dead startup time.
- A bare mirror keeps the identical refs/history in a handful of packfiles and
  needs no checkout. Migrating 778 clones drops the file count by orders of
  magnitude and makes the farm directly servable.
- Deep search (`git log -S`/`-G`) works on bare repos and gets dramatically
  faster with a commit-graph written with `--changed-paths` (Bloom filters) —
  provided the search is path-limited.

## What a non-bare clone costs

### 1. File count is the container cost, not bytes

Podman binds the source tree with `:z,U`:

- `z` = shared SELinux relabel — walks the tree and `lsetxattr`s files;
- `U` = idmap/chown — walks the tree again (cheap only where idmapped mounts
  apply).

Both are O(#files), on **every** launch. A checkout of a repo with 100k files
costs 100k syscalls before the container even starts; a bare repo of the same
project costs one packfile + refs. This is why the reference mirror was the
single largest `coding-agent/run.mjs` startup cost while the HF cache (823
files) and the repo itself were noise.

### 2. A checkout duplicates what the objects already contain

Git's object store is already zlib/delta compressed. The working tree is a
second, uncompressed copy of one revision. For reference material that is never
edited, that copy buys nothing.

### 3. History search does not need a checkout

Every question that matters for research runs on a bare repo:

```sh
git -C repo.git grep -n 'pattern' HEAD          # current tree
git -C repo.git log --all -S'literal' -p        # pickaxe (content change)
git -C repo.git log --all --pickaxe-regex -S're' -p
git -C repo.git log --all -G'diff-regex' -p     # pickaxe on diff text
```

### 4. Serving wants bare

`git daemon --export-all` and `git http-backend` are built around bare/mirror
repos; a checkout is the wrong primitive to serve read-only. Bare mirrors also
make on-demand working copies cheap via `git worktree add` (the object store is
shared, so it is local and instant).

### 5. Maintenance shape

A non-bare clone has a checked-out branch, remote-tracking refs, and a
`git fetch` that by default does **not** prune deleted upstream branches. A
mirror (`clone --mirror`, refspec `+refs/*:refs/*`, `remote.origin.mirror=true`)
is an exact replica by construction: fetch prunes refs upstream deleted. That
is the alignment model the maintenance script relies on.

## The observed farm (from `./node-run.sh git/audit.mjs`)

At the time of writing: **778 repos**, **777 from github.com**, **1 with no
origin**. The tree is not a clean two-level layout — the audit surfaces five
classes of anomaly:

| Class                                                    | Count | Examples                                                                                              |
| -------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------- |
| Nested repos (a repo inside another repo's working tree) | 37    | `github/duckdb/duckdb`, … (the `duckdb` "owner" dir is itself a repo)                                 |
| Nonstandard path (not `github/<owner>/<repo>`)           | 2     | `github/duckdb`, `github/duckdb-web`                                                                  |
| Path/origin mismatch                                     | 2     | `github/empjustine/agentcontainerOLD/agentcontainer{2,3}` → both point at `empjustine/agentcontainer` |
| No upstream                                              | 1     | `github/empjustine/temporary-previous-workspace`                                                      |
| Duplicate origins                                        | 3     | `duckdb/duckdb`, `duckdb/duckdb-web`, `empjustine/agentcontainer` each present twice                  |

Consequences the tooling must respect:

- Discovery must **not** stop at the first `.git` it finds, or it misses the 37
  nested repos (`findCloneRoots` keeps descending).
- Mirrors must go to a **separate root** (`--dest`, default `<root>-bare`).
  A mirror placed beside `github/duckdb` would live inside that clone's working
  tree and be destroyed when the original is deleted.
- `--only`/`--exclude` globs let a known-bad entry be skipped without editing
  the farm. These anomalies look like mistakes, so they are good candidates to
  exclude (or fix by hand) before a mass migration.

## Tooling

All three are standalone: the copy unit is `git/` alone
(`docs/architecture.md`, docs/d113), they log through this folder's own
`lib/log.mjs`, and the `.sh` shims run the repo-pinned node via the repo-root
`node-run.sh` (docs/d138).

### `./node-run.sh git/audit.mjs` — report anomalies

```sh
./node-run.sh git/audit.mjs [--root DIR] [--max-depth N]
```

The JSON report goes to stdout, the summary/warnings to stderr. Every repo also
gets `git status --porcelain` and a detached-HEAD check, so `detached`/`dirty`
are always in the report rather than behind a thorough-flag people forget to
pass (docs/d060).

### `./node-run.sh git/migrate-to-bare.mjs` — convert clones to bare mirrors

```sh
./node-run.sh git/migrate-to-bare.mjs [--root DIR] [--dest DIR] [--jobs N] [--max-depth N] \
                 [--redownload] [--delete-originals] [--force] \
                 [--only GLOB]... [--exclude GLOB]
```

- Default: **local** conversion, no network — `git clone --mirror --local`
  from the existing `.git` (hardlinking objects, so fast and near-space-free
  on the same filesystem), then `origin` is re-pointed at the real upstream
  captured from the old clone.
- `--redownload`: `git clone --mirror` from upstream instead.
- Shallow clones are **always** re-downloaded: a mirror of a shallow clone is
  still shallow, which defeats deep pickaxe.
- Originals are **kept** by default; `--delete-originals` removes each source
  clone after a successful convert. Because mirrors live in `--dest`, that
  delete cannot take a mirror with it (the reason for the parallel root).
- Every conversion runs `git fsck --connectivity-only` before it counts as
  converted — and before `--delete-originals` may remove the only working copy
  (docs/d060).

### `./node-run.sh git/fold-back.mjs` — fold full clones back into mirrors

`docs/d301` owns the classification and safety contract this entry implements.

```sh
./node-run.sh git/fold-back.mjs [--root DIR] [--mirrors DIR] [--jobs N] \
                                [--max-depth N] [--apply] [--json] \
                                [--only GLOB]... [--exclude GLOB]...
```

- The full-clone root defaults to `~/gruponosrms` and the bare-mirror root to
  `~/refs-gruponos-gruponosrms`; `--root` and `--mirrors` override them.
- The default is a dry run; `--apply` performs the actions.
- `prune` removes a clone whose checkout has no staged, unstaged, untracked
  or ignored files, no stash, and whose local branches and tags are all
  contained in its matching bare mirror. The mirror is re-verified immediately
  before removal.
- `orphan-empty` preserves a clean clone that is not fully in the mirror: it
  keeps `.git` (every branch, tag, stash and detached HEAD's commit) and
  points HEAD at a root empty-tree commit on `fold-back/orphan-empty`, then
  resets the checkout so no working-tree files remain.
- `leave` never touches a clone with staged, unstaged, untracked or ignored
  files, a nested clone, or a previous fold-back orphan.
- Mirror lookup tries the parallel `group/repo.git` path first, then a
  normalized origin-URL match across the mirror root.

### `./git/maintain.sh` — align + optimize

```sh
./git/maintain.sh [--root DIR] [--jobs N] [--max-depth N] \
                  [--no-fetch] [--no-optimize] [--deep-optimize] \
                  [--min-interval SECONDS] \
                  [--only GLOB]... [--exclude GLOB]
```

Farm roots WSL2 mishandles (non-NTFS filesystems, non-local UNC paths) had a
Windows-side entry, `git\maintain.ps1` (docs/d062) — deleted
after measuring poor throughput and worse space efficiency against
the same maintenance inside WSL2 (docs/d162), so `./git/maintain.sh` is the only entry; the
deleted script is recoverable from this repository's history.

1. **Align**: `git remote update --prune` (mirror refspec ⇒ exact replica).
2. **Optimize**:
   ```sh
   git repack -adb --write-bitmap-index
   git commit-graph write --reachable --changed-paths
   ```
   plus `core.commitGraph`, `gc.writeCommitGraph`, `fetch.writeCommitGraph` so
   later fetches keep the graph current.
3. **Deep** (opt-in `--deep-optimize`): `git gc --aggressive`, then the
   Optimize sequence again. The forced delta recomputation (window/depth 250)
   is the one thing that shrinks slow-moving mirrors on cold storage; delta
   reuse makes it compose with the routine pass rather than conflict, and the
   re-run pins the pickaxe accelerators gc alone does not guarantee. Hours per
   farm — targeted runs, not every sweep (docs/d089).

The default `--root` is the farm itself (`~/Downloads/references`), and
discovery is by shape, so every forge mirror under it is maintained whatever
its host (`github.com`, `codeberg.org`, `git.sr.ht`, GitLab subgroups, …).
`--only 'codeberg.org/**'` narrows a run to one host if wanted.

Scheduling is **by host**, not by mirror: mirrors are grouped by the host of
their `remote.origin.url` (mirrors with no upstream join one local bucket),
and one worker owns one host at a time, so a host never has two jobs in
flight — the concurrency shape the software-forge tenant rate-limits anyway
(docs/d044, docs/d076). `--jobs N` caps how many hosts work at once
(default: every discovered host); different hosts still run in parallel.

Upstream fetches are **paced per host**. Unset, every fetch is followed by
1 s of idle before the next fetch on that host; a software-forge host gets
30 s instead — half the original 60 s, because by-host scheduling also rules
out same-host overlap; the tenant still rate-limits even a fully serial sweep
(docs/d044, docs/d076).
`--min-interval S` overrides both the number and the scope (it paces every
upstream fetch), which is the maintainer's counterpart of
`-vbs-mirror-all.sh`'s `--throttle`. Because the gate only wraps the network
phase of each host's own queue, the local `repack`/`commit-graph` work of
other hosts keeps running concurrently.

`git maintenance start` is deliberately not used — it installs a background
timer the operator cannot see; this script is the explicit replacement.

## Pickaxe: how to actually get the speedup

The Bloom filters written by `--changed-paths` answer _"did this commit touch
path P?"_. They accelerate a **path-limited** search:

```sh
git -C repo.git log --all -S'needle' -- path/to/file     # filters apply
git -C repo.git log --all -G'regex' -- 'src/**'          # filters apply
git -C repo.git log --all -S'needle'                     # no pathspec: filters cannot help
```

Other properties worth remembering:

- `-S` (pickaxe) needs the **blobs**, so a partial/blobless clone destroys it —
  keep full objects, or run the search server-side. The measured cost of every
  alternative layout is d253.
- Shallow clones lose deep history — never migrate them as-is.
- `repack -adb` + the commit graph also speed `git log`, `git blame` and
  `rev-list`, so the maintenance pass is not pickaxe-specific.

## Not handled

- **Submodule contents**: a submodule's `.git` is a file, so discovery ignores
  it. A `--redownload` restores the superproject refs but not submodule
  objects.
- **Git LFS**: LFS pointers are mirrored; LFS objects are a separate store.
- **Un-pushed work**: mirror mode prunes refs upstream does not have. This farm
  is read-only reference material; do not run the maintenance script against a
  clone holding un-pushed branches.
- **Non-git trees** under the root (`books-com.springer`, `kiwix`) are simply
  not discovered; the audit reports them only as absent from the repo count.

## Serving

[d043](../docs/d043-cross-repo-reference-search.md) owns the serving/search
layer this note deferred: a Zoekt index over the mirrors for fast cross-repo /
cross-branch regex search, and a blob-addressed embedding index for semantic
search. Both run as host-side services reached over the network (the runner
already uses `workload_network host`), so the farm does not come back as a
bind mount and the `z,U` startup cost does not return.

Indexing is **opt-in**: nothing is indexed until a repo looks interesting, at
which point `./node-run.sh git/search-references.mjs index --only 'github.com/<o>/<r>.git'`
builds just that repo's shard. New mirrors are added with `./git/-forge-mirror.sh <url>` — any https forge
(GitHub, Codeberg, sr.ht, GitLab subgroups), keyed by host, trailing `.git`
optional (idempotent; re-runs align) — then optimized by `./git/maintain.sh`.
