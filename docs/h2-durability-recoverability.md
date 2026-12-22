---
id: h2-durability-recoverability
type: architecture-design
status: draft
title: "H2 durability and recoverability: embedded file-mode measurements"
parent: architecture
references: [jvm-framework-fit-and-git-toy, sbex-datalakehouse-port, d291]
tags: ["h2", "durability", "recoverability", "storage", "lakehouse", "measurements"]
---

# H2 durability and recoverability

This document records what an embedded H2 2.6.260 file database survives on the
Termux host: controlled close, process kill after commit, uncommitted rows,
truncated files, corrupted headers, and backup/restore. It does not test real
power loss, concurrent Hikari pools, or the lakehouse schema migration; those
remain open questions. A reader choosing H2 as the lakehouse replacement for
SQLite needs the write-delay requirement and the recovery limits below.

## Status

Draft. All numbers are measured on Termux/Android aarch64 with OpenJDK
21.0.13.1 and H2 2.6.260. No lakehouse code is migrated to H2 yet.

## Test setup

The probe opened H2 embedded file databases with `jdbc:h2:<absolute-path>`,
`DB_CLOSE_ON_EXIT=FALSE`, and an explicit `WRITE_DELAY` value in the JDBC URL.
Writers inserted rows in explicit transactions, printed `COMMITTED` after
`commit()`, then waited so the harness could send `SIGKILL` (`kill -9`) or
close normally. Readers reopened the database and counted rows.

The source inspection used the H2 2.6.260 source jar. In `Database`, the default
`WRITE_DELAY` is 500 ms (`Constants.DEFAULT_WRITE_DELAY`). In
`TransactionStore.endTransaction`, a transaction ending with changes calls
`store.commit()` when `wasStored` is true or `getAutoCommitDelay()` is 0;
otherwise the MVStore background writer persists the chunk after the delay or
under memory pressure. `WRITE_DELAY=0` therefore makes commit write the chunk
synchronously, but the commit path does not call `FileChannel.force(true)`.
`MVStore.sync()` does call `force(true)`; `CHECKPOINT SYNC` reaches it, and clean
shutdown calls it through `writeCleanShutdown`.

## Write delay and process death

| Scenario                                                   | `WRITE_DELAY` | Result                                                       |
| ---------------------------------------------------------- | ------------- | ------------------------------------------------------------ |
| Normal JDBC close after a committed 3-row batch            | 500           | 3 rows after reopen                                          |
| Explicit `SHUTDOWN` after a committed 3-row batch          | 500           | 3 rows after reopen                                          |
| `SIGKILL` immediately after commit, fresh database, 5 runs | 0             | 3 rows in all 5 runs                                         |
| `SIGKILL` immediately after commit, existing database      | 0             | old row plus 2 new rows, 3 total                             |
| `SIGKILL` immediately after commit, fresh database, 5 runs | 500           | table not found in all 5 runs; DDL and rows were not written |
| `SIGKILL` immediately after commit, existing database      | 500           | old row survived, both newly committed rows lost             |
| `SIGKILL` 700 ms after commit, 3 runs                      | 500           | 3 rows in all 3 runs; background writer had flushed          |
| `SIGKILL` after a 2000-row single commit                   | 0             | 2000 rows after reopen                                       |
| `SIGKILL` after 3 committed rows and 2 uncommitted rows    | 0             | 3 rows after reopen; uncommitted rows absent                 |

The process-kill result is an OS page-cache result as much as an H2 result:
`WRITE_DELAY=0` writes the chunk to the file before `commit()` returns, so a
later process kill does not erase it. It does not prove power-loss durability.
A power loss can discard pages not forced to the storage device; the source
shows no per-commit `force(true)` in the normal commit path. A deployment that
needs bounded power-loss loss must call `CHECKPOINT SYNC` (or `MVStore.sync()`)
after the chosen batch or interval, and pay for that sync.

## Recovery from damaged files

The damage fixture was a cleanly closed 1000-row database in 20 commits
(`20 x 50` rows, 630,784 bytes). Variants were copied before mutation and opened
with `IFEXISTS=TRUE` and `WRITE_DELAY=0`.

