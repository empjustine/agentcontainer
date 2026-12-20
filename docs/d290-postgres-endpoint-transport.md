---
id: d290
type: module-design
status: active
title: "d290 — the Postgres endpoint as the second warehouse transport, and sqlite without the scanner"
parent: datalakehouse
depends-on: [d287]
references: [d046, d167, d203, d204, d205, d221, d274, d275, d288, d289]
tags: [datalakehouse, motherduck, postgres, sqlite, termux, transport]
---

# d290 — the Postgres endpoint transport

> **Context (docs/d287).** d287 removed the client version gate on the premise
> that a Termux/bioniclibc host runs its own duckdb build and MotherDuck's
> extension answers for compatibility. The client does run; the extensions do
> not exist for that platform. This record is the transport that replaces them.

## Status

Active. `warehouse-pg.py` (`datalakehouse/`) carries the transport and
`atuin-warehouse-sync.mjs --pg` is its first caller. The session spool's sender is
not wired to it yet: its staging is `read_json` into thirteen temp tables, which
the endpoint cannot run (see _What the endpoint refuses_).

## Problem

`md:` is not reachable from every host this unit runs on. Exactly two things
stand between a Termux host and the warehouse:

- the MotherDuck extension has no `linux_arm64_android` build — it is a closed
  binary, so no build exists to compile — and `extensions.duckdb.org` answers
  `404` for that platform string while `linux_arm64` answers `200`;
- `sqlite_scanner`, which makes `ATTACH (TYPE sqlite)` work, is an extension too.
  The Termux `libduckdb` package builds only `icu;parquet;json;autocomplete`, and
  the scanner's own Android artifact is `404` as well.

So the unit's two source mechanisms — attach the warehouse, attach the sqlite
history — are both absent on that host, and the ELT side is worse: the PyPI
`duckdb` package publishes no Android wheel, so `uv run transform.py` falls back
to an sdist and dies building cmake.

MotherDuck answers the Postgres wire protocol on the same databases. A pure
client (pg8000, no libpq, no duckdb) reaches it from that host, verified by
running the account's queries there.

## Decision

One transport, addressed by the plan the native path already computes:

- `warehouse-pg.py` connects with pg8000 and applies a **plan** — target, key,
  the columns with their warehouse types, and the expressions that convert a
  row. It creates or widens the target, inserts in batches with
  `ON CONFLICT (key) DO NOTHING`, measures the gain from the target's own row
  count, and backfills `row_hash` behind its NULL predicate.
- The plan and the native `md:` statement are emitted by **one jq program**
  (`atuin-warehouse-sync.mjs`), so which column is a `TIMESTAMP` and what the
  change hash covers cannot drift between the two transports.
- The conversions and the hash run **server-side**, in the INSERT that carries
  the row: the endpoint executes DuckDB SQL inside MotherDuck, so a row's
  `row_hash` is minted by the warehouse's engine — the same value an `md:` run
  mints.
- `--pg` reads `history.db` with the **standard library** `sqlite3`, mapping
  sqlite's declared types onto the names DuckDB's scanner reports
  (`INTEGER`→`BIGINT`, `TEXT`→`VARCHAR`). A column atuin adds later is therefore
  created with the same type through either transport.
- Prune stays a union: the caller hands the transport the ids of every synced
  source, and it erases the warehouse rows outside that set. The endpoint cannot
  read the client's files, so this is the only statement of authority available.

## What the endpoint refuses

Measured on the live endpoint, each one a server error, not a guess:

| statement                      | answer                                                  |
| ------------------------------ | ------------------------------------------------------- |
| `read_json('/local/path')`     | `file system operations are disabled`                   |
| `COPY … TO '/local/path'`      | `file system operations are disabled`                   |
| `CREATE TEMP TABLE …`          | `Creating temp tables is not allowed`                   |
| `SET threads=1`                | `Setting 'threads' is not allowed`                      |
| `ATTACH '…' (TYPE sqlite)`     | `Loading external extensions is disabled`               |
| untyped parameter in an INSERT | `Prepared statement with ambiguous result column types` |

That table is the boundary of this transport. It is why the sender's local fold
stays local (`read_json`, temp tables, hashing) and only finished rows cross the
wire, and why every parameter is cast to the type the plan declares.

## Consequences

- A host without the MotherDuck extension lands atuin history through `--pg`;
  a host with it keeps `md:` as the default, and the two produce the same row
  identity (verified: identical MD5 digests from the local engine and from inside
  the warehouse for the same row).
- `md:` stays the primary transport. It is one statement per step, reads local
  files, and writes parquet locally; the endpoint is a client round trip per
  batch.
- The transport is another file to keep honest. Its cost is bounded by the plan
  being generated, not hand-written: a schema change is one edit in the jq that
  both transports consume.
- MotherDuck's own schema changes reach `duckdb_columns()` and the INSERTs
  unchanged, because the transport speaks DuckDB SQL to a DuckDB engine.
- The spool sender needs one more seam before Termux folds sessions: a supported
  local target (`md:` absent) plus `sync --source-ndjson` for the four tables it
  already knows how to build.

## Alternatives rejected

- **Build `sqlite_scanner`/`postgres_scanner` for Android.** Both are MIT and the
  pins are published, but an extension is C++ bound to the exact duckdb version
  and platform, loaded unsigned (`-unsigned`), and rebuilt on every package
  upgrade — the pinned binary d287 deleted, with more maintenance rather than
  less.
- **Build the MotherDuck extension.** It is closed-source; nothing to build.
- **Run a glibc duckdb under `proot-distro`/`glibc-runner`.** It works, and it
  buys a second libc in the runtime path for a host whose whole point is not
  needing one.
- **Port every statement to client-side SQL.** It would put JSON encoding,
  hashing and staging in the client — the fork the sender exists to avoid — and
  make a row's identity depend on the client's engine version.
- **Standardize on the endpoint.** It cannot read the local files, hold temp
  tables, or write the cold parquet; those are most of what the flows do.

## Verification status

- `datalakehouse/pg-transport.test.sh` drives the transport against a scratch
  table on a caller-named database: create, column order and types, replay
  accounted as already there, union prune, and a dry run that writes nothing. It
  skips loudly without `MOTHERDUCK_PG_TEST_DB` and a token.
- `atuin-warehouse-sync.mjs`'s suite is unchanged and green: the native statement
  text is byte-identical, because the plan and the SQL come from one jq program.
- A replay of an 89 803-row target has not been run from this host: the first
  `--pg` run against a target that predates `row_hash` also pays d289's backfill
  (one version per repaired row), which is the caller's call, not a test's.
- The endpoint reported `MotherDuck running DuckDB v2.0.1`, the same version as
  the Termux CLI, and `md5(CAST(to_json(…)))` agreed between the two engines. That
  equality is a property of the two versions, not a contract: the plan keeps the
  hash expression identical, and the server evaluates it.
