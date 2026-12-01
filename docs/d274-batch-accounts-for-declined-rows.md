---
id: d274
type: module-design
status: active
title: "d274 — a batch accounts for every row it declines: the warehouse gain, the revision, and the queue beside the spool"
parent: datalakehouse
depends-on: [d203, d221]
references: [d167, d179, d181, d184, d217]
tags:
  ["datalakehouse", "sessions", "ingest", "append-only", "failsafe", "observability", "quarantine"]
---

# d274 — the batch accounts for what it declined

This record closes the gap `ON CONFLICT DO NOTHING` leaves open: the clause
cannot tell a duplicate from a lost update, so before it the archive's silence
was its only report. It covers the measured gain, the revision that joins a
row's identity, the queue for a row the archive could not hold, and the limits
that remain. It changes no source's write pattern and adds no retention rule.

## Status

Active. `agent-warehouse-spool-send.sh` measures its gain per target, keeps the
rows it declined but could not hold in `<spool>.changed.ndjson`, and reads a
producer revision as text; `agent-warehouse-daemon.mjs` keys a rewritten entry by
that revision and syncs its spool append before acking. The append audit that
produced this record is `.thinkrail/context/datalakehouse-append-audit.md`, whose
measurements this record cites.

## Problem

d203 established first-write-wins because a rewriting upsert moved 8.7 times the
live table into MotherDuck's billed failsafe. The verb that replaced it has one
failure mode, and it is the one that costs data rather than bytes: a key that is
already taken by **different content** is answered exactly like a key taken by
the same content. Nothing counted the difference, so a correction — a vibe
entry's revision, a re-derived title, a second state of any row whose producer
mutates it — landed nowhere and said nothing. d179 already names the cause: only
pi and the legacy vibe store are literally append-only, and the warehouse kept
giving the rewriting sources the append-only treatment.

## The gain is measured, not assumed

A batch cannot trust its own row count: the insert reports nothing per row. So it
takes a snapshot **before** the insert — staged rows, distinct keys, the target's
own row count, how many staged keys already exist, and the staged rows whose
stored content differs — and it reads the target's row count once more after.
`added` is that difference. `staged − added` is what the batch declined, and each
of those rows is accounted for by one of two benign reasons: its key was already
there, or an earlier row of the same batch took the key with identical content.
Anything left over was declined with no key to explain it; that case keeps the
tails rather than deleting rows nothing can identify, and it must never fire.

The count is only as trustworthy as the writer set: it is a whole-table delta, so
two senders folding different spools into one warehouse concurrently would each
attribute the other's inserts. The shared lock is per spool, which makes one
spool per warehouse the working assumption this record states rather than hides.

## The row that lands, and the ones that do not

Within one batch the insert's scan order is not a promise, so the row that would
land was arbitrary as soon as two rows shared a key. The batch therefore picks
one row per key — the highest revision, and for a revision that is not a number
the longer then lexically greater spelling — and inserts only those. Every other
staged row whose content the archive will not hold afterwards goes to the queue.

A non-numeric revision is the case that made the revision a text column. Read as
a `BIGINT`, one such row failed the whole batch at SQL level, where no dead
letter can reach it: the spool would wedge on every retry. Text keeps the
producer's own token (`v3` is a revision, not a defect), ordering reads the
number it denotes, and the daemon already tolerated the spelling.

## The queue beside the spool

`<spool>.changed.ndjson` follows the dead-letter queue's rules: a record carries
the row as the sender normalised it, the target it was offered to, the reason and
the content hash; a record is keyed by that hash so re-reading a rotated tail
cannot append it twice; the file is append-only and never consumed
automatically. The dead letter keeps what the sender could not read, the changed
queue keeps what the archive would not take, and neither is a second staging
area. A full disk while appending to it keeps the tails, so the rows survive for
the next attempt.

The content hash covers only the semantic columns — session file, store, line
number and sequence are locations, and the same entry re-read from a sandbox path
or at another line is not changed content. That is the same trap d203 records for
a value-comparing update, met from the other side.

## Append-only is a per-source-policy decision, not one key

The revision joins the daemon's dedupe key for a source that can rewrite a row,
so the newer state is spooled instead of answered as a duplicate. pi keeps its
key: its transcripts only grow, and a revision there would refuse rows a daemon
upgrade already holds. The warehouse side cannot follow yet — the archive's
primary keys do not carry a revision — so a revised row is _quarantined_ rather
than archived as its own version, which keeps every revision and defers the key
migration to its own change.

The transition has one gap, and it has a repair rather than a plan. A row landed
before the `row_hash` column existed carries NULL, which the change check reads
as unknown rather than as differing, so a revision of it could never be noticed.
`agent-warehouse-spool-send.sh --backfill-hash` fills those once: one narrow
upsert per table on `row_hash IS NULL`, using the expression the insert itself
uses, so a hashed row keeps its version and the cost is one version per repaired
row. The agreement that makes it safe is not obvious and is the reason the
insert's hash casts first: the hash covers the **stored** types — a `ts` arrives
in the spool as text and lands as a `TIMESTAMP` — so an insert and a backfill
compute the same value, and the identical batch afterwards reports no change
rather than quarantining every legacy row.

## What the record does not decide

- The archive's revision-keyed tables: DuckDB refuses to add or drop a primary
  key, and a unique index cannot stand in as an `ON CONFLICT` target, so the only
  shape is a new table filled by `INSERT … SELECT`, then a drop and a rename —
  a full table copy on a 150 k-row table. Until that runs, the quarantined
  revision is the interim answer.
- Whether the changed queue ever gets a consumer. It is operator evidence, like
  the dead letter.
- Retention of the queue, which is the same open question the dead letter
  carries.

## Verification

`datalakehouse/tests/spool-send.sh` asserts the accounting against a canned
engine summary and, when a duckdb binary is present, against a local database
with the `md:` attach rewritten — including the batch that carries two revisions
of one key, the unparsable revision, and the identical repeat that must not be
quarantined. `datalakehouse/tests/spool-self-send.sh` asserts the daemon's
revision key. Measured on the reference host: the sender's parse path fell from
6.2 ms per row to a single pass per transcript, and the daemon's 2 020-row post
from 223 ms to 37 ms once its ledger writes one transaction per request.