| Damage                                 | Open result                 | `Recover` tool result                                    |
| -------------------------------------- | --------------------------- | -------------------------------------------------------- |
| Truncate final 1 byte                  | 1000 rows recovered         | not needed                                               |
| Truncate final 100 bytes               | 1000 rows recovered         | not needed                                               |
| Truncate final 512 bytes               | 1000 rows recovered         | not needed                                               |
| Truncate final 4096 bytes              | 1000 rows recovered         | not needed                                               |
| Truncate to half the file              | 750 rows recovered          | restored 750 rows                                        |
| Zero first 8 KiB (store header)        | open fails `File corrupted` | fails `Store header is corrupt`; no rows                 |
| Zero final 64 KiB                      | open fails `File corrupted` | fails `unable to recover a valid set of chunks`; no rows |
| Zero 64 KiB in an unused middle region | 1000 rows recovered         | not needed; unreclaimed space is not live data           |
| Truncate file to zero bytes            | treated as empty database   | no schema or rows                                        |

H2's MVStore recovers a truncated tail by falling back to the last intact
chunk, so an interrupted append does not normally require repair. That recovery
is chunk-granular: truncating the file can drop all later committed chunks,
which is why losing 250 committed rows on the half-file variant is expected.
Damage to both header blocks or to live chunk metadata is not repaired by
automatic open; the `Recover` tool can salvage the half-file variant, but not
those two variants. A zero-byte file is especially dangerous because it opens
as a new empty database rather than reporting corruption.

Backup and restore worked at the SQL level: `SCRIPT TO <file>` wrote a 224,432
byte script from the 1000-row database, and `RUNSCRIPT FROM <file>` into a fresh
database restored 1000 rows. The backup file contains the data and must share
the store's private permissions.

## Implications for the lakehouse

- **Set `WRITE_DELAY=0` on every H2 connection.** The default 500 ms window
  loses recently committed batches on process death; the lakehouse ingest
  contract already treats an acknowledged batch as durable, so a 200 answer
  before a synchronous chunk write violates it. Verify the setting at startup
  instead of relying on defaults.
- **Close the database on controlled shutdown.** Closing the last connection or
  running `SHUTDOWN` flushes and writes the clean shutdown marker. `SHUTDOWN
  IMMEDIATELY` is not a controlled shutdown.
- **Choose the power-loss point explicitly.** `WRITE_DELAY=0` covers process
  kill; a host that must survive power loss needs `CHECKPOINT SYNC` after each
  ingest batch or at a bounded checkpoint interval. Measure that sync on the
  target storage before choosing the interval.
- **Keep external backups.** `SCRIPT TO` and `RUNSCRIPT FROM` provide a verified
  logical backup/restore. A periodic backup covers header/live-chunk corruption
  that neither automatic recovery nor the `Recover` tool salvages.
- **Detect a zero-length or missing store before open.** A zero-byte file is
  accepted as an empty database, so startup checks and alerting must
  distinguish a first boot from lost data. An existing store with an unexpected
  size or missing schema is a recovery alert, not a fresh bootstrap.
- **Keep the single-writer and bounded-pool rules.** H2 uses a file lock and
  MVStore transactions; the lakehouse still needs one process, bounded writer
  and reader pools, and a schema rewrite from SQLite dialect to H2 SQL.
- **Pure Java is the environment advantage.** H2 runs on this Termux host
  without the `sqlite-jdbc` missing Android native library. That removes the
  local boot blocker; it does not by itself settle concurrency, performance, or
  the SQLite schema migration.

## Open questions

- Power-loss behaviour on the target host and filesystem, including whether the
  device honours `force(true)` as expected; this host cannot simulate a power
  cut without privileged block-device control.
- H2 file mode with the lakehouse's one-writer Hikari pool and reader pool under
  concurrent ingest and search.
- `CHECKPOINT SYNC` cost per ingest batch on the target storage, and whether a
  periodic checkpoint meets the accepted loss bound.
- Backup cadence, retention, and restore procedure for the browse store once it
  moves off SQLite.
- SQLite-to-H2 schema and query migration, including search-index rebuild and
  the conformance suite's direct SQLite assertions.
