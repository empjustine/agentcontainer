---
id: jvm-framework-fit-and-git-toy
type: architecture-design
status: draft
title: "JVM framework fit and the proposed minimal Git viewer"
parent: architecture
references:
  [
    sbex,
    sbex-memory,
    sbex-container-image,
    sbex-datalakehouse-port,
    sbex-observability,
    d193,
    d291,
    d113,
    design-priorities,
  ]
tags: ["jvm", "frameworks", "micronaut", "helidon", "quarkus", "vertx", "git", "toy", "research"]
---

# JVM framework fit and the proposed minimal Git viewer

This document records two findings: `sbex` is not a suitable candidate for a
wholesale port to Micronaut, Helidon, Quarkus, Vert.x, or Clojure SCI, and a
minimal `gitk`/`git gui`-style viewer is a better small vehicle for comparing
those JVM stacks. It does not select a framework, specify a complete Git client,
or report measured framework runtime. A reader assessing a JVM migration or a
local Git viewer needs the `sbex` measurements and the resource and security
constraints named below.

## Status

Draft. The framework findings are static, drawn from the checked-in code and
docs, and no benchmark exists in this tree. The Git toy is proposed, not
implemented.

## Findings on sbex

`sbex` is a four-module Spring Boot example with 63 main Java files (about 7.4k
lines), 11 test classes (about 1.2k lines), and 23 documents. Its teaching value
is tied to Spring-specific mechanisms:

- `@ConfigurationProperties`, Bean Validation, `@Transactional`, `JdbcTemplate`,
  and Flyway integration.
- Spring AMQP listener transactions and after-commit publishing.
- Actuator probes, Micrometer/OpenTelemetry wiring, and MVC `ProblemDetails`.
- WebFlux/Reactor, virtual-thread configuration, and the servlet/reactive split.
- Spring AOT, extracted-jar CDS training, and GraalVM native hints.

A Micronaut, Helidon, Quarkus, or Vert.x version is therefore a second
implementation rather than a port. It needs new transaction boundaries, AMQP
acknowledgment and error mapping, configuration binding, observability, test
slices, native metadata, static analysis, and a parallel set of documents. That
duplication conflicts with the repository's [design
priorities](design-priorities.md) and makes the Spring-specific lessons drift
from the code.

The recorded measurements in [d193](d193-spring-boot-4-1-migration.md) set the
scale for the example:

- Spring Boot 4.1.2 boot took 2.5 s for the servlet application and 2.8 s for
  the reactive application.
- A CDS restart took 1.4 s, with a 59 MB archive; a JDK 25 AOT cache measured
  82 MB.
- Those figures are startup time and cache size, not RSS or heap. No framework
  port has a recorded RSS comparison in this tree.

Most of that startup belongs to the application stack and its dependencies:
Tomcat or Netty, Jackson, logging, JDBC drivers, Flyway, Rabbit, Hikari, and
class loading. The framework container is one contributor among them. The
existing levers in [sbex memory](../sbex/memory.md) cover the larger wins:

- Bound heap and non-heap regions, use virtual threads, and bound pools.
- Run the extracted deployment layout instead of nested fat-jar class loading.
- Use CDS on Java 21 or the AOT cache on Java 25.
- Choose a GraalVM native image only after cold start or idle RSS demands it.

[sbex container images](../sbex/container-image.md) states the migration rule:
a compile-time-DI framework such as Micronaut can build somewhat leaner images,
but the gap does not justify migration on image size alone. A benchmark on the
representative service comes first.

## Framework fit

| Platform         | Fit for a full sbex port        | Fit for a minimal Git toy | Main work or caveat                                                                                                                                        |
| ---------------- | ------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Micronaut        | Good                            | Good                      | Compile-time DI and an ecosystem for HTTP, serialization, JDBC/Data, Rabbit, management, and OTel; still needs equivalents for Spring semantics and tests. |
| Helidon          | Fair; SE is explicit, MP is CDI | Best fit for footprint    | Helidon SE has no mandatory DI or reflection container; JSON, JDBC, migrations, AMQP, metrics, and security are explicit wiring.                           |
| Quarkus          | Best full-stack fit             | Fair                      | Closest ecosystem coverage for a full service; build-time augmentation and extension behavior differ from Boot; native builds need GraalVM or Mandrel.     |
| Vert.x           | Poor without building the stack | Good                      | Toolkit with no DI or transaction container; all blocking work goes on worker pools; configuration, serialization, and observability are application code. |
| Clojure SCI      | Not applicable                  | Not recommended           | Embedded interpreter for scripts, configuration, or plugins inside a host JVM; it does not remove JVM startup or heap.                                     |
| JDK `HttpServer` | Not applicable                  | Baseline                  | Near-zero framework dependencies; separates JVM and Git cost from framework cost.                                                                          |

