---
id: d253
type: module-design
status: done
title: "d253 — pack compaction and cold storage: measured costs of columnar metadata, raw-blob stores, and range-read packs"
parent: git
depends-on: [d089]
references: [git, git-non-bare-issues, d043, d044, d089, d175]
tags: ["git", "mirrors", "packs", "columnar", "object-storage", "research"]
---

# d253 — pack compaction and cold storage

This record answers whether the reference farm's packs are the wrong storage for
a size-constrained cold tier. It covers the farm's actual shape, the two
proposals that prompted the question (columnar metadata for trees and commits,
blobs raw in a read-only image with rolling-hash dedup and zstd), and the
range-read question behind "a pack in object storage". The finding is
three-part: columnar metadata is 2.9× smaller but caps at the metadata share of
the bytes and has no git reader; a raw-blob store loses to delta compression at
equal write cost; and the pack is already nearly range-readable, so the missing
piece is a chain index rather than a new format.

## Status

Investigation closed on 2026-11-29. No farm entry changed and no format is adopted; this
record and the pointers to it are the whole diff. Measurements ran on copies under `/tmp`, removed afterwards; the
`zstd` 1.5.7 and `borg` 1.4.0 packages were installed for the tests.

## The farm this question is about

| quantity      | measured                                                            |
| ------------- | ------------------------------------------------------------------- |
| mirrors       | 1,434 bare, 132.9 GiB of git objects                                |
| concentration | top 14 mirrors 40.8 GiB (31%); top 143 105.6 GiB (79%)              |
| long tail     | 808 mirrors under 10 MiB, 1.9 GiB in total (1.4%)                   |
| recency       | 1,431 of 1,434 packs younger than 30 days                           |
| by host       | github.com 131.3 GiB; the other 18 hosts about 1.6 GiB              |
| non-git       | kiwix 181.8 GiB (167 GiB of wikipedia ZIM), springer books 19.5 GiB |

The farm is hot. "Cold storage" describes the disk — its size and cost — not an
access pattern, and that distinction decides most of what follows: a write-once
image and a monthly fetch cadence are incompatible, and every saving that
depends on rarely reading a mirror is not a saving this farm can collect.

## Method

- Metadata share: `git rev-list --objects --all --filter=blob:none | git
  pack-objects --stdout`, compared against the on-disk pack of the same
  repository.
- Columnar export: a two-pass Python writer over `git cat-file --batch`,
  emitting dictionary-coded names and entry OIDs, varint ids, mode bytes and
  tree counts, and for commits the tree, parent, author, committer, timezone and
  message columns; each column compressed with `zstd -19 --long=27`, plus the
  24-byte oid-to-row address index a reader needs.
- Blob encodings: `git clone --mirror --no-local` for the pack, `zstd`
  long-mode and fixed-frame streams over the concatenated unique blob content,
  `borg` for a rolling-hash content-addressed store, and `xz` as the ratio
  ceiling.
- Pack geometry: `git verify-pack -v` over the farm's own packs, with each
  object's chain walked to its base.
- Depth cost: `git repack -adb --window=250 --depth=N` on copies.

Test repositories: `codeberg.org/comaps/comaps` (56,656 blobs, 2.51 GiB of
unique blob content, 208 MiB pack), `python/cpython` (2.79M objects,
1.79 GiB), `ClickHouse/ClickHouse` (5.0M objects, 2.83 GiB),
`kubernetes/kubernetes` (2.26 GiB).

## Findings

### Metadata is a small part of the pack

| repository | pack          | trees + commits | share |
| ---------- | ------------- | --------------- | ----- |
| comaps     | 2,130,028 KiB | 9,456 KiB       | 4.4%  |
| kubernetes | 2,369,404 KiB | 298,168 KiB     | 12.6% |
| cpython    | 1,876,416 KiB | 342,688 KiB     | 18.3% |
| ClickHouse | 2,964,208 KiB | 594,048 KiB     | 20.0% |

The metadata column of this table is the entire addressable budget for a
columnar store, and it lands between 4% and 20% of the bytes. A 2.9× win inside
that budget removes about 3% to 13% of a repository's pack, or roughly 4 GiB to
17 GiB of the farm — less than the 41 GiB held by fourteen mirrors that a
retention decision can drop outright.

### Columnar trees and commits are 2.9× smaller

| store                                     | git pack  | columnar                                           |
| ----------------------------------------- | --------- | -------------------------------------------------- |
| trees, 1,502,760 objects / 158.5M entries | 145.6 MiB | 49.4 MiB columns + 31.1 MiB index = **80.5 MiB**   |
| commits, 604,766                          | 197.1 MiB | 23.1 MiB columns + about 13 MiB index = **36 MiB** |
| metadata total                            | 342.7 MiB | **117 MiB**                                        |

