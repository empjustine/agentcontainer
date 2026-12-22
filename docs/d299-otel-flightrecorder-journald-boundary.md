---
id: d299
type: module-design
status: draft
title: "d299 — otel-flightrecorder journald boundary: structured output, and why inbound journald logs are not symmetric"
parent: otel-flightrecorder
depends-on: [d155, d157, d293]
references: [otel-flightrecorder, d151]
tags: ["otel-flightrecorder", "journald", "systemd", "observability", "otel"]
---

# d299 — otel-flightrecorder journald boundary

`otel-flightrecorder` now writes its own structured logs through journald when
it runs under systemd, rather than leaving them as plain stderr lines. This
record documents that output path and the verified issues that separate it from
accepting inbound journald structured logs (a journald-aware child that does
not speak OTLP).

## Status

Output side implemented in `otel-flightrecorder/journald.go`: detection by
`JOURNAL_STREAM`, native datagram output, structured own logs, conversion of
live OTLP records to journald entries with stderr fallback, and capture-adapter
mirroring. Inbound journald datagram capture is **not** implemented; the
constraints and the possible designs are recorded below.

## Output: systemd journald sink

When the recorder is a systemd service whose stdout/stderr is attached to the
journal, systemd sets `JOURNAL_STREAM=<device>:<inode>`. The recorder compares
that value with `fstat` of its own stdout/stderr, exactly as `estige` does
(d155). On a match it opens `/run/systemd/journal/socket` as an `AF_UNIX`
`SOCK_DGRAM` socket and writes one native journal datagram per record:

- `PRIORITY` and `SEVERITY_NUMBER` from the record's severity;
- `SYSLOG_IDENTIFIER=otel-flightrecorder` and `TOOL=otel-flightrecorder`;
- `MESSAGE` with the record text;
- structured fields such as `EVENT`, `TRIGGER`, `ERROR`, `SERVICE_NAME`,
  `TRACE_ID`, `SPAN_ID`, `DURATION_MS`, and sanitized uppercase attributes.

Values containing a newline use the journald binary field form
(`FIELD` newline, eight-byte little-endian length, bytes), so a value cannot
forge a second field. Field names are uppercase `[A-Z0-9_]`; arbitrary OTLP
attribute names are sanitized and reserved names (`MESSAGE`, `PRIORITY`,
`SEVERITY_NUMBER`, `SYSLOG_IDENTIFIER`, `TOOL`, `TRACE_ID`, `SPAN_ID`) are
prefixed rather than overwriting the envelope.

The sink changes what goes to journald, not the recorder ring:

- **Recorder operational logs** (startup errors, dump failures/truncation,
  upstream errors, capture errors) go to the journal sink instead of naive
  stderr lines. If the socket is absent or disappears, the logger falls back to
  stderr text and never fails the recorder (d155 R2).
- **`--mode live`** maps each received OTLP log record or span to a structured
  journal entry instead of writing raw OTLP JSON to stderr. Log bodies become
  `MESSAGE`, OTLP severity becomes `PRIORITY`/`SEVERITY_NUMBER`, resource and
  log attributes become fields, and trace/span IDs are attached. Spans carry
  `EVENT=span`, status severity, trace/span IDs and duration. Without journald,
  live mode keeps the OTLP JSON stderr stream (d157).
- **`--capture-jsonl`** converted d151 records are mirrored to the journald sink
  when journald is active; in quiet mode the capture adapter emits them
  directly, while live mode emits them through the normal live path, so no
  record is duplicated. Non-JSON lines still pass back to stdout/stderr and are
  therefore recorded by systemd as ordinary stream messages.
- **Dump payloads** keep their d157 contract: the NDJSON payload goes to stderr,
  which systemd may capture as stream text. It is a machine payload, not a log
  record, and is intentionally not rewritten as journald fields. No on-disk dump
  path is supported (d157 amendment).

No flag selects this path: detection is the `JOURNAL_STREAM` fact, matching
d155's rule that the environment describes the deployment rather than adding a
verbosity knob.

## Inbound: accepting journald structured logs

The inbound case is a child that is journald-aware (writes native journald
datagrams) but OTel-logs-unaware. The following constraints were verified
against the protocol and the in-tree implementations:

### The journald socket is write-side only

`/run/systemd/journal/socket` is an `AF_UNIX` `SOCK_DGRAM` endpoint owned by
`systemd-journald`. Clients connect and send `FIELD=value` datagrams; journald
is the receiver and stores entries in its journal files. A parent/supervisor
cannot bind a second listener on that path and cannot read the child's datagrams
from it. The recorder's existing OTLP Unix socket is a different socket
(created per run); a child that writes to `/run/systemd/journal/socket` sends to
journald, not to its parent.

### `JOURNAL_STREAM` is not a socket redirect

