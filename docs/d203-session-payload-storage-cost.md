---
id: d203
type: module-design
status: active
title: "d203 — session payload storage: failsafe churn, not JSON shape, owns the 5.6 GB, and zstd Parquet is the compression lever"
parent: datalakehouse
depends-on: [d167, d184]
references: [d046, d179, d180, d181]
tags:
  [
    "datalakehouse",
    "sessions",
    "motherduck",
    "storage",
    "failsafe",
    "parquet",
    "zstd",
    "json",
    "compression",
  ]
---

# d203 — session payload storage

This record measures where the `md:agent` warehouse spends its bytes and tests the two storage changes the session leg could make: split `message.content[]` into typed columns, or move the payload to zstd Parquet. It covers the measured byte breakdown, MotherDuck's billing unit, the first-write-wins upsert that is now in force, and the pending local cold tier; it does not migrate rows. The reader is whoever owns the session sync or the warehouse budget. The finding is that most of the 5.6 GB is failsafe from repeated upserts, splitting the JSON does not reduce MotherDuck's native storage, and zstd Parquet is roughly five to eight times smaller than the live table — the encoding d275's snapshot now uses.

## Status

Active — the entry and session upserts now use first-write-wins (`ON CONFLICT DO NOTHING`), so the failsafe growth described here stops. The **local** cold tier is a pending task (below); the cloud-side copy is d275's snapshot, shipped as `./datalakehouse/cold-export.sh`, so the archive half of this record is no longer open. The cloud `md:agent` stays the canonical source of data; every ingest leg is append-only, as a data-diode implementation. `md:agent` is the largest user database in MotherDuck at roughly 1.4 GB, and its size and speed are acceptable for now. The measured snapshot is `md:agent` on 2026-11-15.

## The measured shape

| fact                                    | value                  |
| --------------------------------------- | ---------------------- |
| rows in `mdw.pi.entry`                  | 153,893                |
| sessions in `mdw.pi.session`            | 849                    |
| payload text, summed                    | 511,144,106 characters |
| MotherDuck `active_bytes`               | 577,515,520            |
| MotherDuck `failsafe_bytes`             | 5,007,577,088          |
| historical and retained-for-clone bytes | 0                      |
| total managed bytes                     | 5,585,092,608          |
| failsafe / active                       | 8.67                   |

The payload is the active table: `payload::VARCHAR` sums to 511 MB and `active_bytes` is 577 MB. The 5.6 GB figure is not the payload's live size. Failsafe is 89.6% of it.

The message rows carry almost all of the payload: 149,534 `message` rows hold 495,475,605 of the 511,144,106 characters. Inside those rows, `message.content` is 375,200,979 characters across 245,239 parts:

| content part | parts   | characters  | largest   |
| ------------ | ------- | ----------- | --------- |
| `text`       | 112,671 | 176,891,968 | 183,445   |
| `thinking`   | 55,157  | 129,413,021 | 797,464   |
| `toolCall`   | 77,400  | 63,957,344  | 188,471   |
| `image`      | 11      | 4,543,025   | 1,071,561 |

The `thinking` parts alone carry 97.3 MB in the `thinking` field. The tool-call arguments carry 57.2 MB. Both are larger than the payload's JSON punctuation, so a compression choice matters more than a field-count choice.

## The billing unit

MotherDuck bills average daily managed storage, compressed on disk. The billed total includes active, historical, retained-for-clone, and failsafe bytes. Failsafe is system-managed recovery data retained after a version is no longer referenced; the standard retention is seven days, and a transient database holds one day. The plan's storage allowance is measured against that total.

The billing answer is therefore: **compressed managed bytes, not the uncompressed logical size**. The current 5.6 GB is already the compressed managed total, and 5.0 GB of it is old versions.

## Why failsafe dominates

Both sync paths write the entry table with `INSERT ... ON CONFLICT DO UPDATE`, and the conflict target is the whole row. The sync re-posts every parsed row on every run, and the daemon re-reads its spool. A run that changes nothing still writes a new row version, because the verb is an update, not a comparison. DuckDB stores the new version and moves the old one to failsafe.

