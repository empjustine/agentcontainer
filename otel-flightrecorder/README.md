---
id: otel-flightrecorder
type: module-design
status: draft
title: "otel-flightrecorder: the supervisor OTLP front end that keeps a bounded tail and dumps it on fault"
parent: architecture
depends-on: [d154, d157]
references: [d113, d151, d155, d158, d159]
tags: ["observability", "otel", "flight-recorder", "logging", "supervisor"]
---

# otel-flightrecorder

The implementable core of [docs/d157](../docs/d157-naive-otel-flight-recorder.md):
one binary that supervises a child, accepts OTLP logs and traces over a per-run
Unix socket, keeps a bounded fair-share ring keyed by trace id, and writes a
projection only when something goes wrong. It extends the logging contract in
`d151` and the tracing spike in `d154`; it does not change either.

## Status

First slice implemented, `draft`. The binary is a standalone Go program using the
OTLP protobuf/gRPC service definitions directly, not an `otelcol-builder`
distribution. That keeps the ring and dump contract executable offline; the
collector-component packaging from `d157` is still future work.

Implemented:

- `--exec` supervisor with a per-run Unix socket and child environment
  (`OTEL_EXPORTER_OTLP_ENDPOINT=unix://…`, `OTEL_EXPORTER_OTLP_PROTOCOL=grpc`).
- OTLP/gRPC logs and traces receivers; each record is split into a single-record
  `Export*ServiceRequest` and stored as marshalled OTLP bytes, never live pdata.
- Fixed-slot fair-share ring keyed by 16-byte trace id, plus one global ring for
  records without an id; per-slot dropped counts.
- Triggers from `d157`, held in one projection table: child failure/signal,
  terminating recorder signals, `SIGUSR1` non-stopping dump, warning-band
  records, app-declared `recorder.dump`/`recorder.keep_min`/`recorder.keep_max`
  attributes on logs or span events, and clean exit discarding the ring.
- Projection bands, prune-after-durable, one dump per generation with triggers
  during a dump coalescing into the next generation, and on-fault NDJSON written
  only to stderr (journald text under systemd). No on-disk dump path or file
  rotation exists: durable capture belongs to the surrounding log pipeline
  (docs/d157 amendment).
- Optional `--upstream` OTLP/gRPC pass-through before the ring (cloned request,
  separate goroutine) and `--mode live|quiet`.
- `--capture-jsonl`: captures child stdout/stderr, converts d151 JSON log lines
  into OTLP log records on a run trace (with `TRACEPARENT` in the child env and
  a supervisor child span), and passes non-JSON lines through unchanged
  (docs/d293, d298).
- OTLP/gRPC metrics forwarding: metrics are passed to `--upstream` when set and
  are never retained in the recorder ring (docs/d157).
- Journald structured output under systemd (docs/d299): when `JOURNAL_STREAM`
  matches the recorder's stdout/stderr, recorder logs and live OTLP records are
  written as native journald datagrams (`PRIORITY`, `SEVERITY_NUMBER`,
  `SYSLOG_IDENTIFIER`, `TOOL`, `MESSAGE`, sanitized fields) instead of naive
  stderr lines, with stderr fallback when the socket is unavailable.

Not yet: inbound journald structured-log capture (see docs/d299 for the verified
constraints), full `otelcol` config compatibility, the in-process
serviced-product adapter (`d155`'s systemd slice), and cross-process nested-chain
dump coalescing beyond one recorder's generations.

## Usage

```text
# supervise a child; fault dumps go to stderr (journald text under systemd)
otel-flightrecorder --exec -- service --flags

# capture a d151 JSONL producer that does not speak OTLP itself
otel-flightrecorder --exec --capture-jsonl -- script
```

`SIGUSR1` dumps the current ring without stopping the child. `SIGINT`,
`SIGTERM`, `SIGQUIT` and `SIGHUP` dump before forwarding. A clean exit with no
warning writes nothing and discards the ring.

A dump is NDJSON written to stderr: each line is an OTLP JSON export request, and
the first line is an OTLP log request carrying `recorder.trigger`,
`recorder.scope`, `recorder.keep_min`, `recorder.keep_max`, and per-slot
`recorder.slot.<id>.kept`/`.dropped` attributes. `jq` reads it without a decoder,
and every record line decodes with OTLP tooling. No file dump or rotation exists;
whatever owns the stderr/journal stream owns retention.

`--capture-jsonl` maps a d151 line (`msg`, `ts`, `severityNumber`, `tool`, and
any additional fields) to an OTLP log record: `msg` becomes the body, `ts`
epoch milliseconds becomes `timeUnixNano`, `severityNumber` is preserved,
`tool` names the resource's `service.name` (or `captured-stdio`), `trace_id`
and `span_id` attach when valid hex, and the remaining fields become typed
attributes. A line that is not a JSON object with a string `msg` is written
back to the original stdout/stderr stream unchanged.

Under systemd (`JOURNAL_STREAM` matching stdout/stderr), own recorder logs are
native journald datagrams instead of stderr text, and live OTLP records go to
journald as structured entries (`MESSAGE`/`SEVERITY_NUMBER`/attributes/span
IDs) instead of raw OTLP JSON. Without systemd the stderr behavior is unchanged.
Inbound journald datagram capture is documented as open work in docs/d299.

Build with the unit's own entry:

```sh
../node-run.sh otel-flightrecorder/build.mjs
```

## Tests

`go test ./...` runs the ring, trigger, projection, OTLP wire round-trip, and
supervisor integration tests (a re-executed test helper sends OTLP over a real
Unix socket). The suite is offline and needs no collector.
