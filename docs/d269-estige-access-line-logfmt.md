---
id: d269
type: module-design
status: active
title: "d269 — the access line is a logfmt record, and the Combined Log Format retires"
parent: estige
depends-on: [d106, d155]
references: [d073, d085, d134, d151]
tags: ["estige", "logging", "observability", "logfmt", "contracts"]
---

# d269 — the access line is a logfmt record

Every HTTP surface on the exit wrote one stock Combined Log Format line per
request, beside session records that were already logfmt (d106) and a
`seen_hosts` record that was already JSON (d151). The access line joins the
session records: one record family, one `key=value` shape, one predicate that
reads the whole stream. The Combined Log Format leaves the tree, and d155's R6
with it.

## Status

Active — implemented. `logging.go`'s `accessRecord` renders the line and the
journal fields, `main.go`'s `logAccess` maps a request onto it, and the format
it replaces is gone: the CLF formatter, the response wrapper's status capture,
and the one-caller `logCombinedRequestURI` wrapper. `observability_test.go`
pins the shape; `h2windowed_test.go` counts mode E's windows by the record now.

## Problem

The stream had four shapes. Session records were logfmt (`ts= role= event= …`,
d106), the `seen_hosts` hint was JSON (d151), the operational sentences were
`[estige] …` / `[vpn-relay] …` free text carried to the journal as MESSAGE
(d155), and each request wrote a positional Combined Log Format line.

CLF was a deliberate choice, and its reasons were real. It is what GoAccess,
ELK and every stock web-log reader parse without a custom decoder; d134 found
the precedent in Squid, which emits CLF beside its own structured lines at a
chosen debug level and documents the cost of mixing. A log a third-party tool
can read costs nothing to write, and the tree has no such reader.

What the format cost the tree that does read it:

- **No key on the access line.** Every other record answers to `role=`,
  `event=` and `id=`. The access line answered to none of them, so a query
  about one session had to exclude it by syntax and a query about failing
  requests had to parse a positional line — two disciplines in one stream,
  which is exactly the cost d134's Squid finding names.
- **A second clock, in a second syntax.** The bracketed local timestamp cannot
  be compared with the epoch-millisecond `ts` that orders every other record,
  so no single filter can order the stream.
- **A capture nobody read.** The response wrapper carried a `status` field and
  a `recordSwitched` method so an interceptor could print `%>s` for the CLF
  line. When the access line moved to explicit call sites, every caller passed
  the status it committed — a hijacked upgrade and a full-duplex body never
  route one through the wrapper — so the field was written by two methods and
  read by nobody, and `recordSwitched` existed only to feed it.

## Decision

### One more event value, not a second discriminator

The access record carries `event=request`. d106 counted three events because
it counted session events: a session opens, closes, or never opens. A request
is a fourth record class, and one discriminator for the whole stream is worth
extending the vocabulary — a reader asks `event=request` the same way it asks
`event=close`, and no consumer has to learn which key its record family uses.

### The record

```txt
ts=1796012046359 role=exit event=request status=200 bytes=42228 duration_ms=2073 method=POST uri="/vpn" proto=HTTP/2 remote=127.0.0.1 referrer="-" ua="Go-http-client/2.0"
```

- `ts` leads, so a stream sorted by its first field is a stream in time order;
  `role`/`event` follow, then the numbers, then the request's identity, then
  the client's strings.
- `uri`, `referrer` and `ua` are `%q`: they are client-supplied, so a space or
  a newline must not forge a second record. `method` and `proto` print bare —
  Go's request parser admits token bytes only, so neither can carry the
  delimiter. `referrer`/`ua` use `-` when absent, the marker a CLF reader knew.
- `remote` is the host part of `RemoteAddr`; the port is the client's
  ephemeral one and answers no question.
- `duration_ms` is on every line. `writeFunnel404` captures its own start time,
  so the 404 path — whose share of the stream is the unauthenticated probes —
  no longer silently drops the field.
- `uri` still comes from `accessURI`, so the absolute-form `http`/`ws` branch
  keeps stripping its query (d106's presigned-URL finding; d085's "nothing
  request-shaped is credential-class" was scoped to the allowlist relay).
- Journal fields: `EVENT`, `ROLE`, `STATUS`, `BYTES`, `DURATION_MS`, `METHOD`,
  `URI`, `PROTO`, `REMOTE`, `REFERRER`, `USER_AGENT`, and no `TS` — journald
  stamps `__REALTIME_TIMESTAMP`, and a second clock in the payload is a second
  truth (d155).
- `role=exit` is set by `logAccess` because the access surface belongs to the
  exit: the relay's local door writes session records, not access lines.

### The deletions

`loggingResponseWriter.status`, its `WriteHeader` override, `recordSwitched`
and its call site, and `logCombinedRequestURI` (a one-line wrapper with one
caller, against the Direct priority). `size` and `start` stay — they are the
byte count and duration the record prints. `log.SetFlags(0)` stays because the
records carry their own clock and the operational sentences stay bare; the
comment that explained it as "the CLF grammar" is rewritten.

### One builder

`logfmt`/`newLogfmt`/`add` in `logging.go` build both record families, so the
quoting rule and the field syntax have one home.

## Consequences

- A CLF reader — GoAccess, an ELK CLF codec, a shell `awk` on `$9` — no longer
  reads this edge. Nothing inside the tree did; the operator's reader is `jq`
  or `grep` on `key=value`.
- `journalctl -o cat` yields logfmt lines, `-o json` yields the same fields it
  already had (`STATUS`, `BYTES`, `DURATION_MS`) plus the request identity.
  MESSAGE stays byte-identical to the stream text (d155's R3).
- The event vocabulary is four values. A predicate written against "three and
  only three" grows one case.
- One fewer dead field and method on the hottest request path.
- The closing brace of the change: every structured line in the stream now
  begins with `ts=` in one syntax, which is what makes a single sort or
  `select(.ts > …)` filter correct over the whole file.

## Alternatives rejected

- **Keep CLF.** The access line stays unjoinable, the stream keeps two clocks
  and two disciplines, and the reasons for CLF were never ours: no parser in
  this tree reads it (d134 names the cost of mixing, not a benefit).
- **JSON for the access record.** It matches the `seen_hosts` spill file, but
  the session records beside it are logfmt, and one stream with two encodings
  makes every reader sniff its first byte. `seen_hosts` keeps JSON because it
  is a file a machine reads (d151); the stream is what a person reads.
- **A second discriminator (`kind=access`).** Two keys for one question: a
  reader would have to know which record family carries which key, which is
  the confusion the shared `event=` removes.
- **Keep CLF in MESSAGE, add fields to the journal entry only.** The journal
  becomes queryable and the terminal stream stays positional — the surface an
  operator reads during an incident is the one that gains nothing.