Clojure SCI is an interpreter, not a web framework. A host still supplies the
HTTP server, routing, JSON, and Git process wrapper, and the JVM floor remains.
If a Clojure runtime is the goal, plain Clojure with Ring/Reitit or Babashka is
the relevant comparison; SCI belongs only in a later plugin or configuration
layer.

The JVM-versus-native axis is larger than the framework choice for a small
local tool. A compile-time-DI framework reduces configuration scanning, proxy
generation, and class metadata, while the JVM floor and embedded server remain.
A native image removes the JVM and changes cold-start scale, but it requires a
supported GraalVM host and metadata for reflective libraries. A long-lived local
server spends most of a session in the browser and Git subprocesses, so startup
matters mainly when the process is launched per repository or per view.

Termux/Android uses bionic, while standard GraalVM native-image targets are
glibc or musl. A JVM path requires a Termux JDK; native measurements belong on a
supported Linux or container host.

Framework versions are omitted on purpose: these findings describe mechanisms,
not a release pin.

## Lakehouse as the real port target

The order modules are pattern demonstrations; `sbex-lakehouse` is the workload
with a real contract. It has 32 main Java files (about 5.8k lines), about 550
lines of tests, four wire protocols, one hot store, one session spool, and an
HTTP-level conformance suite that can drive an external implementation with
`BROWSE_TEST_EXTERNAL=1` ([datalakehouse port](../sbex/datalakehouse-port.md)).
Of the 32 files, 21 import Spring and 11 contain no Spring import; the SQLite
queries, URL canonicalisation, search parser and index, JSON formatting, session
spool, and PDF worker are mostly framework-neutral.

The lakehouse is the defensible target for comparing frameworks, with two
scope revisions: storage is replaceable, and OpenTelemetry is required.

### Storage is replaceable

SQLite is not a hard format requirement of the lakehouse contract. Earlier
implementations stored compressed JSONL directly on POSIX storage, and the HTTP
protocol is the compatibility boundary. A port can use a storage engine with
stronger Java framework support, provided it preserves the durability and
concurrency properties the daemon relies on:

- Batch ingest is one atomic commit; dedupe, tombstone, and visit invariants hold
  across restart.
- Controlled shutdown flushes and closes cleanly with no committed loss.
- Uncontrolled termination leaves the store recoverable; committed loss is
  bounded, ideally zero, and recovery is automatic rather than manual repair.
- One process owns the local store with bounded pools, private file modes, and
  streaming reads.
- An explicit import or migration path covers any existing `browse.sqlite`
  data, while direct table compatibility is not required.

Direct SQLite assertions in the conformance suite need a storage-neutral
replacement or a port-specific adapter; those assertions read `BROWSE_DB` with
`sqlite3` in external mode.

The first candidate is **H2 in embedded file mode** over pure-Java JDBC. H2 has
no JNI library, works with Hikari and generic JDBC in Micronaut, Helidon SE, and
Vert.x, and has a Quarkus JDBC extension. It provides SQL transactions, crash
recovery, backup, and observability tooling. Two checks are mandatory:

- Rewrite SQLite dialect (`INSERT OR IGNORE`, upsert, `AUTOINCREMENT`, `PRAGMA`,
  and WAL assumptions) into H2-portable SQL, then run the full HTTP conformance
  suite against the result.
- Configure durability explicitly and prove it. H2's default write delay allows a
  bounded commit-loss window on failure; `WRITE_DELAY=0` trades throughput for
  synchronous commit durability. Test controlled shutdown, process kill, and a
  truncated or torn store before accepting the storage choice. Verify the
  pinned Quarkus extension's production support level and H2's native-image
  metadata needs.

