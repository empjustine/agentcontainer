---
id: d167
type: module-design
status: draft
title: "d167 — harness session persistence formats: guaranteed columns plus a JSON catch-all"
parent: datalakehouse
depends-on: [coding-harness-persistence, d148]
references: [d046, d054, d116, d124, d179, d182, d183, d184, d203, d221, d250]
tags:
  [
    "datalakehouse",
    "sessions",
    "persistence",
    "pi-coding-agent",
    "opencode",
    "thinkrail",
    "mistral-vibe",
    "motherduck",
  ]
---

# d167 — harness session persistence formats

This record captures how each coding harness the warehouse targets persists its
session data, and the storage shape the `datalakehouse` unit takes from those
formats: promote only each source's guaranteed fields into columns, and keep
every other field verbatim in a JSON payload column. It is not an implementation
— the readers are d221's work — and not a format specification for any upstream
harness; Verification names where every fact was checked. Whoever writes a
session reader for `datalakehouse/`, or extends `coding-agent/run.mjs` staging,
reads this first.

## Status

The format facts here come from the reference mirrors named in Verification,
plus the pi corpus measured on this host. Mistral-vibe's launcher mount and its
persistence row have landed (`coding-agent/coding-harness-persistence.md`, d216),
so both of its generations are in scope — verified against the mirror at
`fb7511a7` (v3.1.5), because no host in scope carries `~/.vibe` (d116 keeps the
harness best-effort). The mistral-vibe and OpenCode readers have landed, as
[d221](d221-multi-harness-session-ingestion.md)'s one node module; the promoted
views below are not created yet, and the sender still keys a row without the
revision stamp. How these formats match the warehouse's push-side flows is
[d179](d179-coding-agent-session-leg.md).

## Findings

### pi-coding-agent

pi persists one JSONL file per session under the session directory
(`PI_CODING_AGENT_SESSION_DIR`; staged per run by `coding-agent/run.mjs`,
see `coding-harness-persistence` and d054), with a cwd-derived folder per
project root. The first line is a header — `{type: "session", version, id,
timestamp, cwd}` and an optional `parentSession` — and is not part of the
tree.

Every other line extends pi's documented entry base
(`session-format.md`, "Entry Base"): `{type, id, parentId, timestamp}`.
That contract holds without exception in the corpus: all 3,738 rows of all
13 session files on the host match it, across ten observed entry types.
Type-specific extras beyond the base:

| type                    | extra fields                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `message`               | `message`                                                                                      |
| `usage`                 | `kind`, `model`, `note`, `provider`, `usage`                                                   |
| `model_change`          | `modelId`, `provider`                                                                          |
| `thinking_level_change` | `thinkingLevel`                                                                                |
| `compaction`            | `details`, `firstKeptEntryId`, `fromHook`, `summary`, `systemMessage`, `tokensBefore`, `usage` |
| `context_edit`          | `replacement`, `targetId`                                                                      |
| `session_info`          | `name`                                                                                         |
| `custom`                | `customType`, `data`                                                                           |
| `custom_message`        | `content`, `customType`, `details`, `display`                                                  |
| `session` (header)      | `cwd`, `version`; no `parentId`, not a tree entry                                              |

The extras are flat scalars or a single JSON object. All nesting depth lives
inside `message`: content parts form a closed set (`text`, `toolCall`,
`thinking`), scalar paths run three to four levels deep on ordinary rows,
and the six-to-thirteen-level outliers sit only inside `toolCall.arguments`
— the tool's own JSON schema, irregular by design — and inside system
`sections`. One naming wart exists: assistant messages and usage entries
say `model`, while `model_change` says `modelId`.

Two operational facts follow from the format. A live session appends while
the sync reads, so the last line can be torn; an incomplete line is skipped
and picked up by the next run. And the header carries `version` (files on
disk span versions 1 to 3, migrated at load time), which the payload column
absorbs without a schema change.

Lineage arrives as path, not as a column: worktree sessions are ordinary
session JSONL under cwd-derived directories, and subagent transcripts are
pi-format JSONL under `<agentDir>/delegation/<scope>/<parentSessionId>/`
(d124). One reader covers parents, worktrees, and subagents; a `store`
column records which a row came from.

### OpenCode

