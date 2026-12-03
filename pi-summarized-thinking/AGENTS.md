# AGENTS.md — pi-summarized-thinking

Folder-local rules. Repo-wide rules are in `../AGENTS.md`; the standalone rule
(a folder is a copy unit) is in `../docs/architecture.md`. What follows is only
what is specific here.

## The one rule: this extension never changes the model's context

Every other rule below is a consequence. A summary is written for a human — as a
`custom` entry in the deprecated in-chat delivery, as a sidecar file in the
supported one — and the model that produced the turn never sees it, in this turn
or any later one.

- **No `custom_message`, no `context_edit`, no system-prompt fragment, no
  injected tool result.** If a feature needs the model to read the summary, that
  feature belongs in another extension, and its cost is a full cache re-prefill
  per turn (`FINDINGS.md` → "The cache rule"). `model-facing-compaction.md`
  records what such an extension would need — the verified pi hooks and the
  LLMLingua facts — as reference, not permission: no rule in this folder relaxes.
- **Append-only, at the tail.** Never prepend, never insert between an assistant
  tool-call message and its results.
- **Write-once.** A summary is immutable once written; a reload, a retry or a
  re-run must not regenerate it.
- **The regression that mattered was byte equality.** The sharpest test for the
  in-chat delivery: run a turn with the extension loaded and off, and compare the
  serialized `llmMessages` the provider would receive. The entry shape is gone
  with that delivery, but the rule outlives it: a consumer of the core reads
  session files and never writes into a session, so no byte the provider reads
  can change.

## The audience is the human

Summaries exist so a person can audit a long turn without reading raw CoT. Do not
"improve the model" by feeding a summary back — the model needs its own reasoning
to produce correct output, and a paraphrase of it is strictly worse input than no
input. This is also why the summarizer runs as a plain `complete()` call and never
as an agent turn: its tokens are not the session's tokens, and nothing about it
needs to be hidden.

## Cheap and bounded

One call per turn that generated something — an abort over real work counts, a
turn cut to nothing does not. Temperature 0, an abort signal, a timeout, and no
reasoning level (below). A failed summary is a missing card — never a failed
turn, never a retry loop, never a fallback to the session's own model (that
silently bills the reasoning model at full price).

**No token budget, in either direction.** Nothing in this repository can count a
token: pi-ai ships no tokenizer, and its `maxTokens` is a request field a
provider's tokenizer enforces, so a number would be a bound asked for and never
checked. The reasoning input therefore goes into the prompt whole (it is what the
summary exists to abridge), and the output is bounded by the prompt's "three
short paragraphs at most" plus the anti-expansion guard — a card no shorter than
the material it stands in for is not written at all
(`../docs/d125-summarized-thinking-decisions.md`).

`grounding_chars` and `tool_result_chars` are not exceptions: they bound the
grounding snippet and one ledger line, which are inputs the summary quotes, not
reasoning it compresses.

**No reasoning level is selected, in either direction.** The request leaves
`reasoning` **absent** — not `off`, and not a level. Forcing a small cheap model
not to think is the wrong default for a call whose product is fidelity: it may
need _more_ thinking than the model that wrote the turn. Naming a level instead
would smuggle in pi-ai's per-level token budgets (1024…16384), the same
unmeasurable number the paragraph above refuses. Absent is not `off` on every
wire, and that asymmetry is honest to state: where thinking is opt-in (Anthropic
messages enables it with `budget_tokens`) the summarizer does not think, and
where the provider has a default, the provider decides.

## The model chain is data, in one place

Order: explicit pin → local llama-swap → `synthetic/syn:small:text` →
`synthetic/hf:zai-org/GLM-4.7-Flash` → host cheap tier → `ctx.model` → disable.
Candidates live in one list, so adding or reordering a rung is one edit. A
candidate is usable only if `ctx.modelRegistry.find(provider, modelId)`
resolves; never register a provider to make a candidate work. `syn:small:text`
must be tried **first and skipped on miss** — the synthetic row the generator
writes is not guaranteed to carry the alias (docs/d190).

## Reading sessions is read-only

The backfill/sidecar path opens pi JSONL with `SessionManager.open()` and walks
the branch to a leaf. It **never** appends into a session file a live session has
open: the live in-memory leaf would diverge and the tree would corrupt. It writes
beside the session, not into it.

## Render defensively (deprecated surface)

The in-chat card is retired, so this binds nothing today. Kept because it is the
rule any revival starts from: entry `data` is a persisted schema read back by a
later version of the extension — render from the fields that are present, degrade
to "summary unavailable", and never assume a field exists, because a session
written by an earlier build is loaded by a later one.

## `FINDINGS.md` is not `PENDING.md`

`FINDINGS.md` is durable reference: pi/ThinkRail contracts with their source
symbols, the cache argument, and the superseded claims. It is meant to be cited
and kept current. `PENDING.md` does not exist here — create it only for an
in-flight collision (a change rewriting these files while you also need to), not
for ordinary open work, which is `TODO.md`'s job.

## The folder is the package

`index.ts`, `package.json` and this folder's docs at this level ARE the pi
package, like `../pi-synthetic-provider/`. `index.ts` stays out of `tsconfig.json` for the
same reason it is there: it imports `@earendil-works/pi-coding-agent`, which this
repo does not vendor.

The _why_ is not written here: `summarized-thinking.md` beside this file is the
design note — a node under `pi-summarized-thinking`, which is where docs/d117
places a living doc for this unit — while this folder's `README.md` is the unit's
front door and this file is its folder rules.

The decisions are `../docs/d125-summarized-thinking-decisions.md`, and they are
not advisory. If a change here needs one of them reversed, the record is edited
first (or amended), with the reason — the folder docs and the note follow it, not
the other way around.

The core is implemented and the extension is not — a change that adds code also
updates `README.md`'s "Where the summary goes" and `TODO.md` in the same pass.