An append-only zstd JSONL log with periodic snapshots remains a viable
framework-neutral option and preserves the original on-disk shape. Its
durability rests on checksummed, length-prefixed framing, an fsync policy per
batch or commit, atomic snapshot rename with directory fsync, one writer lock,
and recovery that truncates an incomplete tail. Search postings and compaction
remain application code. That path fits when minimal dependencies outweigh a
mature SQL engine; it is not the default when atomic transactions and recovery
are already the hard part.

Options rejected for this role: an external PostgreSQL server adds a daemon and
connection dependency; RocksDB and LMDB use JNI native libraries; DuckDB is an
analytical engine with native code; HSQLDB and Derby carry less ecosystem
support than H2.

### OTel is a requirement

The absence of OpenTelemetry from `sbex-lakehouse/pom.xml` is a gap in the port,
not a scoping decision. [sbex observability](../sbex/observability.md) applies:
traces, metrics, and logs export over OTLP through a collector, W3C trace
context propagates, logs carry `traceId` and `spanId`, exporter queues are
bounded, and attributes carry no secrets or PII. The lakehouse adds boundaries
that need spans: the three HTTP surfaces, JDBC transactions, session spool
append and fold, scheduled retry, PDF child process, and batch search or
ingest work. Raw JDBC and child processes need explicit instrumentation or an
OpenTelemetry Java agent; a framework HTTP extension alone does not cover them.
Native images need build-time OpenTelemetry support or explicit SDK wiring
rather than a Java agent.

Framework support differs in quality rather than presence: Quarkus has an
OpenTelemetry extension with HTTP and JDBC integration, Micronaut has tracing
and OpenTelemetry modules, Helidon has tracing integration, and Vert.x has an
OpenTelemetry module. Every candidate needs verification of JDBC spans, log
correlation, bounded OTLP export, background spool spans, and native-image
behavior. OpenTelemetry adds runtime footprint to every variant, which narrows
the raw startup and heap differences and shifts weight toward instrumentation
quality and maintainability.

With H2 removing the SQLite JNI obstacle, Quarkus becomes the strongest
full-service candidate, Micronaut the balanced compile-time-DI candidate,
Helidon SE the footprint-first explicit candidate, and Vert.x the raw toolkit
baseline. Every candidate still needs a spike for the three listeners in one
process and for blocking JDBC on virtual threads or event loops. H2's pure-Java
JDBC removes the `sqlite-jdbc` virtual-thread pinning issue but does not make
blocking JDBC safe on an event loop.

### Reference alignment

Checking against the reference daemons found drift in the managed session route;
`sbex-lakehouse` is equalized to the `d291` shape. [d291](d291-managed-ingestion-plane.md)
retires `/ingest/session` and its `seen.sqlite` ledger. The reference
`datalakehouse/managed-ingest-daemon.mjs` serves only `POST /ingest/v1`, accepts
a bare array or `{records: [...]}`, validates non-empty `source` and `kind` on
every record, appends every record without dedupe, adds
`append: {id, received_at}`, returns `{accepted, append_ids}`, and writes
`MANAGED_INGEST_SPOOL` (default `managed.ndjson`).

`sbex-lakehouse` serves the same route and contract: the legacy
`/ingest/session` answers 404, every accepted record is appended with a
server-assigned append identity, `seen.sqlite` is gone, the default spool is
`managed-warehouse/managed.ndjson` from `MANAGED_INGEST_SPOOL`, and the sender is
invoked with `--managed`. The managed ingress is a diode: a client can append
records but cannot read back, update, delete, or suppress a later record, and
the trusted fold owns every warehouse write. The hister `/api/delete` route stays
on the separate browser plane against the hot SQLite store; it never writes
MotherDuck. The browsing faces match the reference endpoints and storage shape;
commits since the port changed the browse daemon for the `managed-warehouse`
path rename and the bionic PDF rlimit, and the path rename is reflected in Java.

### Environment check

On the Termux host, OpenJDK 21.0.13.1, OpenJDK 25.0.5.1, and Maven 3.10.3 are
installed, and Maven Central is reachable. `sbex-lakehouse` packages with
`-DskipTests` on JDK 21 and JDK 25. Its tests cannot start because
`sqlite-jdbc` 3.53.4.0 ships a `Linux/aarch64` glibc library and no
`Linux-Android` library: boot fails with `NativeLibraryNotFoundException: No
native library found for os.name=Linux-Android, os.arch=aarch64`. A pure-Java H2
2.6.260 smoke test (file database, `WRITE_DELAY=0`, commit, reopen, query)
passes.

