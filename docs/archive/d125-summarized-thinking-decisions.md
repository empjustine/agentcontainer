---
id: d125
type: module-design
status: deprecated
title: "d125 — pi-summarized-thinking: human-facing turn summaries, and the context is never touched"
parent: architecture
depends-on: [d100, d117]
references: [d042, d096, d116, d124]
tags: ["pi-extensions", "reasoning", "cache", "sessions", "thinkrail"]
---

# d125 — pi-summarized-thinking: decisions of record

> **Deprecated.** The `pi-summarized-thinking/` folder was pruned: its in-chat
> extension was already abandoned before it became an installable pi package,
> and the remaining dependency-free summarizer core had no consumer in this
> tree. The decisions below stay as the record of the rejected shape.

## Status

Decisions taken; the dependency-free core is implemented
(`../pi-summarized-thinking/summarize-turn.mjs` with its fixture tests) and
nothing else is. The package folder carries that core plus documentation, and the
build order is its `TODO.md`. This record is the decision log for that extension:
the design note
`../pi-summarized-thinking/summarized-thinking.md` holds the reasoning and the reversals,
and this record holds the decisions a build must not quietly re-litigate.

Two sections have since been overruled, and neither by argument: **Placement**
below is superseded by docs/d141, which gives every `pi-*` package a module front
door and moved this extension's design note into its own folder; and **the in-chat
delivery** was built, used, and abandoned — a summary card inside the
pi-coding-agent UI reads worse than the folded thinking beside it, and the
ThinkRail web extension it needed is experimental by its own account. The core
decisions stand, because the tool that survives sits on them: the entry shape,
write-once, the cache rule, the model chain, and read-only sessions.

## Problem

Two separate needs, and they are why this is a record rather than a longer note.

The first is ordinary: a new `pi-*` package joined the family that docs/d100
describes, and the family's members each have a decision record that argues their
shape (docs/d096 for `pi-synthetic-provider`, docs/d097 for `pi-opencode`). This one has a
harder job than its siblings, because its subject is _invisible_ when it goes
wrong — a summary that leaked into the model context would still render
correctly, still look right in a transcript, and only show up as an unexplained
bill.

The second is that the design reversed twice before this record existed, and the
reversal is the part worth pinning. The first draft replaced the stored thinking
block at `message_end`; the second rewrote the whole chain at `turn_end` through
`context_edit` entries. Both are mechanically supported by pi 1.5.0, both look
reasonable in review, and both are wrong for reasons one level away from the code
— meaning, and cache economics. A future session reading only the note could
rebuild either one in good faith; the decisions below are what makes that hard.

## Decisions

### The audience is the human, and only the human

A summary exists so a person can audit a long turn without reading raw
chain-of-thought. It is **not** a substitute for the model's reasoning and is
never fed back to the model: the model needs its own CoT to produce correct
output, and a paraphrase of it is strictly worse input than nothing. This decides
more than the entry type — it rules out every "help the model by summarizing"
feature, including ones that would be trivial to add.

### The card is a `custom` entry — and a context leak is unrepresentable

The summary is written as `type: "custom"`, `customType: "reasoning-summary"`,
because pi's `sessionEntryToContextMessages()` returns `[]` for `custom` entries,
while `convertToLlm()` turns the superficially similar `custom_message` into a
`user` message. The distinction is not a convention this extension promises to
respect; it is a property of the entry type. Cache invalidation by this
extension therefore stops being a risk to manage and becomes something the
implementation cannot express.

Consequence for every future addition: no `context_edit`, no system-prompt
fragment, no injected tool result, no writer that touches anything but a new
`custom` entry at the tail of the branch.

### One call per turn that generated something, append-only, write-once

The summarizer runs at the `turn_end` boundary for any turn that generated
material — thinking or tool output — over that thinking plus a truncated tool
ledger, and the result is committed as a boundary `custom` draft. Never per round.

The turn's outcome is not a filter. An earlier shape gated the call on
`outcome === "completed"`, which read an abort as "nothing worth abridging"; it
is the opposite of what an abort means for this feature. A turn the user cut
short after real work carries the reasoning the reader wanted abridged, and a
smaller summarizer may need more of its own thinking to compress that reasoning,
not less — so the material floor is the only gate, and the reasoning input is
passed whole.

**Bounded cards are context, and they are not the rolling summary this record
rejects.** The call is also handed the three most recent cards earlier turns
wrote (or as many as `context_chars` pays for, 1200 by default), labelled
`<earlier>` and instructed to place the turn in the session rather than restate
them — a second input, not a second pass. What stays rejected is the shape where
one successor _replaces_ its predecessor: each rolling step would then see only a
lossy version of the last one, and decisions evaporate silently over a long chain.
Cards are the entries themselves, so nothing is rewritten to build them and the
chain cannot collapse;
the price is that a decision older than the window is out of view, which the
unit's `TODO.md` and `README.md` state rather than hide, and which is repeated
in `Open decisions` below.

The write is keyed by `coveredEntryIds` and is **immutable**: a reload, a retry, a
toggle or a re-run must not regenerate it. Regeneration is a new entry, never an
edit, which is also what makes the extension safe to toggle mid-session.