OpenCode persists a SQLite database — `~/.local/share/opencode/opencode.db`
with its `-wal`/`-shm` files, `OPENCODE_DB` override, and a
channel-suffixed filename — of flat relational tables. The guaranteed fields
are the columns of the installed build, and the store already uses the split
this record adopts: message bodies live in a `data` JSON column beside
key columns like `session_id`, `type`, and `seq`.

The database has two incompatible lineages. OpenCode's migration
`20260804233008_loose_psylocke.ts` renames `session` to `session_v2`
and drops and recreates `session_message` with a different column set
(ending in `data`, foreign-keyed to `session_v2`). Table names survive
the migration; columns do not. The installed build migrates a host's
database in place between runs, so the reader detects the lineage per run by
introspection — `session_v2` present means the v2 lineage — and never
hardcodes either shape: the v1 lineage is read from `session`, `message`
and `part` (the canonical V1 tables the v1→v2 migration preserves), and the
v2 lineage from `session_v2`, `session_message` and `session_part`. d148
records the export-versus-direct-read spike; the reader snapshots the database
through SQLite's backup API, so WAL state is read consistently whether or not
OpenCode is writing.

### ThinkRail

ThinkRail rewrites whole JSON documents into its data directory
(`THINKRAIL_DATA_DIR` default `~/.thinkrail`): `projects.json`,
`workspaces.json`, `turns.json`, `session-lifecycle.json`,
`session-receipts.json`, `terminals.json`, `chats.json`. There are no
per-entry keys to upsert by — the file is the natural key, and the reader
re-upserts the document it just read.

ThinkRail's own persistence layer refuses to store transcript content
(d124): transcripts are pi's JSONL, under the same session directories the
pi reader walks, worktree folders included. Subagent delegation transcripts
are pi-format too (see the pi section). Two files stay out by path:
`installation.json` and `environment.json`, which hold installation
metadata and environment secrets. The rest is management state: a worktree is
recoverable from a transcript header's `cwd`, a name from `session_info`, a
branch from git, so the decision stores no ThinkRail-specific field at all — the
pi JSONL is the only ThinkRail-origin payload
([d183](d183-thinkrail-and-delegated-loop-capture.md)).

### mistral-vibe

Vibe persists two generations side by side under one save directory, and only one
of them is JSONL.

**The save directory is configuration, not a constant.**
`SessionLoggingConfig.save_dir` resolves the harness's own way: `VIBE_HOME` (a
set value through `expanduser().resolve()`, default `~/.vibe`), then
`[session_logging] save_dir` in that home's `config.toml`, then the
`VIBE_SESSION_LOGGING__SAVE_DIR` environment layer, which outranks every TOML
layer, and finally the default `<VIBE_HOME>/logs/session`. A set value is
`expanduser().resolve()` too, so `~` expands and a relative path resolves
against the process CWD — the one place this unit follows the harness rather than
the launcher's literal-value rule (d250). A sweep cannot consult vibe's project
layer (a trusted `config.toml` found by walking up from CWD), so it deviates
there exactly as the atuin mirror deviates on TOML semantics.

**Legacy generation — `session_*/{meta.json, messages.jsonl}`.** The legacy
writer is gone from the current checkout — the folders are read-only import
material (`_legacy_import.py`, ADR 0006) — so the surviving contract is the
model's write-time validators, and they guarantee exactly three fields per line:

- `role` — defaulted to `assistant`;
- `content` — defaulted to `""`, with content part lists coerced to a string;
- `message_id` — a UUID injected for every non-`tool` role, so it is nullable on
  `tool` rows.

No per-message timestamp exists: physical line order is the only timeline.
Everything else is optional and belongs in the payload — `images`,
`reasoning_*`, `tool_calls`, `tool_call_id`, `tool_result`, `resources`,
`manual_shell`, `context_boundary`, and the rest.

`meta.json` is `SessionMetadata` (`session_id`, `parent_session_id`,
`start_time`, `end_time`, `environment.working_directory`, `origin_directory`,
`title`, and more), and `SessionProject` sets `extra="ignore"` deliberately, so a
field a newer build adds cannot invalidate an older file. Vibe's listing drops a
directory that lacks `meta.json`, `messages.jsonl` or `session_id`, and treats an
empty `messages.jsonl` as loadable only when the metadata records
`total_messages == 0`; a reader mirrors those three rules so its skip set matches
the harness's. `.session_index.json` is a cache that reconciles against the
directories on every read and rebuilds after any structural corruption — never a
source.

