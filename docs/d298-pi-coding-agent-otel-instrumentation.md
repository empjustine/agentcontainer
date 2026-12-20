---
id: d298
type: architecture-design
status: draft
title: "d298 — instrumenting pi-coding-agent with OpenTelemetry: bundled releases, extensions, and pi-telemetry"
parent: architecture
depends-on: [d157, d293, d295]
references: [coding-agent, pi-synthetic-provider]
tags: ["observability", "otel", "pi-coding-agent", "extensions", "telemetry", "research"]
---

# d298 — instrumenting pi-coding-agent with OpenTelemetry

This record answers whether OpenTelemetry instrumentation belongs in the
pi-coding-agent release that runs as a compiled Bun binary, or whether it
requires the Node package instead. It covers Pi's telemetry contracts, the
extension event surface, the CLI host's current wiring, and the two places
OpenTelemetry can enter without changing Pi's source.

## Status

Research complete; nothing implemented beyond the existing first-slice OTel
helpers in `coding-agent/lib/otel.mjs` and `llm-local-inference/lib/otel.py`.
This record replaces the open question recorded in
`pi-synthetic-provider/TODO.md` §1.4 with findings and a recommended path; the
implementation is still open.

## What the two Pi distributions are

At this record the installed `pi` is version `1.8.0` and is a standalone ELF
binary built from `dist/bun/cli.js` by the package's `build:binary` script. The
same package also ships Node entry points: `dist/bundle/cli.js` (the `bin`
entry, shebanged to `node`) and the unbundled modules under `dist/`.

Both distributions carry Pi's code and extension loader. The compiled binary
does not carry an OpenTelemetry exporter: the binary's own strings include the
vendor-neutral `NOOP_TELEMETRY` contract but no OTel SDK and no
`OTEL_EXPORTER_OTLP_ENDPOINT` wiring. Its telemetry default is the no-op context.

## The telemetry contract is not an exporter

`@earendil-works/pi-telemetry` owns a vendor-neutral callback interface:

- `TelemetryContext.startSpan` returns a `TelemetrySpan`;
- spans accept attributes, events, status, links, child spans and optional
  metrics/propagation capabilities;
- the package supplies a no-op context and an in-memory reference adapter, plus
  schema and conformance helpers;
- it deliberately ships no exporter, ambient current-span storage, or backend
  dependency, and says it is suitable for Node.js, Bun, browsers and workers,
  leaving adapter compatibility to the adapter.

That contract is enough to **build** telemetry explicitly, but it is not
automatic instrumentation. A package has to call it and a host has to retain the
adapter. `pi-ai` already provides the model-request instrumentation site:
`observeModelRequest` creates `pi.ai.request` or `pi.ai.poll` spans and the
`pi.ai.*` metrics when a caller passes a `TelemetrySpan` through
`options.telemetry`; otherwise it uses `NOOP_TELEMETRY_CONTEXT`.
`AI_TELEMETRY_SCHEMA` names the attributes, events and metrics. The
pi-coding-agent CLI package reviewed for this record has documentation and
extension types for the agent lifecycle but no documented setting, environment
variable or extension hook that installs a real telemetry adapter into that
built-in path. The bundled telemetry contract therefore remains inert unless a
caller supplies a span itself.

## The extension surface is an observer, not an internal wrapper

Pi extensions load inside the Pi process in both distributions, from global,
project-local or explicit `-e` locations, and can import their own npm
dependencies. Extensions receive an event surface that is rich enough to build
useful telemetry without Node's automatic instrumentation:

- `session_start` / `session_shutdown`;
- `before_agent_start`, `agent_start`, `agent_end`, `turn_start`, `turn_end`;
- `before_provider_headers`, `before_provider_request`,
  `after_provider_response`, `provider_stream_event`;
- `message_start`, `message_update`, `message_end`;
- `tool_call`, `tool_execution_start`, `tool_execution_update`,
  `tool_execution_end`, `tool_result`.