### The cache rule: edit only what has never been sent to the provider

Provider caching is a prefix hash, so a changed token re-prefills everything after
it, on every request. The rule this repo now applies to prompted sessions:

> You may only edit a message that has never been sent to the provider.

The terminal assistant message of a turn qualifies (it was output, not input);
every earlier round of a tool chain does not. This is the decision that killed
the second draft: rewriting rounds 1…N-1 diverges the prefix at round 1 and
re-prefills the entire chain each turn — roughly 20× a cache hit on a 250k-token
chain, to remove ~20% of its tokens. It also independently forbids any dynamic
system-prompt contribution, which matters because ThinkRail rebuilds the system
prompt every turn.

### The summarizer is a `complete()` call, not an agent turn

It runs outside the agent loop: one model call with temperature 0, an abort
signal and a timeout, and **no reasoning level selected** (`reasoning` absent —
not `"off"`, see below). Nothing about it surfaces as the session's thinking, no
tool is available to it, and a failure is a missing card rather than a failed
turn — never a retry loop, and never a fallback to the session's own model (that
would silently bill the reasoning model at full price).

**`off` was the first shape, and it was wrong in both directions.** The call used
to pin `reasoning: "off"` (which reached the wire as `effort: "none"` on the
generated GLM rung); it now sends no level at all. Forcing a small cheap model not
to think is the wrong default for a call whose product is fidelity — it may need
_more_ thinking than the model that wrote the turn — and naming any level instead
would smuggle in pi-ai's own per-level token budgets (1024, 2048, 8192, 16384),
the unmeasurable number the next paragraph refuses. Absent is not `"off"` on
every wire, and that asymmetry is the honest statement: where thinking is opt-in
(Anthropic messages enables it with `budget_tokens`) the summarizer does not
think, and where the provider carries a default, the provider decides.

**No token budget is requested or enforced, because nothing here can count a
token.** pi-ai (1.7.0) ships no tokenizer and exports no estimator; its
`maxTokens` is a request field a provider's own tokenizer applies, so any number
would be a bound asked for and never checked. The answer is bounded by two things
this repository can see: the prompt's "three short paragraphs at most", and the
anti-expansion guard — `summarizeTurn` writes no card when the answer is no
shorter than the material it would stand in for, measured in characters against
the turn's reasoning **and** its tool ledger (the same quantity `minChars`
measures). A card that long is a detour to text the transcript already holds, so
the honest answer is no card rather than a copy of the turn.

### The model chain has a fixed order, and the alias rung is tried first

Explicit pin → live local llama-swap → `synthetic/syn:small:text` →
`synthetic/hf:zai-org/GLM-4.7-Flash` → the host's cheap-model tier → `ctx.model` →
disable for the session. A candidate is usable only if
`ctx.modelRegistry.find(provider, modelId)` resolves; nothing is self-registered
to make a rung work.

The alias is tried **first and skipped on a miss** on purpose: the upstream fact
table names `syn:small:text` as the provider's `default_small_model_id`, while
this repo's generated `coding-agent/model-019-cloud-synthetic.json` emits only the
canonical GLM row. The reverse order would make the summarizer look unavailable on
the container's own generated config. Whether to close that generator gap is left
open (below) — deliberately not silently "fixed" by hand-editing a generated file.

### Two deliveries over one core, and session files are read-only

**The in-chat delivery is deprecated.** It was the design's whole point when the
record was written, and the point was wrong: a summary card inside the
pi-coding-agent TUI is worse than the folded thinking it sits beside, and the
ThinkRail web row it needed only ever existed as a proposal on an experimental
surface. The commands below and the boundary-draft entry belong to that abandoned
delivery. What survives is the second one — an external "think trace
interpretability" tool that reads session files and writes its own output beside
them — and the core stays delivery-agnostic so that tool is a thin consumer.

The core is `entries → summary text`, dependency-free, so both deliveries were
thin: an in-chat `custom` entry (TUI renderer + one ThinkRail web row) and a
sidecar `<session>.reasoning.jsonl` for backfill, re-summarization with another
model, and audit. The sidecar reads pi JSONL through `SessionManager.open()`,
walks to a leaf, and writes **beside** the session — never into a file a live
session has open, because there is no channel to the session holding it: d124
finds that sessions share only disk state, never control, so a second writer
cannot learn the live leaf before writing it and the entry tree would be
corrupted. Being able to read a session is not permission to write into it — the
sidecar is the only place a second writer can live, beside the file and never
inside a live tree.

### Configuration precedence and a three-command surface

`env > .pi/summarized-reasoning.json > builtin`, flat and fully optional; an
explicit `provider` + `model_id` replaces the candidate chain. The commands are
`/reasoning-summary` (toggle, default on), `/reasoning-summary-test` (one call,
prints, writes nothing) and `/reasoning-summary-model <provider/modelId>` (pin;
empty args reset) — the abandoned in-chat surface's, kept because they pin the
configuration contract a reader of the core still needs. Toggling is a _rendering_ decision — it can change what a human
sees and can stop new writes, but it can never change what the model sees, because
nothing this extension writes is model-visible.