**Unified generation — `unified/<session_id>/`.** A private, versioned store:

| path                                           | what it holds                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `CURRENT`                                      | the pointer: `session_id`, `store_format_minor`, `generation`, `snapshot_sequence`, `manifest_sha256`  |
| `generations/<16-digit>/manifest.json`         | `checkpoint.json`, `runtime-state.json` and `projection-state.json` with their digests and chunk lists |
| `generations/<16-digit>/checkpoint.json`       | the Core checkpoint; its `context.messages` is model context, not the transcript                       |
| `generations/<16-digit>/runtime-state.json`    | `session_metadata`: `cwd`, `origin_cwd`, `root_session_id`, `parent_session_id`, `active_model`        |
| `generations/<16-digit>/projection-state.json` | `snapshot.history.entries`, with its transcripts detached into chunks                                  |
| `chunks/<sha256>.json[.gz]`                    | transcript runs: a JSON array of canonical-JSON entries                                                |
| `journal/<16-digit>.jsonl`                     | the recovery journal of projection ops (`append_entry`, `replace_entry`, `remove_entry`)               |
| `quarantine/`                                  | entries a writer refused                                                                               |
| `meta.json`                                    | the app server's `SessionMetadata`; a CLI-only session may lack it                                     |

The gate is the pointer's minor. `STORE_FORMAT` is
`mistral.vibe.unified-session-store/v1`; this build writes minor 10, reads up to
11, and refuses a higher one outright (`HarnessStoreRequiresNewerReaderError`) —
minor 11 exists because a generation may name a chunk held only as `.json.gz`,
which a reader before 11 cannot find. Evolution is additive otherwise: a field
this reader does not understand is kept and written back by the harness.

A history entry carries `id`, `index`, `type`, `role`, `created_at`/`updated_at`
(unix milliseconds), `turn_id` and `generation_status`. An **encrypted** session
seals the body: only `id`, `index`, `turn_id`, `generation_status`, the
timestamps, `entry_type` and `role`/`tool_call_id`/`name` when present stay in
plain text. History is mutated by append, replace and remove keyed on the entry
`id`, so a physical position means nothing across generations.

`meta.json` is written by the app server when it opens or imports a session, so
a reader takes the session's cwd and parent from it when present and falls back
to `runtime-state.json`'s `session_metadata`; the store is authoritative for
both.

**Deleting a session is tolerated, but it is not free.** Both generations keep a
rebuildable index (`.session_index.json` for the legacy folders,
`unified/.session-index.json` for the stores) that reconciles against the
directories, so a removed session disappears from the listing instead of
corrupting it — the opposite of ThinkRail, whose whole-document state the sweep
must never delete from. What a removal leaves behind is dangling: a parent's
`meta.json` keeps `child_sessions` links to the deleted child,
`local_projects.toml` keeps a project link, and `$VIBE_HOME/worktrees` keeps the
session's worktree until housekeeping reclaims it. The harness tolerates all
three.

## Decision

**Promote only guaranteed fields; everything else lands verbatim in a JSON
payload column.** Guaranteed means a field every row of the source carries,
backed by that source's own contract — and the contract differs per source:

| source       | guaranteed per entry                                              | contract behind it                   |
| ------------ | ----------------------------------------------------------------- | ------------------------------------ |
| pi           | `type`, `id`, `parentId`, `timestamp` (+ header `cwd`, `version`) | documented entry base                |
| OpenCode     | table columns                                                     | SQLite schema of the installed build |
| ThinkRail    | none — the document is the unit                                   | wholesale atomic rewrite             |
| vibe legacy  | `role`, `content`, `message_id` (nullable); no timestamp          | pydantic write-time validators       |
| vibe unified | entry `id`; order from the history index                          | store's keyed mutation API           |

**Payloads land without shredding or sanitizing** (user decision): the
warehouse stores exactly what the source wrote, because a reader that rewrites
private data is a second, silent formatter. A secret file stays out because the
reader opens named files only — opencode's `auth.json`, ThinkRail's
`installation.json`/`environment.json` and vibe's `.env` are never in that set —
never because rows were filtered.