A pack pays a 20-byte identity and an index entry per object and keeps the delta
chain; a column store pays dictionary ids and bit-packed integers, and the
string columns collapse hardest — what `git`'s own `commit-graph` already
exploits for the graph half of a commit (43.6 MiB for cpython, 53.7 MiB for
ClickHouse, written by the optimize pass of d089).

The export is not free twice over. It needs a full pass over every object, and
its dictionaries are global: an incremental fetch cannot extend them without
losing the compression that made the format attractive, and appending a row
group per fetch fragments exactly the long-range matches a columnar store
depends on. The encode itself is cheap once written in C — the prototype
processed 158.5M tree entries in about four minutes in Python.

### A raw-blob store loses to delta compression at equal write cost

Unique blob content of comaps, 2.51 GiB, against five alternatives:

| encoding                              | size        | write time |
| ------------------------------------- | ----------- | ---------- |
| git pack, delta + zlib (from scratch) | 213 MiB     | **5.8 s**  |
| zstd -3, long mode, single stream     | 243 MiB     | 2.0 s      |
| zstd -9, long mode, single stream     | 214 MiB     | 4.0 s      |
| zstd -19, long mode, single stream    | 176.7 MiB   | 86 s       |
| borg: rolling-hash chunks + zstd -19  | **364 MiB** | 743 s      |
| xz -9e, 1 GiB dictionary              | 138.2 MiB   | 774 s      |

Per-object compression without deltas is the baseline for any "blobs raw"
design: `pack-objects --window=0` stores the same repository in 663 MiB, 3.1×
the delta pack. The borg row is the proposal's storage layer measured directly —
rolling-hash dedup plus zstd — and it is 79% larger than the pack at 128× the
write cost, because git already deduplicates identical content by content
address and the remaining gain is near-duplicate content, which is what delta
chains are for. Only a single stream over the whole set wins, by 13% to 32% off
the pack's blob region, at 15× to 133× the write cost, with no random access at
all.

The same asymmetry sinks the read argument: zstd and xz decode at about
430 MB/s, so decode is not the cost; chain traversal and scan volume are.

### Seekable framing costs more than it saves

The same 2.51 GiB, compressed at frame sizes a seekable format can address:

| encoding                      | size      |
| ----------------------------- | --------- |
| single stream, zstd -19, long | 176.7 MiB |
| 8 MiB frames, zstd -19        | 317.5 MiB |
| 8 MiB frames, zstd -9         | 374.5 MiB |
| 1 MiB frames, zstd -19        | 381.0 MiB |

Framing removes the cross-version window the single stream depends on, and the
result is 56% larger than the pack before any index exists. A seekable codec is
the right layer for a new archive format and the wrong layer for a pack, whose
objects are already individually addressable.

### The pack is already close to range-readable

| quantity                                        | comaps              | cpython             |
| ----------------------------------------------- | ------------------- | ------------------- |
| bytes to read one random object, bases included | median 1.0 KiB      | median 2.8 KiB      |
| p95 / max chain                                 | 42.6 KiB / 14.8 MiB | 48.6 KiB / 41.0 MiB |
| ranges per object                               | median 3, max 49    | median 8, max 51    |
| delta base within 64 KiB of the object          | 88.5%               | 91.7%               |
| base distance p95                               | 143 MiB             | 70 MiB              |

A block cache of 64 KiB to 1 MiB collapses the median chain into one or two
range requests, so the layout is not what blocks object storage. What blocks it
is that git has no client for it: a pack must be a local file, the object
database discovers a delta's base only by reading the delta header and walking,
and `.idx` gives object identity but never a chain. The missing artifact is a
per-object base map, not a better compressor.

### A range-read client's local state is about 8% of the pack

| file           | ClickHouse      | cpython         |
| -------------- | --------------- | --------------- |
| `.idx`         | 142.4 MiB       | 74.6 MiB        |
| `.rev`         | 19.1 MiB        | 10.7 MiB        |
| `.bitmap`      | 33.4 MiB        | 14.5 MiB        |
| `commit-graph` | 53.7 MiB        | 43.6 MiB        |
| total / share  | 249.6 MiB, 8.4% | 143.4 MiB, 7.8% |

The `.idx` is the fat piece and the only one that could shrink by prefix
sharding, at the cost of one more round trip for a cold identity. A chain map
adds about 6 to 12 bytes per object on top — roughly 30 MiB for cpython's 2.8M
objects and 55 MiB for ClickHouse's 5M — which is the scale of `.rev`, not of
`.idx`.

### Shortening chains is the wrong way to make them addressable

`repack -adb --window=250 --depth=N` on copies:

| repository | depth 50    | depth 2             | depth 1             |
| ---------- | ----------- | ------------------- | ------------------- |
| comaps     | 208.1 MiB   | 254.2 MiB (1.22×)   | 309.7 MiB (1.49×)   |
| cpython    | 1,832.7 MiB | 3,409.9 MiB (1.86×) | 5,140.8 MiB (2.80×) |