An extension can therefore start an agent, turn or provider-request span at
`turn_start`/`before_provider_request`, observe response status and headers at
`after_provider_response`, mark first-chunk or parsed stream events at
`provider_stream_event`, close with stop reason, usage and cost at
`message_end`/`turn_end`, and wrap tool work with `tool_call`/`tool_result` or
`tool_execution_*`. That is not merely after-the-fact logging: start hooks run
before the provider request and tool execution.

Its limits are the internal halves the event surface does not expose:

- the CLI does not pass a `TelemetrySpan` into its built-in model requests, so
  an extension cannot receive the native `pi.ai.request` span or its provider
  setup/auth timing through the extension API;
- `after_provider_response` does not fire for errors arriving inside an SSE
  stream or for WebSocket transports, as the extension documentation states;
- streaming-event handlers are awaited in stream order, so exporter work in
  `provider_stream_event` or `message_update` delays stream consumption;
- an extension is loaded at startup after project trust for project-local
  locations, and is absent from shell-only commands and from SDK sessions that
  do not load it.

An extension-level exporter should therefore buffer and flush outside the
streaming path, and its span vocabulary is a reconstruction of the lifecycle
events rather than Pi's native `pi.ai.*` schema.

## Bundled binary versus the Node package

Instrumentation through an extension does **not** require switching to the Node
package. Both the compiled Bun binary and the Node distribution execute Pi's
extension loader and the same event surface, and the `pi-telemetry` package is
documented as runtime-neutral. The remaining question is the adapter's runtime
compatibility: Pi's host packages do not include the OpenTelemetry JS SDK, and
an extension that imports it adds its own dependencies. Node-oriented exporter
packages must be checked under Bun, or the extension should use an OTLP client
compatible with the bundled runtime.

Deep instrumentation of Pi's own internal spans follows a different path. To
inject a real `TelemetryContext` into `pi-ai` calls made by the CLI host, either:

1. Pi itself must expose an adapter configuration/hook (a host change that then
   works in both the Node and Bun builds);
2. the CLI source must be patched and rebuilt, including with `bun build
   --compile` for the binary; or
3. a Node SDK/preload caller can supply `options.telemetry` on its own calls,
   which is the less invasive route when the host is a program using the Pi SDK
   rather than the shipped CLI binary.

None of those is required for extension-level telemetry. Process-boundary
stdout/stderr capture under `otel-flightrecorder` works for either distribution
as well, because it observes the child process rather than its runtime.

## Recommended path

1. **Use the process-boundary bridge first.** Run Pi under
   `otel-flightrecorder --exec --capture-jsonl` so non-OTel d151 output is not
   lost while the ecosystem is still using structured logs; the capture adapter
   now lives on the supervisor.
2. **Build an extension adapter for Pi runtime telemetry.** It targets the
   bundled release and the Node package alike, reconstructs session, turn,
   provider, message and tool spans from the documented event surface, and
   exports through a Bun-compatible OTLP adapter to `otel-flightrecorder`. Keep
   export off the streaming hot path and follow the low-cardinality/no-prompt
   attribute policy in `pi-telemetry`.
3. **Pursue a host adapter upstream for native spans.** Only that exposes the
   existing `pi-ai` `options.telemetry` instrumentation to the built-in CLI
   path. Until it exists, extension telemetry is useful but cannot substitute
   for the native `pi.ai.request` spans and metrics.

## Alternatives rejected

- **Assume the bundled binary cannot be instrumented and require Node.** The
  extension loader and the vendor-neutral telemetry contract are present in both
  distributions; the runtime difference affects adapter package compatibility,
  not extension feasibility.
- **Patch the bundled ELF to insert a preload.** The compiled binary embeds its
  modules; module patching is not a supported extension mechanism and would
  have to be repeated for every release.
- **Treat `pi-telemetry` as a ready-made OTel integration.** It defines the
  contract and schemas only; an adapter and call sites are still required.
- **Use an extension as if it owned the built-in model request.** Without a host
  telemetry option, extension spans are reconstructed from lifecycle events and
  do not capture hidden provider setup timings.
