---
id: d288
type: module-design
status: active
title: "d288 — the cold backup covers every datalakehouse dataset and publishes one complete current snapshot"
parent: datalakehouse
depends-on: [d275, d287]
references: [d046, d178, d203, d217, d221]
tags: [datalakehouse, motherduck, backup, parquet, atuin, reliability]
---

# d288 — one complete current backup

## Problem

d275 shipped a snapshot of `md:agent`'s four tables. That left the atuin
warehouse — `md:atuin.main.history` — outside the default backup, so a run
could exit 0 while command history had no local copy at all.

The same run also had two failure modes that produced a visible snapshot from
an incomplete export:

- A table-existence probe piped through `jq` treated any query, auth or
  network failure as "table absent", then skipped that table. If one table
  exported, the run published a snapshot missing the others and still reported
  success.
- A failed run left its `.staging-*` directory behind. Hidden or not, a
  half-written directory beside the snapshots is not something a restore should
  have to reason about.

The zero-row refusal added a false failure in the other direction: the harness
tables are created by the sender but can legitimately be empty, and an empty
parquet is a complete export of an empty table.

## Decision

**The default backup is the dataset registry, not one database.**
`cold-export.sh` exports two built-in datasets by default:

- `agent` — `pi.session`, `pi.entry`, `harness.session`, `harness.entry` in
  `MANAGED_WAREHOUSE_DB` (default `agent`).
- `atuin` — `main.history` in `ATUIN_WAREHOUSE_DB` (default `atuin`).

`--dataset agent` or `--dataset atuin` narrows the run. `--db NAME --table
SCHEMA.TABLE` remains the explicit escape hatch for one table outside the
registry.

**A table is exported or the run fails.** There is no existence probe: the
`COPY` itself is the check. A missing table, an auth failure and a dropped
connection all abort before publication. An empty table is not a failure; the
parquet is read back, its zero row count is recorded, and the manifest still
describes a complete file.

**Publication is one atomic sequence.** The run builds a hidden staging
directory, exports every target, verifies each parquet and writes the manifest.
Only then does it rename the staging directory to `snapshot-<UTC stamp>-<pid>`
and move `<out>/current` onto it with a temporary symlink and `rename(2)`. A
failure anywhere before the rename removes the staging directory and leaves the
previous `current` untouched.

**The manifest describes the multi-dataset snapshot.** Tables are keyed by
`<db>.<schema>.<table>`; each entry carries `source` (`md:<db>`), `table`,
`file` (relative to the snapshot), `rows`, `bytes` and `sha256`. Files live
under `<db>/<schema>.<table>.parquet`, and the top-level `sources` list names
every database the run covered.

## Consequences

- A default run now fails if `md:atuin` is not set up. That is the honest
  answer for an unattended backup: the operator can pass `--dataset agent` when
  the atuin side is deliberately absent.
- `<out>/current` is the restore entry point. A cron job or monitor reads that
  symlink and knows the target is a complete, verified snapshot; a failed run
  changes neither the pointer nor any file it points at.
- Snapshot names gain a pid suffix, and table files gain a database directory,
  so two databases can carry the same schema and table name without colliding.
- Staging directories are transient. Only a complete snapshot under
  `snapshot-*` is visible.
- Retention and offsite copies remain operator decisions; this record changes
  the completeness rule, not the retention rule.

## Alternatives rejected

- **Keep the absent-table skip.** It made a partial export look complete and
  turned a transient failure into a silent data gap.
- **Discover every table in every database.** A backup that grows with every
  unrelated table is not the datalakehouse backup; the named registry is the
  contract, and `--db/--table` covers the escape hatch.
- **Overwrite one snapshot directory in place.** A crash or a failed query would
  leave the only visible backup half-written. Staging plus rename preserves the
  previous snapshot until the next one is complete.
- **Use a plain file as the current pointer.** A symlink lets a restore walk
  `<out>/current/<db>/<table>.parquet` directly; a pointer file would add a
  resolution step without adding safety.

## Verification status

- `datalakehouse/tests/cold-export.sh` covers the default two-dataset export,
  an empty table, the manifest and parquet hashes, `current` movement, a failed
  export that leaves `current` unchanged, staging cleanup, `--dry`, dataset
  narrowing and explicit `--db/--table`.
- The same suite passes against DuckDB 2.0.1 through a CLI shim on a host with
  no duckdb binary; the committed test still skips loudly without a real engine.
- `shellcheck -x datalakehouse/cold-export.sh datalakehouse/tests/cold-export.sh`
  is clean.