Deep chains carry 2.8× of cpython's compression. A pack laid out for two range
requests per object pays for that in bytes; indexing the chains pays in a
sidecar instead, which is the cheaper trade at these sizes.

### A scan is not a random read

ClickHouse, 5.0M objects: an object-header scan costs 6.4 s, `rev-list
--count` over 626,252 commits 1.0 s, a path-limited pickaxe 0.5 s (bitmaps and
Bloom filters), and a pickaxe without a pathspec 5m36s — it reads all 71 GiB of
blob content. Object storage turns the price of that last query into 71 GiB of
GETs; it does not change its shape. The farm's answer to scans is the Zoekt
index (d043), and nothing in this record changes that.

## Decision

Packs remain the store, and no new format enters the farm.

- `--deep-optimize` stays a targeted run (d089). Its forced repack measured
  13m05s for a 2.4 GiB repository and changed the size by 0.007%; the 5.8 s
  from-scratch build is the number that describes the write path, and it is
  already at about 430 MB/s of content.
- Metadata stays in git's own side files. `commit-graph`, `.rev` and
  `.bitmap` are the columnar layer this tree already runs, and the tools in
  the folder read the farm through git, which consumes them natively (d099, d043,
  d229).
- A columnar metadata store is worth building only as a sidecar index beside
  the packs — the shape d043 chose for content — or as the format of a frozen
  replica that is never fetched into. As the git store it forfeits `-S`,
  `git grep`, and every consumer's ability to read the farm.
- A range-read layer, if one is ever built, needs four pieces and no codec
  change: a `pack-*.chain` sidecar (base offset, depth and chain length per
  object), a block-cache object-database backend with 64 KiB to 1 MiB blocks
  over multiplexed range requests, prefetch by tree, and a local `.idx`,
  `.rev` and chain map — the 8% this record measured. zlib stays; a zstd move
  belongs inside the pack as a per-object codec, never as a stream or a frame.

## Rejected alternatives

- **Columnar as the git store.** The 2.9× is real, but it applies to 4% to 20%
  of the bytes, the dictionaries need a full pass per update, and no reader in
  the tree speaks the format.
- **A read-only blob image (erofs, squashfs) with rolling-hash dedup.** Both
  formats compress per block and deduplicate at whole-file granularity;
  rolling-hash dedup is a store above them, measured at 364 MiB and 743 s for a
  208 MiB pack. Both are read-only images rebuilt whole, against a farm whose
  mirrors are fetched monthly, and neither mounts on the work machine's NTFS
  profile (d044).
- **Seekable or indexed zstd.** 56% to 88% larger than the pack's blob
  region at the frame sizes that make seeking meaningful.
- **Depth-truncated packs.** 1.49× on comaps and 2.80× on cpython, justified
  only for a client that cannot walk a chain at all.

## Prior art

The lesson across these is consistent: object granularity plus a cache, never a
whole-pack stream.

- **JGit DFS** reads pack regions through `DfsPackFile` and `DfsBlockCache`
  with a reverse index for offset-to-object lookup; a cloud backend supplies the
  read channel, and whether it maps to HTTP ranges is the backend's decision.
  The read model is verified against the JGit wiki; a shipped S3 range backend is
  not.
- **Protocol-v2 `packfile-uris`** offloads a whole pack to a CDN — the failure
  mode this record is about.
- **Promisor and partial clone** are object-granular but negotiated per fetch:
  right for a checkout, wrong for a scan.
- **GVFS/Scalar and Sapling/EdenFS** fetch objects on demand with directory
  prefetch.
- **Xet** is a chunk content-addressed store above git — the production form of
  the dedup half of the original proposal.

## What would reopen this

- The columnar measurement ran on cpython. A ClickHouse-sized history doubles
  the metadata share and would strengthen or weaken the 2.9×.
- The chain map is estimated, not built. A benchmark of range reads with
  multiplexed batching against a local pack read is the experiment that decides
  the range-read layer.
- Partial-clone filter support on the work machine's software-forge tenant is
  unverified; if the tenant rejects filters, "store less per mirror" is not
  available there at all.
- The folder's disk is dominated by non-git trees — 167 GiB of wikipedia ZIM
  against 132.9 GiB of git — so a storage question about this farm may be a
  question about kiwix, which d043 already excludes from the reference index.

## Reproduction

```sh
# metadata share of a pack
git -C R rev-list --objects --all --filter=blob:none | git -C R pack-objects --stdout | wc -c

# chain geometry
git -C R verify-pack -v objects/pack/*.idx

# write/space frontier on the unique blob content
git -C R cat-file --batch < blobs.oids > blobs.stream
zstd -19 --long=27 -T0 -c blobs.stream | wc -c
borg create --compression zstd,19 ::blobs blobs.stream

# seekable framing cost
split -b 8M blobs.stream fr/f. && find fr -name 'f.*[0-9]' -exec zstd -19 -f {} +
```