The arithmetic matches that shape. `failsafe_bytes` is 8.67 times `active_bytes`; the live table is one generation, so the total is about 9.7 active-sized generations: the live one plus 8.7 old copies. A seven-day failsafe window and roughly nine sync runs in that window are enough to produce the 5.6 GB total without any payload growth.

`session_file` makes the churn worse than a pure no-op. The same session has a different path inside a sandbox and on the host, and the path is a column on the entry row. An entry that is byte-identical in every other field still differs in `session_file`, so even a value-comparing update would rewrite it.

## The JSON column is not compressed natively

`PRAGMA storage_info('pi.entry')` reports the `payload` column as `Uncompressed`, with 1,629 overflow string blocks. DuckDB stores a long JSON value as an overflow string, and the overflow blocks are not dictionary-, FSST-, or zstd-compressed. The local copy of the same rows is 584 MiB for 511 MB of payload text, which is the expected one-to-one shape.

The JSON nesting is therefore not the reason the active table is 577 MB. It is the reason native compression is unavailable: one long string per row gives the codecs nothing to work with.

## Splitting the content array

The split was measured on a local DuckDB 1.5.6 copy of the whole table:

- `entry_meta` — every row, with `message.content` removed from the payload;
- `content` — one row per content part, with `part_type`, `text`, `thinking`, `thinking_signature`, `tool_call_id`, `tool_name`, `arguments`, `image_data`, and `image_mime` as typed columns.

| shape                                | bytes       |
| ------------------------------------ | ----------- |
| current table, native DuckDB         | 584 MiB     |
| split tables, native DuckDB          | 589 MiB     |
| current table, Parquet zstd level 3  | 118,109,553 |
| split tables, Parquet zstd level 3   | 113,314,362 |
| current table, Parquet zstd level 9  | 91,296,262  |
| current table, Parquet zstd level 19 | 72,844,932  |

The split does not claw back native storage. It is 1% larger there, because the text and thinking fields are still long strings and the part table adds row and validity overhead. The split is 4% smaller in Parquet, where zstd already removes the repeated JSON keys, and it enables column pruning: a text-only query does not read `thinking` or `arguments`.

The compression lever is zstd, not shredding. Parquet at level 9 is 6.3 times smaller than the active table; level 19 is 7.9 times smaller. The writer pays for that: one 500 MB corpus took 6.4 seconds at level 9 and 140 seconds at level 19 on the measurement host.

## Offline zstd Parquet

Parquet keeps a cold copy outside MotherDuck's managed storage, so its bytes are billed by the object store or the local disk, not by MotherDuck. MotherDuck can query S3 Parquet in place with `read_parquet`, and DuckLake's bring-your-own-bucket mode keeps the catalog in MotherDuck while the Parquet data stays in the bucket. OCI compatibility is not documented in the sources read for this record, so an OCI archive is read by a local DuckDB rather than by MotherDuck unless that is verified.

For this table, a full Parquet export at level 3 is 118 MB, and a split export is 113 MB. At level 19 the whole table is 73 MB. These numbers are the input to d275's encoding choice (level 3, the per-run setting) and to the local tier's layout below; they are measurements, not a second pending archive. The tier split is d173's; the search-shaped use of the same media is d177's.

## The change the numbers support