**A mutating source's rows are preserved as revisions, never overwritten and
never tombstoned.** d203's first-write-wins keeps the first spelling of a row
forever, which is wrong for a source that mutates (OpenCode's title and token
counters, the unified store's replace op), and last-write-wins is worse: a row
its source removed would either resurrect or need a tombstone, and this
warehouse preserves what the source wrote. So a revision-capable source appends
a row per state it wrote, keyed on `(source, session_id, id, rev)`, where `rev`
is the source's own mutation stamp (`updated_at` for the unified store) or,
absent one, the digest of the canonical row. "Current state" is then a query
over the newest revision, never a destructive write, and a removal stores
nothing: the absence is the store's fact and the archive keeps the last state it
saw. A reader that cannot name a `rev` keeps d203's first-write-wins unchanged.
The sender's key does not carry `rev` yet, so the unified reader emits the stamp
and the warehouse keeps the first state it sees until that migration lands — a
schema change, not a reader decision. The key is not lost meanwhile: the sender
stages a fixed column list and ignores an unknown row key, while the entry object
in `payload` still holds `updated_at`, so the migration can backfill from what
the archive already stores.

**OpenCode gets one MotherDuck database and two schemas** — `opencode_v1`
and `opencode_v2` beside `atuin` and the session sources. The shared
table names with incompatible columns rule out one unified schema, and a
second `md:` database would double the identity and attach pitfalls d046
and the atuin README document while splitting cross-source joins. The
per-run introspection from the Findings section routes each run to its
lineage; ALTER-to-match applies within a lineage only.

The row shapes that follow are the readers' target. The landing shape is the
envelope d221 owns — `mdw.harness.session`/`mdw.harness.entry` — because a source's
promoted shape cannot be known from the row; the tables below are what a view
derives over the envelope, at no extra ingest cost:

```
vibe_session(session_id, parent_session_id, cwd, started_at, ended_at, store_kind, payload json)
vibe_entry(session_id, id, seq, role, message_id, rev, payload json)
```

For pi the two landed tables are `mdw.pi.session`/`mdw.pi.entry`; `store`
distinguishes staged sessions, worktree sessions and delegation transcripts, and
the upsert key is `(session_file, id)`. For vibe, `seq` is the line number in the
legacy store and the history index in the unified store, `store_kind` names the
generation read, and `rev` carries the mutation stamp of the revision decision
above. ThinkRail gets no table at all: the decision stores none of its fields,
because the worktree, the name and the branch are derivable from the pi rows
above ([d183](d183-thinkrail-and-delegated-loop-capture.md)).

## Deferred - splitting the message content array

A `message` entry is the largest thing the reader stores: its
`message.content[]` array can reach 100 KB or more (a pasted file, a base64
image, a long tool result), and v1 keeps it verbatim inside the entry's `payload`
column, so one row carries the whole array.

The v2 split is a part table keyed on the message:
`pi_content(session_id, message_id, content_index, part_type, payload)` with
`PRIMARY KEY (session_id, message_id, content_index)`, one row per element of the
closed `content[]` set (`text`, `toolCall`, `thinking`). The entry row keeps
its metadata and a part count, and a reader reassembles by `content_index` or
fetches one part alone.

Deferred, not rejected. It departs from the no-shredding decision above by
reshaping a private payload, so it needs its own decision and a migration of the
rows v1 already wrote. It must also pin the part-type set, the
`toolCall.arguments` irregularity, and a size policy before it can land.
[d203](d203-session-payload-storage-cost.md) measures the storage claim: the
split is 1% larger in native MotherDuck storage and 4% smaller in Parquet, so
the split's reason is column pruning and query shape, not native compression.

## Deferred — entry ordering

`seq` is stored but not yet an ordering contract. The legacy store's line number
is total and stable, because the writer that could reorder a file is gone; the
unified store's `index` is the Session API position, and a tool entry holds one
index for its call and one for its result, so `history_positions` rather than
`index` is what a strict order would read. Nothing depends on the distinction
while every row keeps its payload verbatim and its `id`, which is what makes the
transcript recoverable. Resolve it when a query needs a total order across both
generations, as a named TODO rather than a schema guess.

## Consequences

- An upstream format change — a new entry type, an additive field, a version
  bump — costs no warehouse migration: the payload column absorbs it, and a
  promoted column changes only when the source's guarantee changes.
- The warehouse holds full prompts, tool output, and file contents. The only
  protection over them is MotherDuck authentication behind the token chain
  (d046); this is the privacy consequence of the no-shredding decision, stated
  where a reader of the schema meets it.
- One `md:` database keeps cross-source queries possible; the two opencode
  schemas are the one deliberate partition inside it.
- A mutating source costs one row per state it wrote, so the archive holds states
  the harness no longer shows. That is the price of never losing a state, and it
  is one query away from the current one.
- Counts are state counts, not entry counts, once a revision-capable source
  lands.
- Every source's reader keys on that source's own natural key — file plus entry
  id for pi, document for ThinkRail, entry id for the unified vibe store — so
  prune and upsert semantics mirror the atuin pattern.

## Mistral-vibe support

- The launcher leg has landed: `coding-agent/run.mjs` mounts `$VIBE_HOME`
  (default `~/.vibe`) at the container's own `~/.vibe` and pins the variable only
  when the host set it, and `coding-harness-persistence` carries the row
  (d216, d250).
- `datalakehouse/` reads both generations: d221's `harness-read.mjs` is wired
  into the sweep, and it is verified against fixtures because no host in scope
  carries the data.
- The unblock condition for a real check stays a host that carries `~/.vibe`; a
  reader written against the mirror is verified against this record's facts and
  nothing else.
- The tier terms stand (d116): vibe is best-effort, and that state never blocks a
  pi-first design.

## Alternatives rejected

- **Promoting nested fields now** — `role`, token metrics, tool names —
  into base columns. They are stable but sit inside the payload, and no
  aggregate asks for them yet; generated columns or ingest-time projections
  can lift them later without touching the base table.
- **One schema for both opencode lineages.** The migration recreates
  `session_message` with incompatible columns, so a unified schema would
  need per-run conditional columns — introspection in the DDL instead of in
  the reader.
- **A second `md:` database per source.** Two databases double the
  two-identities problem (each identity resolves its own empty `md:` copy)
  and forfeit the cross-source joins the one-database choice exists for.
- **Building the vibe reader ahead of the data.** No host in scope carries
  `~/.vibe`, the unified store is a private format under active version
  drift, and the tier is best-effort; a reader written against no corpus
  would be verified against nothing.

## Verification

- **pi**: every session file on the host was scanned (13 files, 3,738 rows):
  exact top-level key sets per type, zero deviations from the entry base,
  and the depth distribution were measured from the corpus itself. The
  contract text comes from pi's own `docs/session-format.md` (Entry Base
  and the per-type sections).