`JOURNAL_STREAM` names the device and inode of the stdout/stderr stream systemd
attached to the journal. It is not a path override for the native journald
socket, and libsystemd's `sd_journal_send`/`logger --journald` clients use the
system socket path without a standard environment override. In-tree
`estige/journald.go` also keeps its socket path as a package variable, not an
environment setting (d155). A child that inherits `JOURNAL_STREAM` while its
stdio is a pipe (for example under `--capture-jsonl`) will not see a matching
stream in its own `fstat`, so it may fall back to stderr for its d151/logfmt
records; it does not redirect its datagrams to the recorder.

### A supervised child cannot simply be observed

Because the recorder does not own the journald endpoint, "capture the child's
journald datagrams" requires one of these designs, each with real costs:

1. **Cooperative proxy socket.**
   - The recorder creates its own `SOCK_DGRAM` socket and parses native
     journald datagrams (text and binary fields) into OTLP log records, with a
     defined mapping for `MESSAGE`, `PRIORITY`, `SEVERITY_NUMBER`,
     `SYSLOG_IDENTIFIER` and custom fields.
   - The child must be redirected to that socket. Generic apps have no portable
     socket-path setting; options are an application-specific configuration (as
     could be added to `estige`) or a mount namespace that bind-mounts the
     recorder's socket over `/run/systemd/journal/socket`.
   - Mount redirection requires namespace/mount capability and works
     differently under rootless containers and user services; it also changes
     where the child's entries go. If journald must still receive them, the
     recorder has to fan out each datagram to the real journald socket.
   - Sender credentials/pid metadata: journald normally adds trusted `_PID`,
     `_UID` and similar fields from the datagram sender's credentials. A proxy
     receives the child's datagram and must either preserve/synthesize the
     needed metadata (using `SO_PASSCRED`/child pid) or accept the loss when
     converting to OTLP.
   - Datagram size, field-name validation and ordering still need the same
     journald protocol limits; large/multiline values use binary fields.

2. **Journald reader (`journalctl --follow --output=json` or a journal-file
   reader).**
   - This works without cooperation from the child, but requires a running
     journald and read permission for the child's entries. It is unavailable in
     containers/runit/Termux hosts without journald.
   - Attribution is approximate: `_PID` identifies the sending process, not
     descendants; filtering by unit/cgroup can include the recorder's own logs
     and sibling work unless a distinct cgroup/unit is arranged.
   - Startup/drain races: a child can exit before journald has flushed and the
     follower has read its last entries. A cursor/follow loop needs an explicit
     drain timeout, which still may lose the final tail or include later
     entries.
   - A cgo-free static recorder would use `journalctl` as a subprocess or parse
     journal files itself; the binary journal format is not a small parser.
   - JSON output is journald's field view, not the original datagram: internal
     `_*` fields, arrays for repeated fields, binary/`MESSAGE` encoding and
     journald timestamps need a mapping policy. Running the reader alongside
     stdout/stderr capture risks duplicate records.

3. **In-tree cooperative producer.**
   - `estige` is already the one in-tree journald producer and already has an
     OTel sink (`estige/otel.go`) that emits OTLP logs when
     `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Running it under the recorder
     therefore already delivers OTel logs without an inbound journald parser.
   - For other journald-aware applications, a cooperative socket setting would
     have to be added per application; it is not a general bridge.

### What is needed before implementing inbound capture

- Choose whether the contract is **cooperative** (proxy socket, explicit
  producer setting or namespace bind) or **journal-reader** (best-effort
  host-side follow with drain semantics). They solve different deployments and
  must not be conflated.
- Define the native datagram parser and field mapping, including binary fields,
  severity mapping (`PRIORITY` to OTel SeverityNumber), resource identity,
  timestamps, trace/span conventions and field-name validation.
- Define metadata and fan-out semantics: preserve/forward entries to real
  journald, avoid duplicate stream records, and state what happens to sender
  `_PID`/`_UID` metadata.
- Prove the deployment prerequisites (journald socket visibility in containers,
  mount-namespace permissions, journal read ACLs) and add a real-systemd
  integration test; the current test host has no journald socket, so protocol
  tests use a `net.ListenUnixgram` fixture.

## Alternatives rejected

- **Read `/run/systemd/journal/socket` as a parent.** It is journald's
  receiving socket, not a broadcast or readable journal stream.
- **Assume `JOURNAL_STREAM` selects a journald socket path.** It identifies the
  stdio stream only; no portable path override exists.
- **Replace `--mode live` with journald output unconditionally.** Without
  systemd detection the recorder must keep its OTLP JSON stderr contract.
- **Treat `journalctl -o json` as lossless datagram capture.** It adds journald
  metadata, drops the original datagram framing and has drain/attribution
  limits; it is an adapter, not the primary contract.