JVM framework and storage spikes are therefore testable on this host when they
avoid `sqlite-jdbc` JNI and GraalVM native images. The existing Spring lakehouse
baseline cannot run here without replacing SQLite or supplying an Android native
library. Native-image measurements remain on Linux or container hosts.

## Proposed Git toy

### Scope

Start with a read-only `gitk`-style history viewer. Add the mutating
`git gui` surface after the read-only viewer, security model, and resource
bounds are tested.

The minimum read-only feature set is:

- Open one repository from the startup working directory or a command-line
  argument.
- List refs and mark the checked-out branch.
- Page through commits in topological order with parent hashes for graph lanes.
- Show commit metadata, changed files, and a bounded patch.
- Render the graph and diff in the system browser.

Staging, unstaging, committing, and branch operations are a later stage.

### Shape

- Run a loopback-only HTTP server on `127.0.0.1` with an ephemeral port, and open
  the system browser or print the URL for headless use.
- Use the browser for rendering instead of Swing, JavaFX, or Tcl/Tk.
- Call the installed `git` binary through `ProcessBuilder` with fixed argument
  arrays; use no shell interpolation and no embedded JGit.
- Render the commit graph and diff in HTML, CSS, and small JavaScript from JSON
  or HTML fragment responses.
- Keep one process alive for the session with a single-instance lock and an
  idle timeout or explicit quit action; a browser tab close does not own the
  process.
- Keep blocking Git calls off reactive event loops, using virtual threads or a
  bounded worker pool.

### Git operations

The implementation owns the exact format strings; the table names the minimum
plumbing and its constraint.

| Concern         | Git plumbing                                                                                   | Constraint                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Repository      | `git -C <dir> rev-parse --show-toplevel`, `--git-dir`, `--is-inside-work-tree`                 | Resolve the directory once at startup; never accept an arbitrary path from a query.   |
| Refs            | `git for-each-ref`, `git symbolic-ref --short HEAD`                                            | Return ref name, object id, and type in a stable machine format.                      |
| History page    | `git log --topo-order --parents --date=iso-strict --format=...` or `git rev-list --parents`    | Page or stream; include parents; never load a large history into heap.                |
| Commit and diff | `git show --stat`, `git show --patch --no-ext-diff <sha>`, `git diff-tree --name-status -r -z` | Stream output and cap bytes with a visible truncation marker.                         |
| Worktree status | `git status --porcelain=v2 -z`                                                                 | Use `-z` for paths with spaces, newlines, or non-ASCII bytes.                         |
| Mutations       | `git add -- <paths>`, `git restore --staged`, `git commit -F -`, branch operations             | Serialize index mutations; let Git locks arbitrate and return exit status and stderr. |

Process hygiene applies to every operation:

- Run with `GIT_TERMINAL_PROMPT=0`, no pager, no external diff driver, and a
  controlled locale.
- Bound stdout and stderr, enforce a timeout, and kill child processes when a
  client disconnects.
- Keep no shell between the request and the Git argument vector.
- Limit concurrent Git children and finish large diffs with an explicit
  truncation response.

### HTTP surface and security

The minimum endpoint set covers refs, paginated history, one commit, one diff,
and worktree status:

- `GET /api/refs`
- `GET /api/log`
- `GET /api/commit/<sha>`
- `GET /api/diff/<sha>`
- `GET /api/status`

Mutating operations use `POST` or `PUT` endpoints with the same session token.
The exact JSON or fragment shape is open; the security properties are not:

- Bind `127.0.0.1` only, never `0.0.0.0`.
- Use an ephemeral port and an unguessable per-session token.
- Validate `Host` and `Origin` against the loopback address and port to block
  DNS rebinding and cross-site requests.
- Require the token on every API call and a CSRF token on mutations.
- Fix the repository at startup or explicit selection; reject repository paths
  supplied in requests.
- Serve only bundled static assets and generated API data, never repository
  files directly, so path traversal has no target.
- Default to read-only endpoints; expose mutations only after their tests pass.

### Framework-specific minimum

- **JDK `HttpServer` baseline:** bounded executor, `ProcessBuilder`, and a small
  JSON writer or one mapper. No framework dependency; this isolates framework
  overhead from JVM and Git cost.
