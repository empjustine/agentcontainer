# TODO — pi-summarized-thinking

Open items, in the order they can be worked. Item 1 is implemented
(`summarize-turn.mjs` and its tests, with no pi in the run). Items 2–4 are
**deprecated**: the in-chat delivery was built and abandoned (docs/d125), so they
are kept as the record of a rejected shape rather than as work to do. Item 5 is
the only supported shape — an external "think trace interpretability" tool over
the same core.
The design rationale is [`summarized-thinking.md`](summarized-thinking.md),
the decisions are [`../docs/d125-summarized-thinking-decisions.md`](../docs/d125-summarized-thinking-decisions.md)
(settled — an item below that needs one of them changed says so), and the
contracts are [`FINDINGS.md`](FINDINGS.md). Each item says what "done" looks like
and what is already settled, so a future session does not re-derive it.

## 1. The core, with no pi in the tests

`summarizeTurn(entries, options) → { summary, coveredEntryIds, model }` as a pure
function over session entries: it picks the turn off a branch, builds the
prompt from thinking + a truncated tool ledger + a grounding snippet, and returns
text. **Done** = unit tests over fixture entries (no model call, no pi import)
covering: a turn with three tool calls, a turn with no thinking at all, a turn cut
short by an abort (summarized for what it generated; a cut-to-nothing turn earns
no card), a turn whose thinking is already a summary of an older one.

Settled: one call per turn, `coveredEntryIds` for write-once, the entry shape
`{ turnId, coveredEntryIds, summary, model }`.

**Done.** `summarize-turn.mjs` is the core and `tests/summarize-turn.test.mjs`
walks the four fixture turns with a `complete` stub — no provider, no pi import,
`node --test` from the folder. Two points the item left open are settled in the
code: the turn window starts at the last `user` entry and `coveredEntryIds` spans
every entry in it, and a truncation is always marked (`…`), so a clipped result
cannot read as a short one.

The answer's length is settled the same way — by what this repository can measure.
No token budget exists (nothing here can count tokens; pi-ai's `maxTokens` is a
bound the provider applies, never one this side checks), so the guard is the
output's own length in characters: an answer no shorter than the turn's reasoning
plus tool ledger earns no card at all, because the transcript already holds text
that short one fold away. See `../docs/d125-summarized-thinking-decisions.md`.

## 2. The extension itself — deprecated

**Do not build.** A summary card inside the pi-coding-agent TUI reads worse than
the folded thinking beside it; that was the verdict from using it, and it retires
the shape rather than the core.

The original spec, kept so the rejection is legible: `index.ts` with
`package.json`, following `../pi-synthetic-provider/`, a real pi turn writing a
`custom` entry (`customType: "reasoning-summary"`), the TUI rendering it through
`registerEntryRenderer`, and three commands (`/reasoning-summary`,
`/reasoning-summary-test`, `/reasoning-summary-model`).

Settled while it was live, and still the configuration contract the core carries:
append via a `turn_end` boundary draft of kind `custom`; config precedence env >
`.pi/summarized-reasoning.json` > builtin; the model chain order in `README.md`.

Watch, if anything ever revives it: `_refreshFinalizedContext()` re-derives
`agent.state.messages` from the projection after drafts are committed — confirm a
`custom` draft neither shifts an existing entry id nor reorders the transcript.

## 3. The regression test that justifies the whole design — deprecated

**Do not build.** The test protected the in-chat delivery's one real risk: a
`custom` entry, a `context_edit` or a system-prompt fragment leaking into
`llmMessages`. With no in-chat entry there is nothing to leak, and the external
tool never touches a session file a provider reads.

Original spec, for the day a delivery is revived: run one turn twice, extension
on and off, and assert the serialized `llmMessages` handed to the provider are
identical.

## 4. ThinkRail: one row, and the live payload — deprecated

**Rejected, not deferred.** The row only ever existed to render the card of item
2, and ThinkRail UI extensions are experimental by the project's own account; the
supported tool lives outside both UIs. Nothing here is worth a web change.

Kept as the record: a summary written at `turn_end` was invisible in ThinkRail
until `apps/web/src/store/appStore.ts` mapped the `customType` and
`apps/web/src/chat/hydrate.ts` did the same for reloads, and the live
`entry_appended` event carried `{ entryType }` only.

## 5. The external think-trace tool — the only supported shape

Read sessions with `SessionManager.open(path)`, walk to the leaf, summarize every
completed turn, write `<session>.reasoning.jsonl` beside the file. The JSONL
should be as similar as possible to pi-coding-agent's session shape — header plus
parent-linked entries — reusing that shape if it can carry the cards without
inventing a separate schema. **Done** = it runs over a directory of existing
sessions without touching them, and a re-summarization with a different model
appends a new tree to the same sidecar session rather than editing old cards or
writing a second sidecar. Re-read the read-only rule in `AGENTS.md` before
writing any of it.

This is the delivery the design keeps. It needs no extension runtime, no TUI
renderer and no web row, which is exactly why it survived the in-chat one.

Closed: the summarizer reads an earlier-turn context. It was raised as "might a
rolling context be needed so the tool knows what it is summarizing at all", and
the answer is the last few cards. Inside the extension the core reads the
`reasoning-summary` entries already on the branch, and `context_cards` /
`context_chars` bound how many reach the call (defaults 3 and 1200, `0` off).
For a caller whose cards live outside the branch — this sidecar writes a
`<session>.reasoning.jsonl`, not session entries — the core cannot find them:
`options.context` is that caller's channel, and filling it is the sidecar's
obligation. Skip it and every backfilled turn gets an empty `<earlier>` block,
which is a worse summary, not an error. No second store: the cards are the
entries under the transcript. Synthesizing fake `custom` entries so a backfilled
session could pass for a live one was considered and dropped — it would write
text into a session file that no live session wrote, against the read-only rule
in `AGENTS.md`. The consequence stays honest: a decision older than the last
three cards is out of view, the price of not maintaining a digest.

## 6. Verify the two upstream assumptions

**Done, and both answers differ from what the file assumed.**

- `ctx.modelRegistry.find("synthetic", "syn:small:text")` — **resolves**. The
  assumption that the generated layer carries no alias is stale:
  `generate-pi-coding-agent.mjs` sets `lineupFromFacts: true` for `synthetic`
  (docs/d190), so the layer it writes publishes the tier rows beside the
  canonical one. Rung 4 therefore stops being the expected path; it stays as
  the fallback for an agent dir whose models.json predates d190.
- `getApiKeyAndHeaders(model)` on pi **1.5.0** (ThinkRail's pin), read off the
  installed typings: `Promise<ResolvedRequestAuth>`, one of
  `{ ok: true, apiKey?, headers?, baseUrl?, env? }` and `{ ok: false, error }` —
  the same shape in the pin the sibling `pi-*` units devDepend on. It is
  async, and a `{ ok: false }` answer degrades down the chain instead of
  throwing.

Both corrections are in `FINDINGS.md`.

## 7. The catalogue gap, if it is one

**Closed — there is no gap.** `coding-agent/lib/catwalk-facts.json` publishes
`syn:small:text` as the provider's `default_small_model_id`, and the generator
emits it: `lineupFromFacts: true` makes the public listing the lineup for
`synthetic` (docs/d190), so the tier rows and the canonical `hf:…` row are in the
same generated layer. Neither branch this item offered applies — no generator
change, and the alias-first order is not a permanent miss. **Do not** hand-edit
the generated `model-019-cloud-synthetic.json`.