1. **Applied** — stop rewriting unchanged rows. `harness-warehouse-sync.sh` and `managed-warehouse-fold.sh` use `INSERT ... ON CONFLICT DO NOTHING` for `mdw.pi.session` and `mdw.pi.entry`; the entry key is `(session_id, id)` and d167's no-revision rule makes first-write-wins the correct audit semantics. A repair is an explicit delete plus insert, not an every-run update.
2. Remove `session_file` from the entry row, or accept the first-seen path. The README already states that the path is a location attribute, never the key; leaving it on every entry makes the row differ across hosts.
3. Let failsafe decay. The 5.0 GB of old versions expires after seven days once the churn stops. A transient database shortens that to one day. Recreating the database sheds it immediately, but loses the archive.
4. Keep the cloud copy cheap, not fast. d275's snapshot is that half, and it ships: one zstd Parquet file per table, ordered for compression, verified by its own manifest. What it is **not** is a local tier — a snapshot that has to be restored before it can be read is a backup, and this record's remaining task is the local half (below).
5. Keep the message content array unified for now (d167's decision); the split is a separate query decision rather than a storage change, and it needs its own record if it is ever revisited.

## Settled questions and remaining ones

- **Append-only every source.** Settled: every ingest leg is an append-only data-diode implementation; no source mutates an entry, so the first-write-wins upsert is safe.
- **First-seen `session_file`.** Settled by append-only: the first-seen path stands; the location is not rewritten.
- **Cloud canonical.** Settled: `md:agent` remains the canonical source; the local tier is derived from cloud-acknowledged rows and is never authoritative.
- **Transient `md:agent`.** Still open as a minor maintenance choice: it shortens failsafe recovery to one day and conflicts with an archive meant to be recoverable.
- **One more migration rewrite.** Still open as a maintenance choice: it creates one more failsafe generation, so it belongs in a window with churn stopped first.

## Pending task: the local cold tier

Owner: `datalakehouse` (the daemon's store). Status: pending. The shape today is a
host-side spool that is drained to `md:agent` as fast as it fills: the local box
holds a staging window, the cloud holds the only complete copy, and a session
nobody reads again is paid for in MotherDuck for the whole of its life. The
local tier is the missing middle.

Scope: give the local store tiers. The spool stays the hot/staging end; a cold
end holds everything already acknowledged by the cloud, in Hive-partitioned
monthly Parquet files (`year=YYYY/month=MM/`) ordered by the key a reader sorts
by (`session_id, ts, id`, the order d275 records), so a local query reads a
sorted row group instead of a scattered one. The cloud copy stays the backup; it
stops being the only complete copy.

What "cold" means here is **IO, not bytes**: the tier exists so a local reader
(harness replay, `./datalakehouse/browse-daemon.py`, an operator's query) keeps a
usable latency over sessions too old for the spool and too expensive to pull back
from MotherDuck. Compression is d275's half of the problem; this tier carries the
same encoding on disk because re-inventing a second one buys nothing.

Acceptance criteria:

- a demotion step that moves cloud-acknowledged rows out of the spool into the
  cold store without leaving a second copy and without losing the dedupe key a
  replay depends on;
- a measured read: a stated query over a stated cold row count inside a stated
  latency target — that number is the reason the tier exists;
- a documented hot window (how long a row stays in the spool) and the rule that
  chooses it;
- a rebuild path from `md:agent` plus the d275 snapshot, so the local tier is
  never the only copy of anything;
- a documented failure path for a cold store that is absent, locked or
  half-written, which must not weaken the daemon's append-then-ack ordering.

Settled inputs:

- **Layout:** Hive partitioning with month Parquet files (`year=YYYY/month=MM/`).
- **Hot window:** the last 90 days.
- **Latency target:** under 3 s.
- **Authority:** `md:agent` remains canonical; the local tier is derived from
  cloud-acknowledged rows and never becomes authoritative, so `--rm` cannot
  remove a row the cloud has not acknowledged.
- **Storage location:** no separate constraint on a box with the sandbox disk
  budget; the current roughly 1.4 GB scale and speed are acceptable.

## Verification

- `md:agent` was read through the MotherDuck MCP on 2026-11-15: `md_information_schema.storage_info`, `PRAGMA storage_info('pi.entry')`, `PRAGMA database_size`, and the JSON-length aggregates.
- The split and Parquet measurements used a local DuckDB 1.5.6 copy of all 153,893 rows, then `COPY ... (FORMAT PARQUET, COMPRESSION ZSTD)`.
- The MotherDuck billing and failsafe statements come from the vendor's storage-pricing, storage-lifecycle, and monitoring-usage documentation.
- The storage snapshot is daily, so the active/failsafe split is a dated observation rather than a live counter.