### Placement: the note stays a `coding-agent` living doc, the folder is not a node

**Superseded by docs/d141** — read the section as the reasoning of its moment,
not as the tree's current shape; `summarized-thinking.md` now sits in
`pi-summarized-thinking/` under that folder's own node.

`coding-agent/summarized-thinking.md` keeps its id and its `parent: coding-agent`
edge and stays where docs/d117 requires a single-unit living doc to sit; the new
folder carries a plain package README, no frontmatter — the split docs/d096 uses
for `pi-synthetic-provider`. This record is the decision home that the note is _not_ (a
living doc argues; a record decides), which is why the two do not duplicate each
other and both point here.

## Consequences

- A long turn keeps its earlier folded thinking cards for the rest of the window;
  only the final answer carries the chain summary. Folding several cards per turn
  is a rendering problem worth zero tokens, so it stays in the renderer (or
  unbuilt) rather than becoming a context rewrite.
- The summary is not selectable, searchable or quotable by the model — permanently.
  That is the design, and it is also the one request a user may plausibly make
  ("let the model see it") that this extension refuses.
- ThinkRail would need one web change to show the card, and does not get it: the
  live `entry_appended` event carries only `{ entryType }`, and the row was
  dropped with the in-chat delivery.
- Every future feature is cheap to evaluate: "does it add anything to the model
  context?" is a yes/no gate, and the answer is no.
- The core is a folder of plain ESM with no pi import (the first item in
  `../pi-summarized-thinking/TODO.md` is its tests running under `node --test`), so it ships as part of whatever tool consumes it rather than as an installable
  `pi-*` package.

## Alternatives rejected

- **Thinking-block replacement at `message_end`** (the first draft). Mechanically
  works in pi 1.5.0 and is cache-free, but it makes a paraphrase the reasoning
  that produced the answer, which every later turn then re-reads as the model's own.
- **Chain rewrite through `context_edit` at `turn_end`** (the second draft).
  Preserves meaning and shrinks the context, and is the one design whose cost is
  invisible in a diff — it pays a full re-prefill per turn (see the cache rule).
- **A `custom_message` digest fed back as a `user` message.** The summary is
  bookkeeping for a person; injecting it every turn asks the model to reason around
  noise, and cheap models may read it as fresh instructions.
- **An external-only sidecar tool.** Attractive (retroactive coverage, model
  comparison, absolute no-leak guarantee) but it lives beside the chat, needs
  credentials and polling, and cannot present a card in the transcript. Kept as a
  second delivery over the same core instead of as the architecture — and then
  **overturned by use**: the in-chat card was tried and abandoned, so the external
  tool is now the architecture and the core's only consumer.
- **An in-process-only extension with the summary as thinking.** Reuses pi's own
  rendering path for free, at the cost of the entire cache argument above.

## Verification status

Source-level only, and that is all there exists for the in-chat delivery the
record was written for; the core has fixture tests but no model has been called
through it. The entry semantics, the boundary draft contract, the compaction
projection and ThinkRail's event/transcript paths were read in pi 1.5.0 and
ThinkRail source (citations in `../pi-summarized-thinking/FINDINGS.md`). The two
upstream assumptions this section used to leave open are settled there: the
`syn:small:text` alias resolves against the generated layer (docs/d190), and
`getApiKeyAndHeaders` is `Promise<ResolvedRequestAuth>` on both 1.5.0 and 1.7.0.

## Sidecar shape and re-summarization

The sidecar output is shaped as closely as possible to pi-coding-agent's session
JSONL — header plus parent-linked entries — so a viewer reads one session shape;
the exact field list is pinned against pi's format while implementing. A
re-summarization with another model appends a new tree to the same sidecar
session, as pi-coding-agent branches do, rather than editing old cards or writing
a second sidecar. The alias question is closed (docs/d190), the ThinkRail row is
closed as rejected with the in-chat delivery, and the earlier-turn context is
settled as a rolling one: the summarizer is handed the last few cards the branch
already carries (`context_cards` / `context_chars`, defaults 3 and 1200, plus
`options.context` for a caller whose cards live in a file) rather than a digest
of its own — a second store would have to be kept honest, and these cards cannot
drift because they are the entries under the transcript. The price is part of the
settled answer, not a caveat to find later: a decision older than the last few
cards is out of view, and a caller whose cards live in a file must hand them over
itself (`options.context`) or its turns are summarized without that context.

The token-budget question left open above is closed: there is no
`maxSummaryTokens`. It was a request field the provider's tokenizer applies, so it
bounded a completion this side could not measure — and on a reasoning summarizer
it silently bounded the reasoning too, which is the one cap the no-cap rule
forbids. What survives as a bound is the anti-expansion guard, in characters, on
the output. `grounding_chars` and `tool_result_chars` are unrelated to it: they
bound the grounding snippet and the tool ledger, not the reasoning the summary
exists to abridge. None of them can break the decisions above — that is the point
of listing them separately.
