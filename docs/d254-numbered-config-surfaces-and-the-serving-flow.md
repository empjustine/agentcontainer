---
id: d254
type: architecture-design
status: draft
title: "d254 — the serving flow is one numbered list: config data at 03/05/07, tools to 80"
parent: architecture
depends-on: [d212, d213, d214]
references: [d117, d197, d218, d230, llm-local-inference, hf-cache-upkeep, refresh-llm-local-inference-manifest]
tags: ["flow", "numbering", "hf-cache", "curation", "proposal"]
---

# d254 — the serving flow is one numbered list

This record extends the numbering convention of d213 from the tools a runbook
names to every surface a promotion touches, and settles what the cache-side
inventory states. It changes three filenames, one file's shape, the prune
keep-set, the set of committed facts, and the order in which the pipeline
driver derives its steps. It changes no layer merge, no port, no macro and no
model entry: every served model keeps serving the flags it serves today.

## Status

Draft, partly landed. The config band (03/05/07), the keep rule in
`_serving_set.py` and the runbook's listing step are in f189a89; this record's
tool band followed: `30-curate.mjs`, `80-generate-config.mjs`,
`lib/curation.mjs`, the filename-driven `run_all.py` and the freshness gate's
retired filename. Still open: `45-record-gguf-facts.py` (the fact writer keeps
its flag), the annotated proposal, and the deletion of the candidate facts and
cards — the tree still carries the manifests and card mirrors this record
removes.

## Problem

Four failures share one cause: the flow is stated in more places than it is
enforced.

**The first edit of a promotion has no position.** Adding a model begins by
declaring the repo in `lib/cache-scope.json` — `10-fetch-hf-manifests.py`
refuses a repo that is absent from it, and `20-propose-entries.mjs` proposes
nothing for one. That edit is the flow's first step and the promotion runbook
never names it: the words "inventory" and "scope" appear zero times in
`refresh-llm-local-inference-manifest.md`. It also sits inside `lib/`, two
levels of indirection from the operator who reads the folder, beside a second
hand-edited file (`lib/llamacpp-model-data.json`) while the third
(`llama-swap-core.json`) sits at the root.

**The numbering covers tools, not the flow.** d213's rule is scoped to a tool a
human types, and two tools the runbook tells the reader to type are unnumbered:
`scan_cache_coverage.py` and `gguf_context_length.py --repo/--facts`. The
second one writes a committed artifact between two numbered steps, so the flow's
own numbering skips the step that turns bytes into facts. Position `00` is
unused while the flow's first step has no number at all.

**The scope modes state a fact twice.** `"served"` has no behavioural reader:
one warning at `30-generate.mjs` reads it, to report its own drift. Served-ness
is declared by the model entries, which the record d212 already made
authoritative. The mode map therefore produces two of the three drift warnings
operators learn to ignore, and leaves a manual flip at the end of every
promotion.

**The repository carries facts for nothing served.** Measured on the tree: 50
committed repo manifests, 65 model-card files, 20 curated manifests, against 20
served repos holding 34 entries. Thirty manifests and thirty-one card repos
belong to repos with no entries — about 200 KB of manifests and 1.1 MB of cards
for models no second has served.

**The proposal is blind.** `20-propose-entries.mjs` prints every main GGUF of
every candidate repo with a derived `:quant` and one log line after the fact.
Every advisory that decides which of those rows is real lives downstream: the
display rules in `30-generate.mjs`, the `:quant` audit in
`10-fetch-hf-manifests.py`, the missing-facts warning at the context
resolution. An operator chooses from an offer that does not carry its own
objections.

## Decision

### The config band is numbered, and `00` stays reserved

The surfaces an operator reads and modifies sit at the unit root, below the tool
band, in flow order:

