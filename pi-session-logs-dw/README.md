---
id: pi-session-logs-dw
type: module-design
status: draft
title: "pi-session-logs-dw — the LLM session upload as a pi extension: what implementing it takes"
parent: architecture
references: [d026, d167, d179, d180, d181, d182, d183, d184, d192, d203, d216, d217, d291]
tags: [pi, extensions, datalakehouse, sessions, ingest, assessment]
---

# pi-session-logs-dw — the session upload as a pi extension

**Status: assessment only — no code in this folder.** This note records what a
pi extension that pushes session entries through the managed-ingest data diode
(d181, d291) needs, verified against pi 1.5.2's shipped docs (`extensions.md`,
`session-format.md`) and the existing emitter analysis (d182). It is the folder's
spec node, so the implementation lands beside this file as `index.mjs` per d192.

## What the extension is

A package extension pi loads in-process, subscribing to the session lifecycle and
POSTing each persisted entry — with the session header — as managed records to
`POST /ingest/v1` on the host managed-ingest daemon (default
`http://127.0.0.1:8787`, overridable with `MANAGED_INGEST_ROUTE`). That is the
same append-only ingress and record envelope the normal datalakehouse agent
ingestion uses (d291, `datalakehouse/ingest-client.mjs`): the daemon appends to
its managed log and folds it host-side (d217); the postmortem sweep (d184) stays
the completeness guarantee.

This is the "push" half of d179: near-real-time capture for a live session, not a
replacement for the file sweep.

## Verified surfaces (pi 1.5.2)

- **Discovery.** `~/.pi/agent/extensions/*/package.json` with a `pi.extensions`
  array, or a bare `*.mjs`, auto-loaded after project trust; project-local
  `.pi/extensions/`; `pi -e <path>` for a one-off. Hot reload via `/reload`.
- **Lifecycle.** `session_start` carries `reason` and, on replacement, a new
  runtime; `session_shutdown` is where session-scoped resources close. The
  factory must NOT start timers, sockets or processes — defer to
  `session_start` (the docs say this explicitly).
- **Entries.** `ctx.sessionManager` is read-only and exposes `getSessionId()`,
  `getSessionFile()`, `getHeader()`, `getEntries()`, `getBranch()` and
  `getLeafId()`. `turn_end` runs after the assistant and tool-result entries are
  persisted and carries `event.entries`; `message_end` fires per finalized
  message (including user/tool/custom).
- **Session file.** JSONL: line 1 is the header (`{"type":"session", version, id,
  timestamp, cwd, parentSession?}`), every later line an entry with `id`,
  `parentId`, `timestamp` and `type`. The extension can therefore emit the
  same rows the sync computes, without guessing.

## What the rows must be

The managed route does not dedupe; the trusted fold owns first-write-wins and
changed-row quarantine (d274/d291). The warehouse keys are `(session_id)` for
the header and `(session_id, id)` for entries (d203). Use the same managed
record envelope as the sync's route path
(`datalakehouse/harness-warehouse-sync.sh`):
`{schema: 1, source: "pi", kind: "session"|"entry", key: <id|message_id|session_id>, payload: <row>}`.
The canonical rows inside `payload` mirror the sync's shapes:

- header: `{session_file, store:"session", session_id, cwd, version,
  parent_session, started_at}`
