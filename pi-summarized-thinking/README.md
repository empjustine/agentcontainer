---
id: pi-summarized-thinking
type: module-design
status: draft
title: "pi-summarized-thinking — end-of-turn reasoning summaries as a pi package"
parent: architecture
depends-on: [d125]
references: [d100, d118, summarized-thinking]
tags: [pi-extensions, summarized-thinking, reasoning]
---

# pi-summarized-thinking — end-of-turn reasoning summaries for a human reader

One summarizer call at the end of a completed turn, reduced to a small "what it
thought and did" note for the person reading the transcript. The model's context
is untouched: the core writes nothing the provider reads, and the tool that
consumes it reads session files instead of appending to them.

Design rationale, the reversals that produced it, and the cache arithmetic live
in [`summarized-thinking.md`](summarized-thinking.md);
the decisions a build must not re-litigate are
[`../docs/d125-summarized-thinking-decisions.md`](../docs/d125-summarized-thinking-decisions.md);
the pi/ThinkRail contracts it rests on (with the symbols to check them against) are
in [`FINDINGS.md`](FINDINGS.md). The opposite audience — compression the model
reads, which this package refuses — has its verified contracts in
[`model-facing-compaction.md`](model-facing-compaction.md). The dependency-free
core (`summarize-turn.mjs`) and its fixture tests exist. The **in-chat extension is
deprecated**: it was built and used, and a summary card inside the
pi-coding-agent TUI read worse than the folded thinking beside it, so the
ThinkRail row for it is rejected outright — the supported shape is an external
think-trace tool over the same core. `TODO.md` owns what is left, `AGENTS.md` the
folder rules.

## What it is not

- Not a thinking-block replacement. The thinking block of the message that
  produced the answer _is_ the reasoning that produced the answer; a paraphrase
  standing in for it is worse input, not cheaper input.
- Not a context rewrite. Anything that edits a message already inside a cached
  prefix re-prefills the whole suffix on every turn.
- Not a `custom_message` digest fed to the model. The summary is for a human;
  `custom_message` is the one entry type that _does_ become a `user` message.

## The entry that makes it safe

| Entry            | Written by                                 | In the model context?                                 |
| ---------------- | ------------------------------------------ | ----------------------------------------------------- |
| `custom_message` | `appendCustomMessageEntry` / `sendMessage` | **yes** — `convertToLlm` makes it a `user` message    |
| `custom`         | `appendCustomEntry` / `pi.appendEntry`     | **no** — `sessionEntryToContextMessages` returns `[]` |

pi's own doc comment on `appendEntry` says it: _"Append a custom entry to the
session for state persistence (not sent to LLM)."_ The card is
`customType: "reasoning-summary"`; the context is untouched by construction, not
by discipline.

## How it works

At the `turn_end` boundary, for any turn that generated material — thinking or
tool results — whatever ended it. An abort is not a filter: a turn the user cut
short after real work is summarized like any other, and a turn that generated
less than `summarize_min_chars` earns no card whether it completed or not.

1. Read the turn off the branch — the user message that opened it, each assistant
   message's thinking, and the tool ledger (name, key argument, truncated result).
   Then, for context rather than for summary, the cards earlier turns wrote: the
   `reasoning-summary` entries before the turn window plus any `options.context`
   cards a caller holds outside the branch, bounded by `context_cards` /
   `context_chars` and labelled `<earlier>` in the prompt.
2. One summarizer call over that material, grounded by a snippet of the preceding
   user/tool text.
3. Return one boundary draft — `{ type: "custom", customType:
   "reasoning-summary", data: { turnId, coveredEntryIds, summary, model } }` —
   persisted by `appendCustomEntry` in the same commit as the rest of the
   boundary. `pi.appendEntry` from inside the handler is equivalent; the draft
   form is atomic with the boundary.
4. Write-once: `coveredEntryIds` makes a re-run a no-op. A summary is never
   regenerated, because a regeneration would be a new entry, not an edit.

The summarizer itself is a plain `complete()` call, never an agent turn: its
tokens are not the session's tokens and there is no thinking to suppress.

## Where the summary goes

One dependency-free core (`entries → summary text`) with two deliveries written
into the design, of which only the second is supported:

| Delivery                             | What it does                                                                             | Status                                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| In-chat, `custom` entry              | live card in the transcript; TUI via `registerEntryRenderer`, ThinkRail via one row type | **deprecated** — tried, worse than the thinking it summarizes                               |
| Sidecar, `<session>.reasoning.jsonl` | backfill over existing sessions, re-summarize with another model, audit trail            | the supported shape; pi-session-shaped, re-summarization appends a tree to the same sidecar |

The in-chat card's own risk was context leakage through a `custom_message`, a
`context_edit` or a system-prompt fragment; the sidecar reader opens pi JSONL
with `SessionManager.open(path)`, walks to a leaf, and writes **beside** the
session — never into a file a live session has open, or the in-memory leaf and
the file diverge and the tree corrupts. It needs no extension runtime, no TUI
renderer and no web row, which is why it is the one that survives.

## Model chain

Priority: explicit pin → local llama-swap → cloud → host fallback. A candidate is
usable only if `ctx.modelRegistry.find(provider, modelId)` resolves; nothing is
self-registered.

1. `SUMMARIZER_PROVIDER` + `SUMMARIZER_MODEL_ID`, or the same pair in
   `.pi/summarized-reasoning.json`
2. live llama-swap on `:18080` — free, and only resolvable where that catalogue
   exists
3. `synthetic/syn:small:text` — cheapest cloud tier that is still coherent here;
   **try the alias first**
4. `synthetic/hf:zai-org/GLM-4.7-Flash` — the same model by canonical id, for a
   registry whose generated catalogue is older than docs/d190 or was hand-edited
   (a layer generated since then carries the `syn:*` tier rows)
