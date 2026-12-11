---
id: d289
type: module-design
status: active
title: "d289 — atuin history carries row_hash, computed over its stored columns"
parent: datalakehouse
depends-on: [d203, d275, d288]
references: [d287]
tags: [datalakehouse, atuin, motherduck, row-hash, dedupe]
---

# d289 — atuin history carries row_hash

## Problem

The agent warehouse tables carry `row_hash`, but `md:atuin.main.history` did
not. Atuin rows were identified only by `id`, so a caller could not compare
content across a re-read, a backup, or a future local dedupe without fetching the
whole row. The same question d274 answers for sessions — "is this the same
content or a changed row under the same key?" — had no answer on the atuin side.

A hash over the raw SQLite row would be wrong. The warehouse converts `id` to
`VARCHAR`, epoch-nanosecond `timestamp` to `TIMESTAMP`, and `duration` to
seconds. Hashing the source values makes an inserted row and the same row read
back from the warehouse disagree.

## Decision

`main.history` gains `row_hash VARCHAR`. The sync computes it over the columns
as they are **stored**: each source expression is wrapped in a cast to the
warehouse column type, and the field order follows the source column order.

The insert writes the hash with the row:

```text
md5(CAST(to_json({"id": CAST(s."id" AS VARCHAR), ...}) AS VARCHAR))
```

A target that predates the column gets `ALTER TABLE ... ADD COLUMN row_hash
VARCHAR`; rows whose hash is still NULL are back-filled once from the target
columns using the same field list and target-type casts. The update is narrow
(`WHERE t.row_hash IS NULL`) and never rewrites a row that already has a hash,
so first-write-wins is unchanged.

The existing insert remains `ON CONFLICT (id) DO NOTHING`. The hash is content
identity, not an upsert trigger: a changed row under an existing `id` is still
owned by the first copy, matching the agent tables' rule.

## Consequences

- A new atuin row and the same row read back from MotherDuck hash identically.
  The insert path and the backfill path were exercised against DuckDB 2.0.1 for
  one row before this record landed.
- Existing rows receive one hash-filling update on the first run after the
  column lands; every later run finds no NULL hash and writes nothing.
- A future atuin column joins the hash automatically, because the field list is
  the introspected source schema rather than a fixed list.
- `cold-export` now carries `row_hash` for the atuin parquet too, so a restored
  atuin table keeps the same content identity.
- The hash covers source columns present on the host that runs the sync. A
  target column that no current source provides is not in the field list, and a
  downgrade that removes a source column is not a supported shape.

## Alternatives rejected

- **Hash only `id`.** That is already the primary key; it says nothing about
  content and cannot distinguish an unchanged replay from a changed row.
- **Hash the raw SQLite values.** The stored types differ for `id`,
  `timestamp` and `duration`, so insert and backfill would disagree.
- **Back-fill by rewriting every row.** That writes a new MotherDuck version for
  every row, which is the failsafe cost d203 exists to avoid. The NULL-only
  update touches only rows that have no hash.
- **Leave atuin without a hash.** It makes the backup and any future local
  prefilter unable to compare atuin content, which is the gap this record
  closes.

## Verification status

- `datalakehouse/tests/sync-sources.sh` asserts the new `row_hash` column, the
  insert's target-type casts, the ALTER, and the NULL-only backfill statement.
- A DuckDB 2.0.1 integration run inserted one row, cleared its hash, re-ran the
  sync, and read the same hash both times.
- `shellcheck -x datalakehouse/atuin-warehouse-sync.sh datalakehouse/tests/sync-sources.sh`
  is clean.
