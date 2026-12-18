---
id: d221
type: module-design
status: draft
title: "d221 — multi-harness session ingestion: the source contract, the one sender, and the readers still to write"
parent: datalakehouse
depends-on: [d167, d181, d217]
references: [d116, d138, d148, d179, d182, d184, d203, d216, d250]
tags: ["datalakehouse", "sessions", "ingest", "spool", "opencode", "mistral-vibe", "motherduck"]
---

# d221 — multi-harness session ingestion

This record states what the session leg must satisfy to carry harnesses other
than pi, what the transport already does, and what each remaining reader has to
be. It is not the storage shape of one harness — d167 owns the per-source
formats and the promoted columns — and not the route contract, which d181 owns.
The reader is whoever writes the reader module, the sender's fold, or the
ingest daemon.

## Status

The transport prerequisites are landed: the orchestration rows carry a `source`,
the sender routes by it, `--direct` delegates to the sender, and the daemon keys
a foreign row on its source. The mistral-vibe readers have landed too, as
`datalakehouse/harness-read.mjs`: both generations, the per-source report and the
`--rm` policy, covered by `datalakehouse/tests/vibe-read.sh`. The OpenCode reader
has landed in the same module: both lineages by table introspection, the
snapshot through SQLite's backup API and the per-source report, covered by
`datalakehouse/tests/opencode-read.sh`. A producer's revision now reaches the warehouse as its own column
and joins the daemon's dedupe key, which answers the question this section used to
leave open; the archive still keeps one state per key, and d274 owns why the
revision is quarantined beside the spool rather than stored as its own version.

## What is pi-shaped today

The route is not. A row reaching `POST /ingest/session` is stored verbatim in one
NDJSON spool (d181), and the daemon folds that spool at a byte ceiling (d217).

| layer         | pi-shaped part                                                                          | why it binds                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| sender        | `mdw.pi.session`/`mdw.pi.entry` DDL and two fixed staging shapes                        | it could only land pi's columns anywhere                                                                                                             |
| sender + sync | `id: "spool-<sha256>"` for a row without an id                                          | the spool's basename and line number change on a rotation or a direct re-fold, so the same row minted a new key and the warehouse stored a duplicate |
| sync          | a `.jsonl` whose first line is not a pi header is skipped                               | deliberate: a foreign stream must not become junk rows (d184) — but it also means a vibe legacy session is invisible                                 |
| sync          | the sweep reads files, never a database or a store                                      | OpenCode is SQLite, the vibe unified store is JSON chunks                                                                                            |
| sync          | the roots are pi's two variables (`PI_CODING_AGENT_SESSION_DIR`, `PI_CODING_AGENT_DIR`) | a vibe save directory is neither, and vibe resolves its own (d167)                                                                                   |
| sync          | `--dry` prints one undifferentiated `sessions=`/`entries=` pair                         | a fixture for a new source then asserts a total, and counts nothing per source                                                                       |
| sync          | `--rm` treats each file as the unit                                                     | a vibe session is a directory, and the unified store is the authoritative private state of the harness                                               |
| daemon        | `rowKey()` knew pi's identities only                                                    | two harnesses mint ids independently, so `(session_id, id)` alone collides across them                                                               |

## The wire contract

A row posted to the route, or folded from the spool, is self-describing. Absent
`source` means `pi`, which keeps every row written before this contract valid.

| field        | who sets it                                              | rule                                                                                 |
| ------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `source`     | the producer                                             | `pi`, `opencode_v1`, `opencode_v2`, `vibe_legacy`, `vibe_unified`; absent means `pi` |
| `kind`       | the producer                                             | `session` or `entry`; omitted, the normaliser infers it (see below)                  |
| `session_id` | the producer                                             | the source's own session identity                                                    |
| `id`         | the producer                                             | the source's own entry identity; `message_id` is accepted as its stand-in            |
| `seq`        | the producer                                             | the source's order within the session, when the source has one                       |
| `payload`    | the normaliser, or the producer when it names the object | the row exactly as the source wrote it                                               |

A producer that already put the source object in `payload` keeps it: a reader
knows where the object begins, and a normaliser that only sees the row would land
the whole envelope as the payload and bury the object one level deeper. A row
without a `payload` is wrapped whole, exactly as before.

Session detection is a disjunction, because three shapes already exist in the
wild: `kind == "session"`, `type == "session"` (pi's header, and d181's route
contract), or the canonical session row the sweep emits (`session_id` with no
`id` and no `payload`). Anything else is an entry.

