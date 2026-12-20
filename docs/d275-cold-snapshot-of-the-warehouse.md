---
id: d275
type: module-design
status: active
title: "d275 — a cold snapshot of the warehouse: one zstd parquet file per table, verified by its own manifest"
parent: datalakehouse
depends-on: [d203, d274]
references: [d173, d177, d217, d221, d288]
tags: ["datalakehouse", "motherduck", "parquet", "zstd", "backup", "storage", "cold-tier"]
---

# d275 — the cold snapshot

> **Superseded in part (docs/d288).** The default run now covers `md:agent`
> and `md:atuin`; a missing or failed table aborts instead of being skipped;
> empty tables export as empty parquet files; files live under `<db>/`; and
> `<exports>/current` is the atomic latest-success pointer.

This record decides how the warehouse is copied out to a local file that can
survive the account: one zstd parquet file per table, ordered for compression,
published with a manifest that carries the row count, the byte size, the hash and
the write order. It covers the measured sizes, what the sort buys and costs, what
a restore can and cannot reproduce, and why nothing is dropped to save bytes. It
is not the retention rule and it is not a second archive: the local store a
reader queries in place is d203's pending task, and it is optimized for the
opposite — this file is the smallest copy that survives the account, restored
before it is read.

## Status

Active. `datalakehouse/cold-export.mjs` writes
`<exports>/snapshot-<UTC stamp>-<pid>/{<db>/<schema>.<table>.parquet,manifest.json}`
by publishing a staging directory with one rename, updates
`<exports>/current` only after every file is verified, and verifies each file
against its own row count before the manifest is written. The snapshot is a
copy, not a tier: nothing reads it in production, and the hot/cold split of d173
remains the browsing store's design.

## Problem

MotherDuck bills managed storage, failsafe included (d203), so the backup cannot
be a dump of the live tables with their version history — and it cannot be a
promise either. A file that is written and never checked is not a backup; the
only failure mode that matters is the one discovered during a restore. The
warehouse is also the single copy of the session archive, so "the account is
gone" and "the file is half-written" both have to be answered by the same
artefact.

## The export

- **One parquet file per table**, written by `COPY (SELECT … ORDER BY …) TO`
  inside the MotherDuck session, so the compressed result is what crosses the
  wire rather than the live rows.
- **zstd, not the live tables' encoding.** d203 measured the live
  `mdw.pi.entry` at 577 MB active for 511 MB of payload text, with the payload
  column stored as an _uncompressed_ overflow string — a long JSON value in one
  string gives a codec nothing to work with. In parquet it becomes one column of
  one row group, and that is where the 5–8× d203 measured comes from.
- **Ordered by the key a reader sorts by** (`session_id, ts, id`; `source,
  session_id, ts, id` for the harness tables). This is the compression lever and
  the reason it is recorded in the manifest: a restore that re-sorts differently
  produces a different file, so an unrecorded order would make the hash
  incomparable.
- **Published by rename**, the landing zone's rule (`datalakehouse/elt`): a
  visible snapshot is a complete one, and its manifest describes files that are
  already there. `<exports>/current` moves onto that snapshot only after the
  rename, through a temporary symlink and `rename(2)`.
- **Verified before publication**: each parquet is read back and counted. An
  empty table is a complete file with `rows: 0`, while a missing or unreadable
  table aborts the run. The manifest carries `format`, `generated_at`, the
  `sources` list, and per table `source`, `table`, `file`, `rows`, `bytes` and
  `sha256`.
- **A table that is absent is a failed backup**, not a skip: an unattended run
  must not call a partial export complete. An empty table still exports as an
  empty parquet file.

## Measured

On a local DuckDB 1.5.6 replica built to the shape d203 measured (payload text
carrying messages with a content array), by `cold-export.mjs` itself:

| case                                                        | text bytes | parquet zstd | ratio |
| ----------------------------------------------------------- | ---------- | ------------ | ----- |
| 20 000 rows, repetitive payloads (repeated sample sentence) | 59 608 890 | 572 898      | 104×  |
| 2 000 rows, high-entropy payloads (random hex)              | 6 342 890  | 3 226 042    | 1.97× |
| 20 000 rows, shuffled then exported in key order            | 59 608 890 | 572 898      | 104×  |
| 20 000 rows, shuffled and exported in arrival order         | 59 608 890 | 840 524      | 71×   |

The two synthetic cases bracket the real one, and neither is the production
number: repeated content is the ceiling, random hex is the floor, and real
transcripts sit nearer the ceiling because keys, roles, tool names and natural
language all repeat. d203's production measurement (5–8× on the live table) stays
the real-world anchor for what a snapshot of `md:agent` costs.

The last two rows are the sort lever, and they are the honest version of it: on
rows already clustered by key the order changes nothing (573 KB either way),
while on interleaved rows — which is what ingestion actually leaves behind, since
sessions arrive across files — ordering saves **1.47×** (840 524 → 572 898
bytes).

Restore was exercised, not assumed: `INSERT INTO mdw.restored SELECT * FROM
read_parquet('<pi_entry>.parquet')` over the 20 000-row replica returned 20 000
rows and an empty `EXCEPT` against the original.

## What a restore can and cannot reproduce

- **It can**: every row, column for column, including `payload` verbatim and
  `row_hash` — so a restored warehouse keeps its change detection, and a
  re-landed batch still answers "already there" rather than rewriting everything.
- **It cannot**: the revision history the archive never stored. d274's
  `rev`-keyed tables do not exist, so the rows inside
  `<spool>.changed.ndjson` are not in any table and are not in the snapshot;
  nothing collapses them today, because those rows carry the content the archive
  declined.
- **It cannot** reproduce failsafe, and that is the point: the snapshot is the
  live generation only. A restore is therefore a _new_ database, not a rollback
  to a point in time — there is no version history to roll back to, by d203's
  design.

## Incremental exports

A full snapshot is small enough (the table above, and d203's 5–8×) that a weekly
full export is the default, and the manifest's `sha256` makes "unchanged since
last week" a comparison rather than a re-derivation. A delta export is
`dump=delta` through the landing zone (`datalakehouse/elt`), keyed on the same
natural keys: the zone already defines a batch as an immutable file with a
payload hash, and `transform.py`'s dedupe is "newest ledger sequence wins". This
record does not build the delta leg; it states that the delta belongs there
rather than in a second export format.

## What this record does not decide

- **Retention of the snapshots.** Nothing prunes them; the directory grows by one
  full copy per run, and the rule that removes an old one is the operator's.
- **Where they live.** The default is
  `$XDG_DATA_HOME/managed-warehouse/exports`; a second host or an offsite copy is a
  transport decision this record leaves open.
- **The changed queue and the dead letter in the snapshot.** They are beside the
  spool, not in the warehouse, and nothing exports them yet.

## Verification

`datalakehouse/cold-export.test.sh` drives the script against a local DuckDB
database with the `md:` attach rewritten (no token, no network): a snapshot is
published, its manifest matches the files it names, a re-read of each parquet
returns the manifest's row count, `--dry` writes nothing, a missing table fails
the run, and `<exports>/current` stays on the previous snapshot when an export
fails. The measurements above came from the same script on a replica built to
d203's shape.
