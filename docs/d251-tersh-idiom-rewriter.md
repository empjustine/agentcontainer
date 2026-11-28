---
id: d251
type: module-design
status: draft
title: "d251 — spike: tersh, a rewriter for the bash idioms a model types instead of a shell"
parent: tersh
depends-on: [d150, d153, d156, d176, d194]
references: [tersh, d113, d045, d127, d228]
tags: ["spike", "research", "tools", "shell", "bash", "rewriter", "pi-extension", "allowlist"]
---

# d251 — tersh: a rewriter instead of a shell

This record is the research behind [tersh](../tersh/README.md): a `sh` tool that
accepts the terse bash a model types for **reading** — `sed -n '440,520p' f`,
`cd x && grep -rn 'a\|b' src | head` — parses it, and turns it into the harness's
own tool calls (`read`, `grep`, `find`, `ls`). Nothing is executed. A sentence
outside the subset runs nothing and hands the source back for the `bash` call the
harness already asks a human to approve.

It exists because [d156](d156-shmode-a-closed-shell.md) sketched a closed shell and
found the pipeline problem, [d194](d194-codemode2-closed-tool-surface.md) built the
full reimplementation alternative, and neither is the cheap version: d156 needs an
emulator, d194 needs 44 command contracts. The cheap version is to reimplement
**no** command and instead decide which existing tool call a familiar sentence
means. That is weaker by construction — fewer sentences, less power — and the
claim it has to defend is correspondingly small enough to measure.

## Problem

A model drives a harness through a small tool set (read, grep, find, ls, bash,
write, edit) and still writes `sed -n '1,200p' f`, `grep -rn x src | head`,
`cat f | head -80`, and `cd src && ls` — sentences it was trained on, in the one
language whose surface is open. Every such sentence either costs an approval
round trip on `bash`, or teaches the model that the tool vocabulary is a tax it
can avoid.

Two shapes of answer exist. Reimplement the commands so the shell is harmless
(d194), or run the real shell and pretend it is confined (the bash arm of d153).
Both are expensive in a currency the repository does not have here: contract
surface, or safety.

The question this record answers: **how much of that terse bash is addressable
with the tools the harness already has, and what does the rewrite have to prove
when it is?**

## Status

Draft spike. The translator, the pi entry, the CLI and the corpus exist and pass
(19 tests). The entry types the pi host structurally instead of importing it, so
the folder runs with no install; no harness deployment loads it yet. The open
items are in the README, and the biggest one is the corpus against the live tools
rather than against the reference tools the tests carry.

## The thesis: weakness is the proof strategy

Every rewrite claim is of the form "the tool call prints what the command
prints". That claim has a cost proportional to the number of forms accepted and
to the number of places the tool's behaviour can differ from the command's. So
the design spends its effort on **shrinking the accepted set until each form can
be checked**, not on covering more bash:

- the grammar is closed and small enough to read in one sitting, so an unknown
  token is a refusal at its position rather than a node nobody audited;
- each accepted form maps to **one** tool call, so there is no composition to
  reason about;
- each command row carries the delta it admits, and the test corpus measures the
  deltas it can (the trailing newline, the match set, the entry set, the file
  set);
- the read window is computed by **the tool that holds the file**, not by
  filtering the tool's output. This is d156's pipeline finding used as a design
  constraint: a second stage cannot ask an earlier stage for a different slice,
  so the only exact pipeline is the one that collapses into the first stage.

The result is that approximately half the sentences in the request convert, and
the other half are refused with a reason. That ratio is the finding, not the
failure: with read/grep/find/ls as the target, the convertible bash is
**addressing and slicing**, and essentially every _computation_ (awk, sed
substitution, jq, python, wc) has no target at all.

## What is parsed

The accepted grammar, in full:

```text
program   = line { (NEWLINE | "&&" | ";") line }
line      = "cd" WORD | pipeline
pipeline  = stage [ "|" headstage ]
stage     = command WORD* [ "2>/dev/null" ]
```