## Decision

**One normaliser, one writer.** The sender owns every schema and every insert.
The sync's `--direct` leg concatenates what it parsed and hands it to the
sender instead of carrying a second copy of the DDL and the `ensure_db` retry.
The gain is not line count: a foreign row folded through
`--direct` used to be forced into pi's shape, and one of the two writers had to
learn every new harness. d217 already says the sender is the only code that
writes to MotherDuck; this makes that true.

**A foreign row lands in a generic envelope; a reader's promoted shape comes
later.** d167 decides per-source tables (`vibe_entry`, `opencode_v1.*`) built
from fields each source guarantees. A reader that lands before its envelope would
either drop rows or force them into pi's columns, so the sender lands them in
`mdw.harness.session` / `mdw.harness.entry` — `source`, the identity, the order,
the source's own `type`/`ts`/`store`, and the row verbatim as `payload`. The
promoted shape d167 names is defined over those rows when its reader lands
(a view or a materialised table; the reader's landing decides, the names stay
d167's vocabulary). The envelope is the no-loss floor, never a second copy of a
promoted row: a promotion reads these rows rather than re-ingesting the source.

**Identity is content-scoped, never line-scoped.** A row the producer did not
identify gets `spool-<sha256 of its canonical JSON>`. The earlier file-and-line
key was not stable: the sender folds a frozen `spool.ndjson.rm.<pid>`, so the
basename carries a new pid after every restart, and a direct fold concatenates
rows into a differently named temp file, so the same row minted a new key and the
warehouse stored a duplicate on every run. Canonical JSON (sorted object keys)
also makes a re-post with a different key order dedupe. A collision here is a
silent drop (`ON CONFLICT DO NOTHING`, d203), so the hash must be over the whole
canonical row.

**A foreign row is keyed with its source.** `rowKey()` in the daemon prepends
`source` for anything that is not `pi`, and accepts `message_id` as an entry id
(vibe legacy's tool rows carry none). The pi key format is unchanged on purpose:
a daemon upgrading in place must not re-accept a row its `seen.sqlite` already
holds.

**The read side is one node module, not a shell reader.** The sweep also runs
inside the sandbox (d184's agent-side appender), and the launcher's image is
`node:24-trixie`: node is its own runtime, and its mise layer adds `jq`, `fd`,
`ripgrep` and `uv` but pins no python interpreter (`coding-agent/config.toml`).
A bash reader would work for a line-oriented format and stops being the right
tool on the unified store: gzip chunks, a digest check against the pointer, and
nested arrays are arithmetic a shell does badly, and a second reader language for
one format is drift in the payload a sweep exists to preserve. A python reader
would run on the host and, inside the sandbox, only through `uv run` fetching an
interpreter first. So discovery, both readers and the per-source report live in
`datalakehouse/harness-read.mjs`, beside the daemon, and the module owns no
schema, no token and no uploader.

**Roots follow the harness, not the launcher.** A mount source is literal
(d250); a harness's own state directory is whatever that harness resolves, and a
reader that second-guesses it reads the wrong tree. pi's session and delegation
roots keep their precedence; vibe's save directory follows vibe's own layering,
`expanduser().resolve()` included; OpenCode keeps its database override. The
deviations a sweep must accept are CWD-dependent config (vibe's trusted project
layer) and, on a host where the variable is unset, the harness default.

**Discovery is a gate per source, and the gates are disjoint.** A source is
never guessed from a body: pi opens with `type == "session"`, the legacy vibe
folder is `session_*/` holding `meta.json` and `messages.jsonl` with a
`session_id`, and a unified vibe session is a directory holding `CURRENT` whose
`store_format_minor` is at or below the readable one. A `.jsonl` that fails its
source's gate is skipped and reported, never parsed on a guess — which is how the
current pi gate already protects the sweep, and what keeps the legacy rule and
the pi rule from meeting.

**Reporting is per source.** `--dry` names each source with its session and entry
counts and lists what it skipped, so a fixture asserts a number per source
instead of a total that every other source can move.

**`--rm` is per source, and the unified store is never a candidate.** Vibe
tolerates a removed session — both of its indices reconcile against the
directories (d167) — but the removal leaves dangling child links, a project link
and an orphaned worktree behind. The legacy folder may therefore be removed past
the grace window, as one unit (never `messages.jsonl` alone); a unified store is
report-only, because it is the harness's authoritative private state and the
sweep's purpose is to preserve what the store could lose, not to shorten it.

**A mutating source appends revisions.** d167 fixes the rule: a replace is a new
row keyed on the source's own mutation stamp, a remove stores nothing, and no
tombstone is ever written. The unified store is the first source that needs it.

## Requirements the readers must meet

- **Loss-free.** Every row the source holds becomes exactly one row of the
  envelope, with the source's own object verbatim in `payload` (d167's
  no-shredding). A field the reader does not understand is payload, not a drop.
- **Idempotent.** A re-run, an interrupted run and a run against a moved or
  rewritten store produce no duplicate and no silently dropped row, under the
  source's own identity.
- **Order is the source's, not the filesystem's.** Physical line numbers are
  meaningless for a chunked store; use the store's history index. For the legacy
  JSONL format, line order is the only timeline there is.
- **Version-gated.** A store that declares a format and a minor version is read
  only at a version this reader knows; a newer minor is refused loudly rather
  than parsed on a guess.
- **No secret files, and no denylist.** The readers open named files only, so
  opencode's `auth.json`, ThinkRail's `installation.json`/`environment.json` and
  vibe's `.env` are never in the read set — exclusion is a consequence of the
  read set, not a filter that has to stay in step with the harness (d167).
- **One transport.** A reader posts canonical rows to the route (no token, no
  duckdb, works inside a sandbox) or hands them to the sender for `--direct`.
  It owns no schema and no uploader.
- **A dry mode and a row dump.** `--print-rows`/`--dry` need no token, so a
  reader is testable against a fixture with no server.

## Work to be done

### The reader module (`datalakehouse/harness-read.mjs`, landed)

- **One entry, no side effects.** `--out`, `--dry` and `--print-roots` need no
  token, no duckdb and no server, so the module is testable against fixtures
  alone. The sweep calls it; nothing else imports it. It reads vibe and OpenCode
  so far: pi still parses inside the sweep's shell, and moving that parser here
  is a later step rather than a prerequisite.
- **Roots, per source.** pi keeps its two variables and their fallbacks; vibe
  resolves `--vibe-dir`, else `VIBE_HOME` (`expanduser().resolve()`, default
  `~/.vibe`), then `[session_logging] save_dir` in that home's `config.toml`, then
  `VIBE_SESSION_LOGGING__SAVE_DIR`, then `<VIBE_HOME>/logs/session` (d167);
  OpenCode keeps its database override (d148).
- **Gates, per source.** Disjoint, never body-sniffed, and the vibe unified gate
  refuses a minor above the readable one instead of guessing.
- **Report, per source.** Counts, skips and the resolved roots, so a fixture can
  assert one source without another's noise.
- **Test.** One fixture per source: a pi tree, an OpenCode database in each
  lineage, a legacy vibe folder, a unified vibe store (two chunks, one gzipped,
  plus a journal segment), and a rejected newer-minor store.

### OpenCode (`opencode_v1`/`opencode_v2`, landed)

- **Input.** `--opencode-db FILE`, else `OPENCODE_DB` resolved against the
  OpenCode data dir (`$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`),
  else the channel database name — `opencode.db` on the release channels and
  with `OPENCODE_DISABLE_CHANNEL_DB`, `opencode-<channel>.db` otherwise (d148).
  The data dir is already mounted at its container default (d216).
- **Lineage per run, never hardcoded.** `session_v2` present means the v2
  lineage; the migration recreates `session_message` with a different column set
  (d167). A database with neither `session_v2` nor `session` is skipped and
  reported, never guessed from a body.
- **Read.** SQLite's backup API snapshots the database (WAL included) into a
  temp copy before any row is read, so a live writer cannot make the read a
  moving target (d148); the copy is opened read-only and removed after.
- **Rows.** v1 reads `session`, `message` and `part`; v2 reads `session_v2`,
  `session_message` and `session_part`. Session rows promote `id`, `parent_id`,
  `directory`, `time_created` and `time_updated` and keep the whole row as the
  payload with the json-typed columns parsed. Message rows land with their
  `data` JSON as payload, `seq` from `session_message.seq` (v1 has no order
  column, so the harness's own (time_created, id) order is the seq), and `rev`
  from `time_updated`. Part rows land as their own entries with `store: "part"`,
  `parent_id` naming the message, and the v2 composite key (message_id, ordinal)
  addressed as `<message_id>#<ordinal>`.
- **Removal.** Report-only: the database is the harness's authoritative private
  state and is never a `--rm` candidate.
- **Test.** `datalakehouse/tests/opencode-read.sh`: a fixture database built in
  both lineages, the per-source counts, the row shapes and payloads, the
  byte-identical re-read, the root resolution, the non-OpenCode skip gate and an
  uncheckpointed WAL row.
- **What stayed open.** The promoted `opencode_v1`/`opencode_v2` schemas (d167's
  views over the envelope) are not created — the same deferral as the vibe
  tables — and `session_part` is read as flat rows rather than folded into the
  message payload, because no-shredding forbids reshaping a source row.

### Mistral-vibe, legacy JSONL (landed)

- **Input.** `<save_dir>/session_*/{meta.json, messages.jsonl}`. The path shape is
  the gate, so the pi rule and the vibe rule stay disjoint.
- **Rows.** `role`, `content` and `message_id` (nullable on `tool` rows) are the
  only guaranteed fields. There is no per-message timestamp: `seq` is the line
  order and `ts` stays null. `meta.json` supplies `session_id`, `cwd` (its
  `environment.working_directory`), `parent_session_id`, `start_time` and
  `end_time`.
- **Skip set = the harness's.** No `meta.json`, no `messages.jsonl`, no
  `session_id`, or an empty `messages.jsonl` without `total_messages == 0`: the
  reader skips what vibe's own listing skips (d167).
- **Removal.** `--rm` treats the folder as the unit: `meta.json` is never removed
  alone, and the grace window still protects a live session.
- **Test.** A fixture directory with `meta.json` and three lines, including a
  `tool` row without `message_id`.

### Mistral-vibe, unified store (landed)

- **Input.** `<save_dir>/unified/<session_id>/`; the gate is `CURRENT`'s
  `store_format_minor`.
- **Read.** `CURRENT` → `generations/<generation>/manifest.json` (digest checked
  against the pointer) → `projection-state.json` → its chunk list, read as
  `chunks/<sha256>.json` or `.json.gz`. Each chunk is a JSON array of canonical
  entries, so the reader concatenates and takes `snapshot/history/entries` in
  order. `checkpoint.json` is not read for transcript content: its
  `context.messages` is model context at a checkpoint, not history.
- **Identity and order.** The entry `id` is the identity; `seq` carries `index`
  and its ordering is d167's open TODO. `rev` is the entry's `updated_at`.
- **Session metadata.** `meta.json` when the app server wrote it, else
  `runtime-state.json`'s `session_metadata` (`cwd`, `parent_session_id`,
  `active_model`).
- **Encrypted entries.** Only the plaintext subset is promoted; the sealed body
  stays in `payload`, unread.
- **Removal.** Report-only: the store is the harness's authoritative state.
- **Test.** A fixture store: `CURRENT`, one generation, two chunks (one gzipped)
  and a history index, with the version gate covered by a rejected newer-minor case.
- **What landed.** The pointer gate, the manifest and document digests, the chunk
  pool in both codecs, the journal replay (`projection_advanced`,
  `projection_delta`, `session_relocated`), the `meta.json` read with the
  runtime-state fallback, and a repeated entry id kept as `id#<ordinal>` because
  vibe's own history allows two entries to share an id.
- **What stayed open.** The archive's keys carry no `rev`, so a rewritten entry
  is kept in the changed queue beside the spool instead of landing as its own
  version (d274, which also records the re-land that repairs rows landed before
  the `row_hash` column existed); `seq` ordering is d167's TODO; and a store
  whose journal names a record type this reader does not apply is replayed
  without it rather than refused.

### What the sweep keeps in bash

The lock, the spool rotation and its delete-after-ack, the route post and the
`--rm` bookkeeping stay in `harness-warehouse-sync.sh`: they are the already-tested
side-effecting edge, and a reader that owns no side effect cannot lose a tail.

## The launcher (the landed leg outside this unit)

`coding-agent/run.mjs` mounted no `.vibe` directory and pinned no vibe env,
and `coding-harness-persistence` had no row for it (d167, d216). That
prerequisite has since landed: the launcher mounts `$VIBE_HOME` (default
`~/.vibe`) at the container's own `~/.vibe` and pins `VIBE_HOME` to that
container path only when the host set the variable. A host-side sweep needs
none of that — it reads the host's own directory — but a sandbox path does.

## The sender and the daemon: a language port, studied

The question is whether `managed-warehouse-fold.sh` (bash, 577 lines) and
`managed-ingest-daemon.mjs` (node, 763 lines) should move to python, the
language of the unit's long-lived browsing server and its landing zone
(`browse-daemon.py`, `elt/*.py`).

| component | what a python port would need                                                                                                       | verdict          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| sender    | a rewrite of the unit's only writer, and `uv` plus a fetched interpreter on every host that folds; the node daemon shells out to it | not worth it now |
| daemon    | a rewrite of 763 tested lines, and `http.server` where node already serves                                                          | not worth it     |

- **The fold is host-side, and the gain would be real.** `uv` is pinned (d139) and
  the `duckdb` python package is already in `uv.lock` (the `elt/` precedent), so a
  python fold would delete `jq`, the `sha256sum`/`cksum` fallback and the shell
  dead-letter arrays. The cost is a rewrite of 577 tested lines that own every
  schema, the rotation lock and the dead-letter queue, on hosts whose current floor
  is bash, `jq` and the duckdb binary.
- **If the fold changes language, node is the one that unifies.** It is already the
  daemon's runtime and the reader's, it is pinned by `node-run.sh` (d138), and it
  can keep the duckdb CLI as a child process — so the host's binary and
  MotherDuck's own compatibility check stay exactly as they are. Python would
  unify with `elt/` and the browsing server and with neither of those two.
- **The trigger to revisit is a rewrite, not a preference.** A second writer, or a
  fold change large enough to retest the whole path anyway, is when the language
  question is worth paying for. Until then, a fold that already runs everywhere
  beats one that would run in fewer places.

## Explicitly not needed

- **No daemon protocol change.** The route already carries any JSON object and
  the fold ceiling is per row size, not per harness.
- **No second database.** OpenCode's lineages split by schema inside `md:agent`
  (d167); a second `md:` database would double the identity and attach pitfalls.
- **No per-source spool.** One self-describing NDJSON tail, one fold, one
  rotation.
- **No harness patch.** d182 makes the file and database read the completeness
  guarantee; the emitters (pi extension, OpenCode plugin, vibe hook) stay
  optional and agent-writable.
- **No new credential.** The readers post to the route without a token; the
  sender keeps the single MotherDuck token path (d046).
- **No new runtime on the sandbox leg.** The reader uses the node the image is
  built on, so it runs there without an install and without a network fetch.
- **No reader-side denylist.** Excluding a secret is a property of the read set,
  not a filter (d167).
- **No tombstone.** A removal stores nothing; the archive keeps the last state it
  saw (d167's revision decision).

## Landed prerequisites

- **The wire contract** above, with `source` absent meaning `pi` (sender's
  `normalise`).
- **The sender's source routing**: `mdw.pi.*` for pi rows, `mdw.harness.*` for a
  foreign `source`, both first-write-wins, in one SQL batch per fold.
- **Generation-scoped synthetic ids** in the sender.
- **`--direct` delegates to the sender**, so the sync carries no DDL, no version
  gate and no uploader; the gate lives in the sender and therefore protects the
  daemon's folds too.
- **The sweep stops re-parsing the spool.** Rows there are already the daemon's;
  `--dry` counts them, `--direct` hands the raw tails to the sender, and route
  mode no longer re-posts them.
- **The daemon keys foreign rows by source** and accepts `message_id`.
- **The vibe readers**: one node module (`datalakehouse/harness-read.mjs`) over
  both generations, with the sweep appending its rows and `datalakehouse/tests/
  vibe-read.sh` pinning the counts per source, the skip set, the minor gate, a
  corrupt chunk and the `--rm` policy.
- **The OpenCode reader**: the same module over both database lineages,
  snapshotted through SQLite's backup API, with the sweep appending its rows and
  `datalakehouse/tests/opencode-read.sh` pinning the counts per source, the row
  shapes, the re-read, the root resolution, the skip gate and the WAL read.
- **The sweep's per-source report** in `--dry`, and `--rm` per source: a legacy
  folder as one unit, a unified store never.

## Verification

- `datalakehouse/tests/fold-send.sh` pins the foreign envelope, the session
  detection for all three shapes, the generation-scoped synthetic id, and the pi
  pass-through.
- `datalakehouse/tests/harness-sync-roots.sh` pins the spool accounting change and the
  daemon's source-aware dedupe (same id under two sources is two rows), and its
  non-pi case pins that a foreign `.jsonl` outside its source's path shape
  contributes no rows.
- `datalakehouse/tests/managed-self-send.sh` pins the fold path the delegation
  reuses.
- `datalakehouse/tests/vibe-read.sh` builds both generations the way their writer
  does (journal digest chain and chunk pool included) and pins the per-source
  counts, the harness's own skip set, the newer-minor refusal, the corrupt-chunk
  refusal, the config/environment resolution and the `--rm` split.
- `datalakehouse/tests/opencode-read.sh` builds one fixture database per lineage
  the way its migration leaves the tables, and pins the lineage routing, the
  promoted session fields, the message and part rows, the byte-identical
  re-read, the database resolution, the non-OpenCode skip gate and an
  uncheckpointed WAL row.
- The readers have no corpus on this host: OpenCode's fixture is written by the
  test, and the vibe fixtures are built from the mirror's layout because no host
  in scope carries `~/.vibe` (d167); the OpenCode table contracts were read from
  the mirror's migrations (`20260127222353_familiar_lady_ursula.ts`,
  `20260427172553_slow_nightmare.ts`, `20260804233008_loose_psylocke.ts` and
  `20261029002625_session_part.ts`). A fixture per source, not per generation
  only: the sweep's report has to show one source's count while another changes.
- The warehouse statements were applied to a local duckdb v1.5.6 over the four
  stagings, and a second application left every count unchanged; MotherDuck is the
  only place the full path runs, as before.
- **Vibe removal tolerance** was read from both indices' reconcile loops
  (`session_index.py`, `_session_catalog.py` at `fb7511a7`): each rebuilds from the
  directories, so a deletion is a listing change, not corruption — and each
  leaves its cross-references dangling, which is why the unified store is
  report-only here.

## Consequences

- Adding a harness is one reader plus its fixture; the transport, the schema
  owner and the fold are shared, so a new source cannot diverge from the upload
  contract.
- `mdw.harness.entry` accumulates rows whose promoted shape arrives later. That
  is the cost of landing them loss-free; the payload is verbatim, so nothing is
  lost by waiting.
- A row with no producer identity is deduped by generation, not by content: the
  same logical row posted in two spool generations can appear twice. Producers
  are expected to send ids, and every reader above does.
- The direct leg's JSON summary reports the parsed counts; the warehouse totals
  print per batch from the sender.
- The read side leaves bash for node, so the unit holds bash for the side-effecting
  edge and node for the reader and the daemon. A reader in python would have
  needed an interpreter the sandbox image does not carry; the port study records
  why the same argument does not make the sender's fold a rewrite.
- `seq` is promoted but unordered (d167's TODO), so a cross-generation transcript
  orders by source order, not by a total order.
- A unified store that a newer build wrote past the readable minor is refused at
  the gate, so a harness upgrade can leave a session unreadable until the reader
  learns the minor. That is the loud failure d167 chose over a silent guess.

## Alternatives rejected

- **Per-source tables in the sender ahead of the readers.** The shapes are not
  knowable from the row, and a wrong guess is a migration; the envelope is.
- **Keep the sync's own DDL and add the new tables there too.** Two schemas to
  rename in two places, and the row from a foreign source folded by `--direct`
  would still be forced into pi's columns.
- **A content hash as the fallback id.** It reads better in a query and costs a
  `sha256` dependency the unit does not otherwise have; the spool basename plus
  the line is deterministic, dependency-free, and generation-scoped.
- **Let the daemon stamp the source.** It would have to infer what only the
  producer knows, and the route's job is to store the row, not describe it.
- **A bash reader with `jq`.** `jq` is already there, so the legacy reader
  would fit the atuin pattern; the unified store's gzip chunks, pointer digest and
  nested arrays are where shell stops being the right tool, and two reader
  languages for one format drift.
- **A python reader through `uv`.** It is the right language for the landing zone
  and the browsing server, and the wrong one for the leg that also runs inside a
  sandbox whose image has no interpreter.
- **Two readers, one per language, by where they run.** Two parsers for one
  format drift, and the drift lands in the payload a sweep exists to preserve.
- **A tombstone row for a removal.** It overwrites the archive's meaning with the
  store's current mood; the archive's job is to keep what was written (d167).
- **A last-write-wins key without a revision stamp.** It cannot tell a replace
  from a removal, which is the "crazy logic" the revision key exists to avoid.
- **Porting the sender and the daemon to python now.** See the port study: node
  is the language that runs where the fold runs, and the daemon is already there.
