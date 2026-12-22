---
id: d293
type: architecture-design
status: draft
title: "d293 — shell observability: bridge shell logs out of process, and retire the shell that owns data-plane logic"
parent: architecture
depends-on: [d045, d121, d151, d154, d155, d157]
references: [d113, d137, d139, d166, d181, d221, d244, d279, d287, d290, d291]
tags: [observability, shell, bash, systemd, journald, otel, tracing, audit, draft]
---

# d293 — shell observability and the thinning audit

This record answers two questions about the shell scripts in this tree: what
separates their `log.sh` records from native systemd journal fields and OTel log
records, and which scripts are worth thinning out or moving into a runtime with
an OTel SDK. It is a research record; the shell bridge and the ports described
here are proposals, not implemented decisions.

## Status

Investigation finished; the first bridge slice is implemented. The counts and
script findings below are measurements of the tree at the time of this record.
The first `otel-flightrecorder` slice and the Go, Node and Python SDK wiring
exist (`docs/d157` and `otel-flightrecorder/README.md`), and
`otel-flightrecorder --capture-jsonl` now implements the stdout/stderr d151
bridge with plain-stream fallback, and the recorder writes its own structured
logs and live OTLP records to journald under systemd (`docs/d299`, including
the capture adapter's mirrored records); the shell-side ports and
`BASH_XTRACEFD` proposal remain open.

## The shell surface

The tree carries 60 shell files totalling 9,179 lines: 50 `#!/bin/sh` scripts
and 10 `#!/bin/bash` scripts. Eighteen of the 60 are test scripts and account
for 3,736 lines; the rest are operator entries, QA gates, packaging scriptlets,
cleanup tools and data-plane orchestrators.

Shell logging has three copies of the same kernel:

- `log.sh` at the repo root;
- `cleanup/lib/log.sh`;
- `vault/lib/log.sh`.

Each emits the `d151` shape as JSON lines, or `logfmt` when `LOG_FORMAT=logfmt`
is set:

```json
{
  "msg": "step start",
  "step": "10-fetch-hf-manifests.py",
  "ts": 1756824000000,
  "severityNumber": 9,
  "tool": "llm-local-inference/run-all"
}
```

The scripts carry no `JOURNAL_STREAM` detection, no journal socket writer, no
`OTEL_EXPORTER_OTLP_ENDPOINT` path, no trace or span context, and no transport
lifecycle. `log.sh` is a record producer, not a sink.

## Distance to systemd structured logs

When a shell script runs under `StandardOutput=journal` or
`StandardError=journal`, journald stores each line as a `MESSAGE` with systemd
metadata attached (`_SYSTEMD_UNIT`, `_PID`, `_TRANSPORT=stdout`, and so on). The
JSON fields stay inside `MESSAGE` text. `journalctl -p` cannot filter on
`severityNumber`, and `journalctl -o json | jq` sees one opaque string rather
than `TOOL`, `STEP` or `SEVERITY_NUMBER` fields.

That leaves the shell at the opposite end of `docs/d155`'s requirements from
`estige`:

- the stream line is present, but it is not structured to the journal;
- there is no `PRIORITY`, `SEVERITY_NUMBER`, `SYSLOG_IDENTIFIER` or custom field
  on the journal entry;
- there is no absent-journal fallback, because there is no journal path in the
  first place;
- there is no duplicate-entry rule for a wrapper that also lets systemd capture
  the child's stdout.

The protocol is a Unix datagram to `/run/systemd/journal/socket` carrying
`FIELD=value` lines, with the binary length form for values that contain a
newline, exactly as `estige/journald.go` writes it. A POSIX shell has no
builtin that creates an `AF_UNIX` `SOCK_DGRAM` socket. That is the hard part of
the gap, not the record shape.

The available shell-side substitutes are limited:

| mechanism                          | structured fields                         | cost and limit                                                          |
| ---------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `StandardOutput=journal`           | no, only `MESSAGE`                        | free, but fields stay JSON text                                         |
| `systemd-cat`                      | no, only message, priority and identifier | cannot attach custom fields                                             |
| `logger -t` / `/dev/log`           | no custom fields                          | syslog priority and tag only                                            |
| `logger --journald`                | yes, where util-linux provides it         | one process per event; exact input format and availability vary by host |
| helper or supervisor on the socket | yes                                       | one process that owns the socket, child streams and exit status         |

So the shell-to-systemd gap is a transport gap with a clear bridge shape. A
supervisor that reads the child's records and writes journal datagrams satisfies
the `d155` contract without changing a script's `log.sh` call sites.

## Distance to OTel logs

The d151 record maps cleanly onto the OTel logs data model:

| shell record field        | OTel log field                                                |
| ------------------------- | ------------------------------------------------------------- |
| `msg`                     | `Body`                                                        |
| `ts` (epoch milliseconds) | `TimeUnixNano` (`ts * 1e6`)                                   |
| `severityNumber`          | `SeverityNumber`                                              |
| named fields              | log attributes                                                |
| `tool`                    | instrumentation scope name, or `service.name` in the resource |

The missing half is everything around the record:

- **Transport.** No OTLP exporter, endpoint, batching or flush.
- **Resource identity.** No `service.name`, environment or instance resource;
  `tool` is only a record field.
- **Trace correlation.** No W3C `traceparent`, no active span, no `trace_id` or
  `span_id` attached to the record.
- **Lifecycle.** A script can exit before a batch is sent; there is no owner for
  flushing on success, failure or signal.
- **Types.** Shell `log.sh` stringifies every field value; OTel attributes can
  preserve numbers, booleans and arrays when a bridge parses them.
- **Signal mapping.** `severityNumber` is already OTel's numeric field, so no
  level translation table is needed.

The shell is therefore one process-boundary bridge away from correct OTel log
records, and zero percent implemented on the transport, resource and trace
context.

## Running shell under a supervisor

Yes: running `bash` or `sh` under a parent process that owns the streams is the
usual answer, and it is the same process-boundary seam `docs/d154` identified.
The parent can be a small dedicated bridge, a collector shim, or a mode on
`otel-flightrecorder`.

The parent holds the pieces the shell cannot:

1. **Create the trace.** Start a span for the script, set `TRACEPARENT` in the
   child environment, and export the span when the child ends.
2. **Own stdout and stderr.** Capture lines, parse the `d151` JSON record, and
   either write journald datagrams or build an OTLP log record with the parent's
   resource and the script's trace context.
3. **Own the exit status.** Only the parent sees `waitpid`, the exit code and
   the terminating signal. A pipeline filter sees EOF and cannot tell success
   from failure, which is why the exit-status trigger belongs here.
4. **Flush before exit.** The parent drains the OTLP exporter or journal socket
   before it reports the child's status.
5. **Choose one sink.** The parent either owns the child's stdout/stderr and
   writes the journal/OTLP sink itself, or it leaves the stream to systemd. It
   must not do both for the same line (`d155` R5).

Under systemd the unit invokes the supervisor instead of the script, for example:

```text
ExecStart=/usr/local/bin/otel-flightrecorder --exec -- /path/to/script
```

The supervisor can detect `JOURNAL_STREAM` the way `estige/journald.go` does and
write native datagrams when systemd attached this process to the journal. When
no journal is present it can keep the plain stream or forward OTLP, so a
terminal run and a serviced run share one binary.

The two other common placements are collectors and sidecars:

- **Collector tailing JSONL.** The script keeps writing JSON lines to stdout or a
  file; an OTel Collector `filelog` receiver with a JSON operator, or a log
  shipper such as Fluent Bit, Vector or Alloy, parses the line and adds resource
  attributes. This is the usual container and Kubernetes pattern. `docs/d157`
  already lists the `filelog` JSON path as an open question.
- **Journald receiver.** `journalctl --output=json` or a collector receiver reads
  journal entries; custom fields arrive only if something wrote native journal
  fields first. A JSON line in `MESSAGE` still needs a JSON parse on the way out,
  so the supervisor path is cleaner when fields matter.

Per-event `logger --journald` or `curl` calls from `log.sh` are possible for
low-volume operator scripts. They fork per event, put transport on the script's
path, and lose batching and ordering guarantees; they are a fallback, not the
default design.

## `BASH_XTRACEFD` under a supervisor

`BASH_XTRACEFD` can be handled by the same parent. The parent creates a pipe or
file descriptor, passes the write end to the child, sets `PS4` and
`BASH_XTRACEFD`, and the bash script enables `set -x`. The trace never enters
the JSONL stream:

```bash
exec {fd}>>"$trace"
BASH_XTRACEFD=$fd
set -x
```

The parent reads the trace descriptor and can attach each line as a span event
or a debug log record on the script's span. The limits are real:

- **Bash only.** POSIX `sh` and dash have no `BASH_XTRACEFD`; `sh -x` writes to
  stderr and would corrupt a JSONL stream unless the parent separates stderr.
  Running a POSIX script under bash changes semantics, so a port or a wrapper
  cannot assume it is safe for every script.
- **Xtrace is diagnostic text.** It records expansions and command arguments,
  not a call graph or a semantic event. Turning it into spans is heuristic.
- **Secrets leak into the trace.** `set -x` expands command arguments and
  variables, including credentials, into the trace text. Scripts that handle
  vault material must keep tracing off around those commands or the trace must
  be filtered.
- **It is opt-in.** The default supervisor path does not enable xtrace; a
  wrapper flag or a bash-only prelude opts a script in.

`vm-bench.sh` is the clearest bash candidate for an opt-in xtrace stream: it is
326 lines of host orchestration with libvirt, SSH and cloud-init steps, and it is
run by an operator rather than as a hot service.

## Scripts worth thinning or embedding

The inventory was measured from the working tree: line counts, shebangs, `exec`
shims, `jq`, `duckdb` and `curl` call counts, and the existing unit tests. Test
scripts are counted separately because they follow the implementation they
cover.

### Thin out of existence

Two datalakehouse entries are pure execution shims:

| script                                   | lines | what remains after the shim                                                | thinning path                                                                                                          |
| ---------------------------------------- | ----- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `datalakehouse/managed-ingest-daemon.sh` | 13    | `cd` to repo, `exec ./node-run.sh datalakehouse/managed-ingest-daemon.mjs` | point the service or operator entry at `node-run.sh` with `WorkingDirectory`; teach the launcher or unit the repo root |
| `datalakehouse/browse-daemon.sh`         | 15    | `cd` to repo, `exec uv run datalakehouse/browse-daemon.py`                 | make the Python entry PEP 723 self-contained or point the unit at `uv run --script` from a known directory             |

Both scripts exist so a daemon starts “the repo's way”; neither holds logic that
needs shell. Removing them requires updating the service/runbook spelling rather
than changing behavior. `managed-ingest-daemon.sh` is also named in
`managed-ingest-daemon.mjs`'s usage string, so the Node entry and its docs move
together.

Two git entries are already thin wrappers over Node bodies:

- `git/-forge-mirror.sh` (64 lines) and `git/maintain.sh` (53 lines) parse
  `--lock-timeout` and then call `with_farm_mutation_lock` from
  `git/farm-lock.sh`.
- The flock fd mode is deliberately in shell (`docs/d121`, `docs/d166`): the
  kernel releases the lock when the holder dies and the wrapped command keeps
  its own exit status. The duplication worth removing is the two copies of the
  `--lock-timeout` argv scan, not the lock itself; one helper in
  `git/farm-lock.sh` can own the scan, leaving each entry an `exec` plus one
  call.

### Embed in an observable runtime

The four big datalakehouse data-plane scripts are the highest-value ports. They
carry 2,156 of the 9,179 shell lines (about 40% of non-test shell), with roughly
51 `jq` forks, 13 `duckdb` calls and a `curl` transport inside them:

| script                                    | lines | shell-heavy work                                                                                               | recommended home                                                                                                                     |
| ----------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `datalakehouse/managed-warehouse-fold.sh` | 903   | spool rotation, flock, DuckDB DDL, batch summary, changed-row quarantine, dead-letter queue, streaming batches | Python (already has `warehouse-pg.py` and host DuckDB CLI; `fcntl.flock` replaces the shell lock)                                    |
| `datalakehouse/harness-warehouse-sync.sh` | 677   | root discovery, lock, spool rotation, `jq` row shaping, `curl` upload, legacy `--rm` cleanup                   | Node ESM (already owns `harness-read.mjs` and `ingest-client.mjs`; native JSON and fetch)                                            |
| `datalakehouse/atuin-warehouse-sync.sh`   | 309   | atuin path/config precedence mirror, candidate resolution, `jq` plan, DuckDB or Postgres transport             | Python (already has `warehouse-pg.py`, `atuin-read.mjs` covers the reader; config and path resolution belong in a testable language) |
| `datalakehouse/cold-export.sh`            | 267   | snapshot staging, DuckDB parquet export, checksum manifest, atomic `current` rename                            | Python (filesystem, hashing, manifest and subprocess management are standard library work)                                           |

The win is observability as much as maintainability: each of these scripts
becomes a process with a logger, a span per source/batch/table, counters for
accepted/changed/quarantined/failed rows, and a real exit boundary for OTel
export. The host `duckdb` binary remains a subprocess because `docs/d287` makes
the host CLI the engine; that does not stop the orchestrating process from being
observable.

Two adjacent scripts can stay shell unless the data-plane port pulls them in:

- `vm-bench.sh` (326 lines) is an operator benchmark; the benefit is an optional
  `BASH_XTRACEFD` stream and wrapper span, not a full port.
- `vault/environment.sh` (137 lines) is an `exec` chain that must preserve the
  target's status and signals; shell is the right thin layer. Its
  `provision-infisical.sh` (207 lines) is host provisioning and stays low
  priority.

### Keep as shell

Several groups are shell by contract, not by inertia:

- **Root QA and toolchain entries** (`lint.sh`, `test.sh`, `unit.sh`,
  `freshness.sh`, `dev-tools.sh`, `npm-tools.sh`, `node-run.sh`, `npm-run.sh`,
  `check-types.sh`): they bootstrap the interpreters and gates that everything
  else runs on. Porting them would create a runtime dependency in the bootstrap
  itself. Moving individual text gates out of `lint.sh` into Node scripts is
  possible later, but it does not change observability.
- **`cleanup/`** (the shared `lib/cleanup.sh`, `lib/log.sh` and ten
  `clean-*.sh` wrappers): `find`, `git` guards and per-kind scripts are a
  documented contract, and cleanup runs offline with no service telemetry need.
- **`estige/packaging/ol/*.sh`**: RPM scriptlets must be shell.
- **`vault/provision-infisical.sh`**: host package/clone/build provisioning is
  closer to a package manager recipe than a service.
- **The three `log.sh` copies**: keep them as record producers; change the
  transport around them, not the call sites. Their copies are intentional under
  the `d113` copy-unit rule.
- **Most `*/*.test.sh`**: 18 files and 3,736 lines. Test scripts that exercise
  shell shims stay shell; tests whose subject moves to Node or Python move with
  it and shrink this category.

### What the port must not do

- Do not force every `/bin/sh` script under bash to gain `BASH_XTRACEFD`.
  Portability and script semantics matter more than a trace stream.
- Do not add a `curl`/`logger` call inside `log.sh`. A per-event fork turns
  logging into a failure and latency path, and it cannot own flush or exit.
- Do not delete the shell record producer in the same change as the bridge.
  The bridge reads the `d151` shape as it exists, so the first slice can land
  without touching any script.
- Do not move the root QA sweep into Node before the runner problem in
  `docs/d244` is settled; `node-run.sh` itself has to exist before a Node port
  can start.

## Recommendation order

1. **Bridge first.** Add a line/JSONL capture mode to a supervisor (`otel-flightrecorder`
   or a small companion) that parses `d151` records, attaches resource and trace
   context, writes journald datagrams under systemd or OTLP when configured, and
   keeps the plain stream fallback. No shell call site changes.
2. **Thin the two datalakehouse shims.** Make the daemon entries self-starting
   from `WorkingDirectory` or `uv run --script`, then remove the 28 lines of
   shell wrappers between the service definition and the real entry.
3. **Dedupe the git lock argv scan.** Keep `farm-lock.sh`'s fd lock; move the
   repeated `--lock-timeout` parsing into it.
4. **Port `managed-warehouse-fold.sh` and `harness-warehouse-sync.sh` first.**
   They are the two largest, most `jq`/lock/transport-heavy scripts, and both
   already call Node/Python siblings for their inputs.
5. **Port `atuin-warehouse-sync.sh` and `cold-export.sh` after the fold and sync
   establish the datalakehouse logger and span conventions.**
6. **Add opt-in `BASH_XTRACEFD`** to the supervisor for bash scripts such as
   `vm-bench.sh`, with a documented warning about secret expansion.

## Verification

The audit was verified against the working tree, not inferred from the docs:

- `wc -l` and shebang scan over all 60 tracked `*.sh` files outside
  `node_modules`/`.venv`/`.thinkrail`;
- `exec` shim scan and `jq`/`duckdb`/`curl` call counts for the datalakehouse
  scripts;
- inspection of `log.sh`, `vault/lib/log.sh`, `cleanup/lib/log.sh`,
  `estige/journald.go`, `git/farm-lock.sh`, and the datalakehouse daemon and
  data-plane entries;
- the existing `./test.sh` sweep passes at the commit this record was written
  against, and the documentation gates pass for this record.

## Open questions

- ~~Whether the shell supervisor lives inside `otel-flightrecorder` as a
  `--capture-jsonl` mode or as a separate small binary that emits into the same
  collector/recorder endpoint.~~ `--capture-jsonl` now lives on the supervisor;
  the journald transport and shell ports remain open.
- Whether `logger --journald` is reliable enough across the tree's Termux and
  Oracle Linux hosts as the no-wrapper fallback, or whether only a socket-writing
  helper is supported.
- Whether a `datalakehouse` logger wrapper is one shared module across Python
  and Node, or each language's existing `d151` kernel plus a unit-local OTel
  module, respecting the `d113` copy-unit rule.
- Whether `BASH_XTRACEFD` output is worth parsing into span events at all once a
  wrapper owns the script span; command-expansion text can be noisy and secret
  bearing.
- Whether `harness-warehouse-sync.sh`'s node lock can use the existing shell
  `farm-lock`/`flock` helper without reintroducing a shell script owner, or
  whether the port uses an OS lock primitive directly.
