---
id: d291
type: module-design
status: active
title: "d291 — the managed ingestion plane: one append-only ingress for atuin and coding-agent flows"
parent: datalakehouse
depends-on: [d181, d217, d221, d290]
references: [d113, d167, d203, d205, d274, d275, d288, d289]
tags: [datalakehouse, ingest, diode, append-only, atuin, sessions, browser]
---

# d291 — the managed ingestion plane

> **Context.** d181 built the session route as a write-only diode sink, d217 let
> the daemon fold its own spool, and d221 made the sender the one writer of the
> session archive. Atuin still bypasses that path: `atuin-warehouse-sync.sh`
> reads `history.db` and uploads straight to MotherDuck, so it carries a second
> token path, a second schema generator and a second warehouse transport. The
> browsing daemon is a third surface with its own store and clients.

## Status

Active. This record owns the **managed** plane only: atuin history and
coding-agent sessions are producers of one append-only ingress, one client and
one trusted fold/sink. The browser plane is deliberately outside it: the
nogon/hister container is the working browser backend for now, and the
`browse-daemon.py` Promnesia/slurp work stays experimental until the browser
surface has a useful read or write path.

The first slice is landed: `datalakehouse/ingest-client.mjs` is the shared
client, and `agent-warehouse-daemon.mjs` answers `POST /ingest/v1` by appending
every record to a managed raw log with no dedupe. The atuin reader is also
landed (`atuin-read.mjs`, reachable as `atuin-warehouse-sync.sh --managed`): it
reads `history.db` with node:sqlite, keeps a per-source cursor, and posts
the managed envelope. The managed sender now has the atuin plan (`agent-warehouse-spool-send.sh --managed` writes
`mdw.atuin.history`), the daemon self-sends the managed log at the same byte
threshold and retry behavior as its legacy spool, and the cold snapshot now
exports `agent.atuin.history` with the other managed tables. Moving the legacy session
route onto `/ingest/v1` remains the next slice.

## Problem

The managed flows disagree about the archive's boundary:

- a coding-agent row crosses the diode through `POST /ingest/session`, is
  deduped by the daemon's `seen.sqlite`, appended to `spool.ndjson`, and folded
  by the sender;
- an atuin row is read on the host and uploaded directly with DuckDB SQL, so it
  needs the MotherDuck token and a second copy of the atuin schema logic;
- the daemon's dedupe is a trust decision on a client-supplied identity: an
  untrusted producer can claim a key and make a later row with the same key
  disappear.

That is not one data design. It is two source readers, two token paths and two
answers to "what happens to a repeated row".

## Decision

### One managed plane

Atuin and coding-agent flows are producers of one managed ingestion plane:

- one append-only ingress server outside the diode;
- one raw append log;
- one first-party client library for producers;
- one trusted fold/sender that owns the warehouse token, schema plans and
  collision handling.

The server has no read-back, no update and no delete. It appends every accepted
record and returns a durable ack. It does not dedupe on a client key.

### Atuin is a producer, not a trusted uploader

`history.db` is a read-only source. An atuin reader sends canonical records —
`source: "atuin"`, `kind: "history"`, the row in `payload` — through the same
client as a coding-agent emitter. It holds no MotherDuck token and builds no
DuckDB statement. The sink, not the reader, owns the atuin column plan and the
conversion to `TIMESTAMP`, `DOUBLE` and `BIGINT`.

The reader sends new rows incrementally by the source's own cursor. A full
backfill is explicit, because a repeated full read would append the whole
history to the raw log on every run.

### The server does not dedupe

Append-only means append-only. A repeated record is accepted again and appended
again. A client-supplied `session_id`, `id` or URL is payload identity, not a
server permission to suppress another row. This removes the untrusted-client
veto where a forged key makes a later legitimate row disappear.

Duplicate suppression moves to the trusted fold:

- the warehouse keeps first-write-wins where d203 requires it;
- a key collision with different content is reported through d274's changed-row
  quarantine, not silently dropped;
- the raw log may carry the same fact twice; the projection does not.

The atuin sink compares `row_hash` on a collision, so the same rule applies to a
repeated history row as to a rewritten harness entry.