- **OpenCode**: the migration file
  `packages/core/src/database/migration/20260804233008_loose_psylocke.ts`
  was read from the reference mirror; d148 holds the export spike and the
  database path findings.
- **ThinkRail**: `packages/server/src/persistence/persistence.ts`
  (`dataDir()`) from the mirror; d124 holds the session and subagent
  boundary findings.
- **mistral-vibe**: read from the mirror at `fb7511a7` (v3.1.5) —
  `vibe/core/session/session_loader.py` and `session_index.py` (the folder
  contract, the three listing rules, the index cache),
  `vibe/core/types.py` (`LLMMessage`, `SessionMetadata`),
  `vibe/core/config/models.py` and `vibe/core/config/default_orchestrator.py` (the
  layer order that puts the environment above the TOML layers),
  `vibe/core/paths/_vibe_home.py` and `vibe/utils/vibe_home.py` (the home and the
  save directory), `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_storage.py`
  (the store format, the minor table, the generation layout, the chunk and
  journal names), `vibe/_session_catalog.py` (the rebuildable unified
  catalogue), `vibe/app_server/_unified_harness_backend_adapter.py`
  (`_unified_session_dir` and the `meta.json` writer), and
  `docs/adr/0006-local-sessions.md`. No live corpus exists on the hosts in scope.
- **Timestamp promotion**: measured against duckdb v1.5.6.
  `try_cast('1735689600000' AS TIMESTAMP)` answers
  NULL, an ISO-8601 string casts, and `to_timestamp(ms / 1000.0)` reproduces the
  instant to the millisecond. A promotion therefore decides by shape instead of
  hoping a cast works, because a failed cast here is silent.

- The reference mirrors under `~/Downloads/references/` are a convenience
  cache, not the canonical source — the same caveat
  `coding-harness-persistence` records.