- `03-llama-swap-core.json` — the globals and sampling macros the rendered
  general layer is built from (today's `llama-swap-core.json`).
- `05-repos.json` — the repos whose Hub facts are pulled and whose cached
  bytes are kept (today's `lib/cache-scope.json`, without modes).
- `07-model-entries.json` — the entries this host serves: the manifest key, the
  file, the drafter, the macro (today's `lib/llamacpp-model-data.json`).

`00` stays empty on purpose: a flow-level front surface (the entry document
that states the order) does not exist yet, and a reserved position states that
honestly where an invented file would not. The gaps at `01`, `04` and
`06` are d213's insertion slots, unchanged in meaning.

The rule the band states: **the numbered set is exactly what a promotion
touches.** A tool a human types keeps its number (d213); a data file the human
edits takes one too, and neither is ever renumbered — a new surface takes the
next free position.

`05-repos.json` takes the object shape, so the file can carry a second key
without a format break:

    { "repos": ["unsloth/Qwen3.8-27B-GGUF", "JetBrains/Qwen3.8-3.6-27B-blend-GGUF"] }

### `05` states the repos this unit keeps; `07` states what it serves

The mode values leave. A repo in `07` is served; a repo listed in `05` with
no entries is a candidate; a repo in neither file is out of scope. `05` carries
two jobs, and they are the same claim read twice: pull the repo's facts, and keep
its cached bytes.

The consequence for the pruner is the point of the change. A cached file is
unreferenced only when its repo is unlisted:

- a **candidate** repo (listed, no entries) keeps everything cached under it.
  It has no declared file set, so any subset rule would be a guess, and the point
  of the listing is that its bytes survive until the promotion decision lands.
- a **served** repo keeps exactly the serving set — curated files, the entries'
  rows, the split index, every projector the repo ships (d218, unchanged).
- an **unlisted** repo keeps nothing: dropping the line is the declaration that
  the bytes may be reclaimed.

The classification labels follow the vocabulary: `unlisted`,
`not-declared`, `not-gguf`, replacing `repo-out-of-scope` and
`repo-audit-only`. A candidate earns no label: it is kept, so the audit has
nothing to report for it. The keep-set and the labels stay in
`_serving_set.py`, so the reporting tool and the deleting tool still cannot
disagree.

### Facts for repos nothing serves leave the repository

With the keep decision stated by `05`, the committed facts for candidates stop
being load-bearing:

- **removed:** the repo manifests and card mirrors of repos with no entries
  (thirty manifests, thirty-one card repos, `lib/hf-manifests/` and
  `model-cards/` both shrink to the served set).
- **kept:** the served repos' manifests (the offline input every rendered path
  is resolved from), the served repos' cards (the macro-versus-card step reads
  them), and `lib/curated/` (the download plan).
- `10-fetch-hf-manifests.py` narrows to the served repos plus the `:quant`
  audit. A candidate's tree is fetched by `20-propose-entries.mjs` and
  discarded; the proposal prints the Hub URL of the card instead of committing a
  mirror.

The offline proposal path for candidates goes with them. That is not a loss: a
candidate listing is a Hub read, and the served set — the only thing a host
without network must generate from — stays fully offline.

### The tool band splits curation from rendering

The download-candidate decision and the config rendering stop sharing one
process, because the steps between them now exist:

- `30-curate.mjs` — display rules, projector and shard resolution, writes
  `lib/curated/` and nothing else. It reads no host capability, so
  `LOCAL_INFERENCE` leaves the flow: a prep box curates, provisions and records
  facts with no override.
- `40-download-models.py` — unchanged.
- `45-record-gguf-facts.py` — the numbered writer of `lib/gguf-facts.json`
  (today's `gguf_context_length.py --facts`; the read-only preview keeps its
  descriptive name). It runs where the bytes are, so the
  generate-download-facts-generate cycle disappears by construction.
- `50`, `60`, `70` — unchanged.
- `80-generate-config.mjs` — renders both layers from the entries, the curated
  manifests, the facts and the hub scan. Two tightenings follow from its
  position: the curated manifest is the pivot (an entry whose curated record
  lacks a file is a hard error, so what is served cannot point at what is not
  provisioned), and a missing snapshot is a failure rather than the
  warn-and-bake of d197, because a step that runs after provisioning may demand
  what provisioning owes. The endpoint gate lives here, the only step that emits
  host-specific paths.

`run_all.py` stops restating the order. It walks the numbered entries in
filename order and excludes by name what is not automatic: `20` (the human
decision), `60` (nonzero by design when anything is prunable), `70`
(destructive); `upkeep.py` is appended as the side task d213 keeps out of the
chain. The order can then only be wrong in the filesystem, and one test pins it.

### The proposal reports the verdicts it will meet

The rules move to one module (`lib/curation.mjs`): the display thresholds, the
projector resolution, the shard fan, the parameter and size estimates, all
imported by `30` and `80` and read by `20`. The proposal then annotates each
candidate with what the flow already knows at that point:

- bytes per quant and the parameter count (the full-precision size divided by
  its own bytes-per-parameter), so a candidate is sized before it is chosen;
- the display verdict — `visible`, or `hidden` with the share of the 16 GiB
  fleet card that hides it;
- the projector the repo ships (the BF16-first pick) or `text-only`;
- the drafter sidecar and the macro and spec type it implies;
- whether the bytes are already cached, and the download the choice would
  commit;
- `facts pending` where the window is not yet known, naming step `45`;
- the Hub card URL for the repo.

The offer stays the raw set with a marked recommendation, per d212: the rules are
applied at curation, and the proposal's job is to carry the objections to the
place the decision is made.

## Consequences

- Promotion is one edit again: the entries in `07`, with `05` stating only
  that the repo is kept. No line to flip, no mode to keep in step.
- A candidate survives a prune without an entry; dropping it from `05`
  reclaims its bytes on the next `70`.
- The repository loses about 1.3 MB of facts for unserved models, and the
  freshness gate covers exactly what remains committed.
- The two-host flow becomes clean: a prep box runs `10`–`45` and commits
  curated manifests and facts; the serving host runs `80` and `run.py`.
- A cache that changed after provisioning fails at `80` with a message naming
  the missing file, instead of baking a path nothing verified (d197's warning
  was the price of rendering before provisioning).
- The renames touch eleven code files, every fixture in the unit's four test
  suites, the living docs that name the surfaces (the model manifest's old name
  alone appeared in twenty files), the README folder row, and one sibling unit —
  `llm-local-bench/roofline/extract.mjs` reads `07-model-entries.json`. Records
  keep their dated text (d072), so a record naming
  `lib/llamacpp-model-data.json` is history, not a path to follow; a half rename
  leaves a runbook naming files that no longer exist (d213's own consequence).
- The driver's docstring and the runbook stop being second statements of the
  order, so the drift that produced a driver running generation before the
  manifest refresh has nowhere left to live.

## Migration

1. **The two live defects, alone.** `run_all.py` runs `30-generate.mjs`
   before `10-fetch-hf-manifests.py` while its own docstring, `CACHE-DESIGN.md`
   and d212 say manifests come first, so every driver run curates stale facts.
   `freshness.sh` invokes `fetch_hf_manifests.py`, a name d213 retired, so the
   repository's only network gate reports a permanent false staleness on the
   llm-local leg.
2. **The numbered band.** `03`/`05`/`07` renames, the `05` object shape,
   the mode values removed, the labels and keep-set in `_serving_set.py`, the
   candidate facts and cards deleted, the two fetch paths narrowed. Tests:
   `serving-set.test.sh` gains the candidate case, the curation fixtures drop
   the modes.
3. **The split.** `30-curate.mjs` + `45-record-gguf-facts.py` +
   `80-generate-config.mjs`, the endpoint gate moving with the renderer, and
   the driver walking filenames.
4. **The shared rules and the annotated proposal.** `lib/curation.mjs`
   extracted from the renderer, `20` reading it.

Each commit runs the spec-graph gate, the lint sweep and the unit's four test
suites.

## Alternatives rejected

**Keeping the modes as derived labels.** Two spellings of one fact, and the
label that carries no behaviour is the one that drifts.

**Numbering only tools.** The state d213 leaves: the flow's first and most
frequent edit stays invisible, and `00` stays unused while a surface needs a
position.

**Committing candidate facts.** Facts for unserved models, refreshed on every
run, kept only so a proposal can read them; the fetch that writes them is the
proposal's own input.

**Filtering candidates in the proposal.** d212 rejected pre-empting the serving
decision, and it stays rejected: the proposal annotates rather than withholds.

**Renumbering the band so config generation lands after `70`.** d213 forbids
renumbering, and the split does not need it: `80` is the next free position,
which is exactly what the gap rule reserves it for.

**A bare array for `05`.** Shorter by one brace, and it forecloses the second
key the file will want the first time a repo needs an annotation.

## Open items

- `80`'s hard failure on a missing snapshot tightens d197's warn-and-bake rule;
  if that is judged a separate decision, this record keeps the warning and the
  tightening gets its own.
- The reserved `00` position: a flow entry document (the order, the two verbs,
  the env surface currently split between `.env.example` and five docstrings)
  is the natural occupant.