- **Helidon SE:** `WebServer` and routing, a worker or virtual-thread executor,
  and a JSON mapper. Very small dependency set; the natural footprint baseline
  among the frameworks.
- **Micronaut:** controllers, Jackson serialization, configuration binding, and
  a blocking or virtual-thread executor for Git calls.
- **Quarkus:** REST, Jackson, and Arc with blocking or virtual-thread routes.
  Keep the extension set minimal; the full `sbex` stack would add many more
  extensions and build-time processing.
- **Vert.x:** router, body handler, static handler, and JSON encoding, with
  every Git call inside `executeBlocking` or a worker verticle. Set a small
  event-loop pool and keep event loops free of blocking calls.
- **Clojure SCI:** only as an optional scripting or plugin layer inside a host
  JVM. Plain Clojure/Ring/Reitit or Babashka is the runtime comparison; SCI adds
  interpreter work to the host process.

A small `-Xmx`, bounded direct memory and metaspace, a small history page size,
and a byte cap on diffs belong in every variant. Heap growth comes from loading
history or diffs, not from the page markup.

### Verification plan

Tests use temporary Git repositories generated by the suite:

- Empty repository, linear history, merges, renames, binary files, unicode and
  newline-containing paths, and a large history.
- Pagination, streamed diffs, truncation markers, timeouts, client disconnect,
  and child-process cleanup.
- Loopback bind refusal for non-loopback addresses, missing or wrong token,
  mismatched `Host` or `Origin`, cross-site mutation attempts, path traversal,
  and shell-injection attempts.
- Worktree status and mutation tests against a disposable repository, with
  index-lock conflicts reported as errors rather than hidden.

Measure every variant on the same host, JDK, flags, Git version, fixture
repositories, and page sizes. Record cold and warm startup, RSS after the first
history page, and peak RSS during a large diff. State the framework version,
heap and non-heap flags, CDS or native status, and page bounds with the result.
A variant earns the label minimal only after those measurements exist; rough
language or framework rankings are not evidence.

The `sbex` test wrapper in [sbex tests](../sbex/run.test.sh) skips loudly when
Java or Maven is absent, so a benchmark host needs a working JDK, build tool,
and Git toolchain.

## Recommendation

1. Keep `sbex` as the Spring Boot reference, and apply its existing memory,
   CDS/AOT, and native levers before treating a framework migration as a
   footprint fix.
2. Build at most a thin separate Git toy in its own unit folder, following the
   folder copy-unit rule in [d113](d113-retire-shared-lib-and-root-orchestration.md).
   Start with the JDK `HttpServer` baseline and Helidon SE; add Micronaut or
   Quarkus only when the comparison needs them.
3. Defer the `git gui` mutation surface until the read-only viewer, loopback
   security, and process hygiene pass their tests.
4. Keep Clojure SCI out of the server-runtime shortlist. Use plain Clojure with
   Ring/Reitit or Babashka if a Clojure runtime is required, and reserve SCI for
   a later scripting layer.
5. Run native-image measurements on a supported Linux or container host. On
   Termux/Android, restrict the comparison to the JVM path.
6. Treat `sbex-lakehouse` as the real framework port target: evaluate H2 or a
   carefully designed fsynced JSONL log for storage, include OpenTelemetry from
   the first port, and replace the conformance suite's storage-specific SQLite
   assertions with HTTP-level or adapter assertions.

## References

- [sbex](../sbex/README.md) — the Spring Boot example and its module map.
- [sbex memory](../sbex/memory.md) — heap flags, CDS, AOT cache, and native
  trade-offs.
- [sbex container images](../sbex/container-image.md) — extracted layout,
  native images, and the migration criterion.
- [d193](d193-spring-boot-4-1-migration.md) — the recorded Spring Boot startup
  measurements and version pin.
- [design-priorities](design-priorities.md) — the local, direct, terse, and
  untangled wording behind the no-port finding.
- [d113](d113-retire-shared-lib-and-root-orchestration.md) — the folder copy-unit
  rule for a new toy.
- [datalakehouse port](../sbex/datalakehouse-port.md) — the four protocols, the
  conformance suite, and the lakehouse invariants.
- [sbex observability](../sbex/observability.md) — the required OpenTelemetry
  pipeline, sampling, propagation, and bounded export rules.