with words built from an allowlist of characters plus single and double quotes,
and every other character refused at its position (`$, backtick, unquoted
backslash, unquoted globs, `~`, `< >`, `( ) { }`, `#`, a lone `;`). A quoted newline
is refused, and inside double quotes the escapes bash still interprets are
refused rather than resolved — so a word's text is exactly the argv bash would
pass, which is what makes the pattern rewrite below sound.

The lexer and parser are hand-written (about 320 lines including the diagnostics). A general
bash parser was rejected because it inverts the proof: it accepts more than the
subset, and safety then rests on a filter over someone else's node shapes rather
than on a grammar whose accepted set _is_ the claim. It would also be a new
unvetted dependency for a unit whose whole value is that its surface is small.

`bash -n` is the external check on the grammar, and the suite asserts both
directions: every accepted corpus source is valid bash, and so is every
policy-refused source — a refusal is a choice, not a syntax error wearing a
policy's clothes.

## The mapping and its deltas

The table lives in `tersh.mjs` as `SUBSET` (source, not generated), the planner
is code, and the suite fails when a row and a branch disagree. The arithmetic
that is not a rename:

| sentence                     | tool call                                                          |
| ---------------------------- | ------------------------------------------------------------------ |
| `sed -n '440,520p' f`        | `read {path: f, offset: 440, limit: 81}`                           |
| `sed -n 'Np' f`              | `read {offset: N, limit: 1}`                                       |
| `sed -n 'A,$p' f`            | `read {offset: A}`                                                 |
| `head -n N f` / `head -N f`  | `read {offset: 1, limit: N}`                                       |
| `cat f \| head -N`           | `read {limit: N}` (a fold)                                         |
| `sed -n '2,6p' f \| head -2` | `read {offset: 2, limit: 2}` (an intersection)                     |
| `tail -n +N f`               | `read {offset: N}`                                                 |
| `grep ... \| head -N`        | `grep` then truncate the rendered output                           |
| `cd DIR`                     | a plan step that moves the base path; every later path is absolute |

The deltas the tools impose, each declared in the table and three of them
measured by the corpus:

- **The read cap.** A read returns at most 2000 lines / 50 KB and appends a
  continuation notice; bash keeps printing. `cat f` and `sed -n 'A,$p'` therefore
  agree only for a file that fits one read. The alternative — refusing `cat`
  because it is unbounded — would refuse the most common idiom for a limit that
  the notice makes visible.
- **The search tool's presentation.** Matches are numbered and prefixed with a
  path, long lines are shortened, .gitignore is honoured, and the default stops
  at 100 matches. The corpus compares the _records_ (path, line, text,
  match/context) rather than bytes, because the presentation is the tool's
  contract and not the command's.
- **The listing's extras.** The ls tool shows dotfiles without `-a`, sorts, and
  marks directories with a trailing slash, so `ls` and `ls -a` map to one call and
  the test pins the dotfile as the delta. find returns files only, so `-type d` is
  refused rather than approximated.
- **The count that is not a window.** `grep -m N` is refused: GNU grep counts
  matches **per file** and the grep tool's `limit` counts the **whole search**, so
  the flag means two different things. The corpus found this with a red test; the
  record did not predict it.

Two refusals carry the thesis more than any table row. `tail -n N` cannot map
because the last N lines need the file's length, which no tool call returns —
the same finding as d156's, restated at the tool layer: a window is exact, a
suffix is not. And `cat f | grep x` is refused even though `grep x f` is the same
sentence, because accepting the fold would add a second pipeline shape whose
cost is a composition rule; it is a row to add when the corpus shows the models
write it.

## The one place the rewrite is not a rename

`grep -rn "launchWorkload\|function main"` is the most common multi-pattern
search a model writes, and a pass-through would be silently wrong: GNU grep reads
the pattern as BRE, where `\|` is alternation, and ripgrep reads it as a literal
pipe. So the pattern is translated: an escaped BRE operator (`\|`, `\+`, `\?`,
`\(`, `\)`) is unescaped, a backslash-escaped metacharacter (identical in both
dialects) is kept, and any other escape (`\b`, `\w`, `\d`, a brace interval) is
refused rather than guessed.

This is the case that shows why the subset needs a _meaning_ check and not just a
flag check: `-n` and `-i` are renames, and this one is a semantic translation
with a dialect boundary that has to be drawn explicitly. `-F` (literal) is the
escape hatch: the pattern then needs no translation, and the refusal's hint says
so.

## The location policy

A path outside the session workdir is **still rewritten**, and the result opens
with a warning; a `cd` that leaves the workdir warns, and its calls warn again as
they resolve. Nothing refuses on location.

The reasoning is that location is the harness's policy, not the rewriter's
question. tersh's check is lexical and cannot see through a symlink, so a
refusal would be a claim about containment the unit cannot make; a warning is the
statement it can make — "the sentence named a path outside the workdir" — and the
tool that resolves the path remains the boundary. Refusing would also be the
worse failure mode: the model would move to `bash` and the operator would see a
`cat` it could have translated.

## The refusal path

`translate` returns a refusal as a value: a reason, the line and column, and a
hint. The entry turns it into an `isError` result that says nothing ran and tells
the model to call `bash` with the same source. That is the fallback the design
wants: the approval belongs to the bash call, where the human approving it sees
the sentence, and the two paths stay visible instead of one silently degrading
into the other.

The open wiring question is an interceptor: a `tool_call` handler on `bash` could
rewrite the source before the approval prompt and only prompt when the refusal
falls through. That is better UX and a worse interface — the substitution would be
invisible in the transcript — so it is recorded as an alternative, not built.

## Measurements

`tersh/tests/tersh.test.mjs` (13 tests) plus `tersh/tests/index.test.mjs`
(6 tests) run the corpus against a fixture tree, with bash as the oracle:

- 12 read-window cases: the plan's output equals the command's stdout after the
  trailing newline (a full-file window keeps it, a mid-file one does not).
- 9 grep cases: the records match `grep -Hn`; one case covers the BRE→ERE
  alternation, and `-m` is in the refusal corpus with its measured reason.
- `ls` and `find`: entry and file sets equal, with the dotfile delta named.
- 30 policy refusals with a reason, and every one of them valid bash.
- The subset table against the planners, in both directions.
- The entry: a refusal makes no tool call, a plan delegates, a failure propagates.

What is _not_ measured: the same corpus through the live pi tools. The reference
tools in `tests/harness.mjs` were written from the host's sources, and three host
behaviours are deliberately unmodelled (.gitignore, the byte caps, image reads),
so the equivalence claim is currently "the plan matches the command, and the plan
matches the tool contract as read". Running it in a session is the next
measurement, and it needs no new code.

## Alternatives rejected

- **Execute bash under a flag whitelist.** The thing this replaces. A flag filter
  cannot exclude `sed -i`, `-e`, `s///e`, `$(...)` or a glob reliably, and the
  command set is open by construction.
- **A general bash parser plus a node allowlist.** See _What is parsed_: it moves
  the proof from the grammar to a filter, and adds a dependency whose node shapes
  must be trusted.
- **Reimplement the commands (codemode2).** More capable and much more surface;
  that is the sibling study, and its 44 contracts are the price this unit refuses
  to pay.
- **Rewrite every bash call transparently in a `tool_call` handler.** Better UX,
  invisible substitution; recorded above as the wiring question.
- **Treat a refusal as a hard error.** It would strand the model on a sentence the
  operator could have approved in one turn.

## What this record does not decide

- Whether the harness should _hide_ `bash` while the subset covers a session, or
  keep both. That is a loadout question for the harness, not for the rewriter.
- The further folds (`cat f | grep x`, `grep ... | sed -n`), and the Windows half.
  Both are rows with measured corpus cases, and neither changes the shape.
- Whether the tool deserves to be an extension or a built-in. The translator is a
  pure function over a source string; only the entry is pi-specific, and a
  built-in would keep the same corpus.
- The live-tool measurement, and the host-type wiring that follows it. Both are
  open items in the README with their costs stated.