- entry: `{session_id, session_file, store, id, parent_id, type, ts, payload}` —
  `payload` is the whole entry object, verbatim (d167's no-shredding rule).

`line_no` is the one field the live emitter cannot know from an event: the sync
counts physical lines. The extension can derive it from the header plus
`getEntries()` order on its first implementation and prove it against the file;
until then it sends the row without `line_no` and accepts that first-write-wins
keeps the emitter's spelling.

`session_file` is a location attribute, not a key: inside the sandbox and on
the host it is the same path only because the host agent dir is mounted at its
own path (d216).

## Transport and credentials

- **Route.** `POST /ingest/v1` on `127.0.0.1:8787` by default; the launcher
  runs `--network=host`, so the sandbox's loopback is the host's.
  `MANAGED_INGEST_ROUTE` overrides it. This is the same route the normal
  datalakehouse agent ingestion uses (d291).
- **Token.** `MANAGED_INGEST_TOKEN`, sent as `x-ingest-token`. This is only the
  write-only ingress token — never a MotherDuck or archive token, and the route
  has no read-back, update or delete verb. `coding-agent/run.mjs` forwards both
  `MANAGED_INGEST_TOKEN` and `MANAGED_INGEST_ROUTE` through `vaultEnv`. The
  daemon accepts an empty token on loopback, so the extension works either way.
- **Batching.** The daemon caps a body at `MANAGED_INGEST_MAX_BODY` (default 8 MiB)
  and one message entry can exceed 100 KB, so batch by BYTES, not count. The
  sync's 4 MiB budget is the proven shape.
- **Retry.** No durable buffer inside the sandbox is trustworthy (d181); keep a
  bounded in-memory queue, retry on the next turn, flush on `session_shutdown`
  with a short timeout, and let the sweep cover what was lost. Backoff on a
  connection refusal so a route-down host does not spin.
- **Ordering/idempotence.** The route appends every record, including a repeat
  (d291); the trusted fold applies first-write-wins and quarantines changed-row
  collisions (d274), so a replay after a partial batch is safe in the projection.

## Data-diode boundary and placement

The archive is protected by the route, not by trusting the emitter. The extension
holds only the write-only `MANAGED_INGEST_TOKEN` and posts to the append-only
`/ingest/v1` route; the host daemon/fold is the only writer of the archive and
holds the warehouse credential. A compromised sandbox can disable, replace or
forge the emitter, but it cannot erase or rewrite rows already appended — the
diode property (d026/d181/d291).

Placement is therefore emission hardening, not archive integrity. Installing
under the RW agent dir makes the emitter removable by the sandbox it audits
(d054, d216); a non-writable emitter would need a read-only mount or image bake,
but that is optional hardening and does not change the diode boundary.

## What a ThinkRail extension could enforce

Read against `JetBrains/thinkrail` `0880a55`, `packages/extension-sdk/src/server.ts`
for the published API and `packages/server/src/agent/extensions.ts` for how the host
loads it. An installed extension's descriptor is `ServerExtension`: `extensions`
(pi factories), `sessionExtensions`, `childExtensions`, `interactiveTools`,
`artifactTools`, `settings`, `skillPackages`. Its session view is
`ExtensionSessionServices` — `setting(key)`, `workspaceFiles` (`check`,
`ensureArtifactsDir`, `scratchDir`, `artifactsDir`) and the interactive-tool wait.
The hooks a host extension gets for free — `queries` with its `apiVersion`,
`supersedesPackages` — are refused for an installed descriptor, and those are the
ones that reach `sessionsRoot` and the transcript anchors.

**It cannot enforce preservation.** `workspace.remove` is host code, and nothing in
the descriptor shape observes or vetoes it (d184's _What a ThinkRail removal
deletes first_). An extension cannot refuse a removal, cannot run after one, and
cannot intercept the unlink that takes the transcript. Closing the window is a host
change: `trashFile` in place of that unlink, or a sweep trigger inside
`archiveTeardown` before `reclaimWorktree`.

**Three things it does buy**, each out of a pi extension's reach:

- **Placement, with a caveat.** An installed extension's server half runs in the
  app, not in the agent's pi session, so an agent cannot unload it from the session
  it is inside. Its files still sit under the data dir, and this repo's launcher
  mounts that read-write (d247), so an agent that can write `~/.thinkrail` can delete
  the package there; placement is real integrity on the normal install, where the
  data dir is not mounted.
- **Child coverage.** `childExtensions` supplies pi factories to the delegated
  child sessions, loaded after every host-owned child factory, so the subagent gap
  d182 leaves to the file sweep is closable from this side.
- **A real switch.** `settings` gives the boolean this feature needs; the pi
  extension's equivalent is a hand-edited file in the agent dir.

**It has nowhere durable to write.** `workspaceFiles.scratchDir` is
`.thinkrail/context/mockups/` and `artifactsDir` is `.thinkrail/context/`, both
inside the worktree the removal deletes, and the one host-side folder an extension
owns, `<dataDir>/extensions/<name>/`, arrives through the host-only `queries`
surface. A copy an extension makes of a transcript dies with the workspace unless it
writes an absolute path the API never names.

So the split stands: the live emitter narrows the loss window to the last un-pushed
turn, a ThinkRail package adds child coverage and an emitter the agent session does
not load, the sweep (d184) covers what neither reached, and the window itself closes
upstream.

## What it cannot cover

- **ThinkRail children.** A parent session gets pi's disk discovery; a
  delegated child session loads only the embedder's curated set, so a
  disk-discovered extension never reaches it (d182). The sweep (d184) reads the
  delegation root, so child coverage is the file path's job unless a ThinkRail
  package supplies `childExtensions` (_What a ThinkRail extension could enforce_).
- **A removed or compromised extension.** The route cannot compel emission
  (d026/d181's non-goal).
- **The archive.** The extension only POSTs; the host receiver remains the
  archive's only writer (d180).

## Outside interface and placement

The managed-ingest interface already exists (d291): `POST /ingest/v1`, the record
envelope, `datalakehouse/ingest-client.mjs`, the host daemon/fold, and the
launcher forwarding `MANAGED_INGEST_TOKEN`/`MANAGED_INGEST_ROUTE` through
`vaultEnv`. The extension uses that interface and no other.

What remains outside once code lands:

1. The host route must be running whenever a sandbox runs; a sandbox that starts
   first loses emissions it cannot buffer (d181).
2. The extension needs an install/discovery step in the agent dir (d096/d192).
   A read-only mount is optional emission hardening, not an archive requirement.
3. `datalakehouse/README.md`'s usage list and d182's "pending emitter" line, once
   the folder holds code.

## Folder contract (when code lands)

Per d192 and the existing `pi-*` packages: `package.json` with `pi.extensions`
and `@earendil-works/pi-coding-agent` as an exact devDependency (pnpm,
`pnpm-lock.yaml`), the entry as `index.mjs` with the host's types via JSDoc,
`tests/*.test.mjs` importing the entry by literal specifier (a stub HTTP server,
fixture entries), and `./lint.sh`'s per-package pnpm install already covers the
install. `knip.jsonc` gains the entry when the file exists.

## Capture granularity and remaining questions

The live emitter captures the same rows as the completed session files: the
session header plus persisted entries, batched at the `turn_end` boundary. It
does not stream per-token deltas and does not need `message_end` granularity,
which would send more than the file sweep records. It only observes session
entries read-only; `pi.appendEntry` is not needed.

Still open: whether to send the header on `session_start` or lazily with the
first entry; a fork's header carries `parentSession`, which the first POST must
not lose. Placement is optional hardening, not an archive-integrity decision.