5. the host's own cheap-model preference (ThinkRail's `oneshot.ts` tier list),
   then `ctx.model`
6. nothing resolves → disable for the session and say so once

Request shape: `getApiKeyAndHeaders(model)` (pi ≥ 0.63; `getApiKey` is gone),
no `reasoning` and no `thinkingBudgets` (below), temperature 0, abort signal,
timeout. A failed summary is a missing card, never a failed turn.

**No token budget, in either direction, because nothing here can count a token.**
pi-ai ships no tokenizer, and its `maxTokens` is a request field a provider's own
tokenizer enforces — a number we would ask for and could never check. So the
reasoning input goes into the prompt whole (it is exactly what the reader wanted
abridged), and the answer is bounded by what the code can measure:

- **The prompt asks for "three short paragraphs at most".**
- **The anti-expansion guard** — `summarizeTurn` returns no card when the answer
  is no shorter than the material it stands in for. Characters, not tokens,
  because that is the one length exact on both sides; a card no shorter than the
  turn's reasoning and ledger is a detour to text the transcript already holds
  one fold away.

**No reasoning level is selected, in either direction.** `reasoning` is left
absent — not `off`, not a level. Forcing a small cheap model not to think is the
wrong default for a call whose product is fidelity (it may need _more_ thinking
than the model that wrote the turn), and a named level would smuggle in pi-ai's
per-level token budgets (1024…16384) — the same unmeasurable number the rule
above refuses. Absent is not `off` on every wire: where thinking is opt-in
(Anthropic messages enables it with `budget_tokens`) the summarizer does not
think, and where the provider has a default, the provider decides (`docs/d125`).

## Commands

The in-chat surface is deprecated; the table stays because it pins the
configuration contract a consumer of the core still has to honour, and because a
revival would start here.

| Command                                       | Purpose                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/reasoning-summary`                          | Toggle the card (default ON). OFF stops writing entries; existing ones stay.            |
| `/reasoning-summary-test`                     | One summarizer call over the current turn, printed inline, nothing written.             |
| `/reasoning-summary-model <provider/modelId>` | Pin the summarizer; empty args reset to env/file/builtin. Must resolve in the registry. |

In ThinkRail these arrived through `getSessionCommands` and the bridged `ctx.ui`
(`select` / `confirm` / `input` / `notify`) — which is why the test command prints
instead of opening a custom component: `ctx.ui.custom` is a stub there.

## Configuration

Priority: env > `.pi/summarized-reasoning.json` > builtin. Flat object, every key
optional; an explicit `provider` + `model_id` replaces the candidate chain.

```json
{
  "provider": "synthetic",
  "model_id": "syn:small:text",
  "grounding_chars": 1200,
  "summarize_min_chars": 200,
  "max_summary_tokens": 250,
  "context_cards": 3,
  "context_chars": 1200
}
```

Environment: `SUMMARIZER_PROVIDER`, `SUMMARIZER_MODEL_ID`,
`SUMMARIZER_GROUNDING_CHARS`, `SUMMARIZER_MIN_CHARS`,
`SUMMARIZER_MAX_TOKENS`, `SUMMARIZER_CONTEXT_CARDS`,
`SUMMARIZER_CONTEXT_CHARS`.

`context_cards` / `context_chars` bound the rolling context: the cards earlier
turns already wrote are handed to the call, `context_cards` most recent of them
and `context_chars` characters in total, newest first into that budget. `0`
turns it off, and `context_chars` buys nothing at all below 40 — a card clipped to
a fragment costs tokens and teaches nothing, so it is dropped instead
(`MIN_CONTEXT_CARD_CHARS`). WHY cards and not a session digest: they are already
on the branch and append-only, so continuity costs no second store and mutates
nothing — while a summary of turn 40 that cannot see turn 3 can only describe its
own work in isolation (docs/d125's open decision, answered as "the last few
cards"). A caller that keeps its cards outside the branch — the sidecar, whose
cards live in a file — passes them in `options.context`, and they join the same
bounded list.

## Invariants

The folder rules in [`AGENTS.md`](AGENTS.md) are the long form; these are the
short form, and each one is a bill:

- **Nothing enters the model context** — no `custom_message`, no `context_edit`,
  no system-prompt fragment, no injected tool result.
- **Append-only, at the tail** — never prepend, never insert between an assistant
  tool-call message and its results.
- **Only edit what has never been sent** — in practice: nothing at all.
- **Write-once** — a reload, retry or toggle never regenerates a summary.
- **Reads, never writes** — the rolling context is the branch's earlier cards.
  Nothing is re-derived, re-ordered or re-persisted to build it.
- **Cheap and bounded** — one call per turn, temperature 0, no reasoning level
  selected, timeout, abort signal; no card when the answer is no shorter than the
  turn.

## Layout

| File                         | Role                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `summarize-turn.mjs`         | the dependency-free core, and the only code here; `summarize-turn.test.mjs` covers it with `node --test` |
| `index.ts`, `package.json`   | the deprecated extension entry and its `pi.extensions` manifest — do not build                           |
| `README.md`                  | this file: what it is, how it runs, the model chain, the commands                                        |
| `FINDINGS.md`                | pi/ThinkRail contracts with citations, the cache rule, the superseded claims                             |
| `model-facing-compaction.md` | the other audience: verified pi and LLMLingua contracts for a compressor the model reads                 |
| `AGENTS.md`, `TODO.md`       | folder rules · what is left (one supported item, the deprecations)                                       |

`index.ts` stays out of `tsconfig.json`, like the sibling `pi-synthetic-provider`'s
entry: it imports `@earendil-works/pi-coding-agent`, which this repo does not vendor.