### One client

`datalakehouse/ingest-client.mjs` owns the producer side:

- record shape and validation;
- byte- and row-bounded batching;
- retry on transient failures;
- the ingest token and route configuration;
- a local NDJSON input path for shell producers;
- no schema, no warehouse credential, no delete verb and no dedupe.

The existing session route keeps its `curl` path until the server has moved the
legacy endpoint onto the same append log. The client is the seed of the single
producer contract, not a second permanent transport.

### One sink, per-source plans

The fold/sink reads the managed log and applies a plan per source. "One sink"
means one sender, one warehouse credential and one raw log, not one table shape:

- atuin gets the typed history plan that d289/d290 already describe;
- pi and the other harnesses keep their existing promoted and envelope tables;
- the native `md:` path and the Postgres endpoint remain transport adapters
  beneath the same sink.

The atuin plan may continue to target its existing database or move under the
managed database, but the transport and token route become the sink's.

### The browser plane stays out

The browser backend is not part of this unification yet:

- nogon/hister remains the working browser server;
- the custom Promnesia/slurp shape has no useful read or write path to preserve;
- the browser producer and the managed producer are different trust classes and
  different stores.

The two planes may later share a deployment profile, a log format or a client
transport helper. They do not share a store, a token scope or an ingress log in
this record.

## What this changes

The first implementation slice adds:

- a managed raw log beside the legacy session spool, written only by
  `/ingest/v1`;
- a shared client whose CLI can post NDJSON records;
- a server ack that names the appended records and carries a server-assigned
  append identity;
- tests for repeated records, token handling and the untouched legacy route.

The legacy `/ingest/session` endpoint still dedupes and still folds its own
spool. That is intentional: it is the compatibility path until the fold can
consume atuin records without misrouting them.

## Migration

1. Land the managed client and the append-only `/ingest/v1` raw log.
2. Land the atuin reader (`atuin-read.mjs`, `--managed`) on the shared client;
   it has no warehouse token and no SQL of its own.
3. Teach the fold the atuin plan and add a managed-log sender (landed:
   `agent-warehouse-spool-send.sh --managed`); keep the direct upload as an
   admin fallback until the target rows and `row_hash` match.
4. Move the session route onto `/ingest/v1` and retire the daemon's `seen.sqlite`
   dedupe from the trust boundary.
5. Remove the direct atuin token path and the second SQL generator.
6. Decide whether the browser plane gets a service profile; until then, leave
   nogon/hister alone.

## Verification

- The client's unit tests cover record validation, batching and a duplicate
  record being sent twice rather than dropped.
- The daemon's shell test covers `/ingest/v1` appending repeated records, the
  server-assigned append metadata, a malformed record, and the legacy
  `/ingest/session` dedupe still answering a replay as duplicates.
- The atuin reader has its own unit test (bigint timestamp preservation, the
  record envelope, cursor selection, a missing history table) and the
  managed-ingress shell test drives it through `atuin-warehouse-sync.sh
  --managed` into the live log, then proves the cursor suppresses a second
  full re-post.
- The managed-send shell test drives an atuin record through the atuin staging
  and insert SQL, asserts the fold consumes the log, and checks the token stays
  out of argv. The self-send shell test covers the daemon handing a `/ingest/v1`
  append to the `--managed` sender. The direct-vs-managed parity test is still pending: the same
  source rows must produce the same target rows and hashes through both paths.

## Alternatives rejected

- **Keep atuin as a trusted direct uploader.** It preserves two token paths, two
  schema generators and a second transport for one data design.
- **Move atuin into the session envelope immediately.** It would land history
  rows in `mdw.harness` before the plan exists, which is loss-free but
  semantically wrong.
- **Keep server-side dedupe and call it append-only.** A dedupe on a client key
  is a silent drop policy, not an append-only property.
- **Unify the browser plane now.** The browser backend has no useful Promnesia
  output or write path yet; the working nogon/hister container is the cheaper
  answer.
- **One table for every managed source now.** The sources have different
  identities, conversions and retention; one raw log and one sender already
  give the data-design simplicity without freezing a shared schema.
