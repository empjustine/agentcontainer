---
id: tersh
type: module-design
status: draft
title: "tersh: a sh tool that rewrites a closed subset of read-only bash idioms into the harness's own tools"
parent: architecture
depends-on: [d150, d153, d156, d176, d194]
references: [d251, d045, d113, d127, d228]
tags: ["tools", "shell", "bash", "rewriter", "pi-extension", "research", "allowlist"]
---

# tersh: a sh tool that rewrites, not executes

**tersh** is a `sh` tool that accepts the terse bash a model already types for
reading — `sed -n '440,520p' f`, `cd x && grep -rn 'a\|b' src | head` — and
turns it into the harness's own tool calls (`read`, `grep`, `find`, `ls`). It is
**not a shell**: the sentence is parsed, never executed, and the only surface it
can reach is the four tools the harness already had. A sentence outside the
subset runs nothing and hands the source back for the `bash` call the harness
already gates on operator approval.

The claim is deliberately weaker than its sibling. [codemode2](../codemode2/README.md)
reimplements 44 core tools over a runtime-owned filesystem; tersh reimplements
**no command**, and instead decides _which existing tool call a familiar sentence
means_. That is the whole trade: less expressive power, and a proof obligation
small enough to measure — every accepted sentence is valid bash, every
read-window sentence prints the lines the command prints, and every search
sentence returns the match set the command returns (measured in
`tests/tersh.test.mjs`, with the deltas below declared, not hidden).

The reasoning lives in [d251](../docs/d251-tersh-idiom-rewriter.md); this file is
the folder's front door: the decided subset, what the suite measures, how to
reproduce it, and what is still open.

## Status

Draft — a working prototype with a measured corpus, not a shipped extension. The
translator, the pi entry and the test suite exist and pass; the entry types the
host structurally rather than importing it (see [Open items](#open-items)), and
no harness deployment loads it yet.

## The layer this is, and the layer it is not

Two questions sit next to each other and tersh answers only one.

- **Surface closure** — what may _the sentence_ make the machine do? Asked of a
  cooperative model on a clean repository, the danger being a familiar idiom that
  reads as one thing and does another. tersh answers by accepting nothing that is
  not a read of a file or a directory, and by mapping each accepted form to one
  tool call it can name.
- **Containment** — what may _the code_ do to the machine. Unchanged: mounts,
  namespaces, egress and credentials stay with the workload layer
  ([d127](../docs/d127-proxy-only-container-egress.md)). tersh adds no capability,
  so it cannot weaken that layer; it also does not verify it.

Unlike codemode2 there is no deny roster here, and the difference is structural:
codemode2 had to decide what each binary may expose, so it enumerated the
living-off-the-land corpora. tersh has nothing to enumerate — a command it does
not recognise is refused by name, and the refusal is one line of a table.

## The decided subset

Seven commands, four tools, one pipe shape. `tersh.mjs`'s exported `SUBSET` is
the table of record; a test fails when a row and a planner branch disagree.

| command | accepted form                                                 | becomes | the delta it admits                                                                     |
| ------- | ------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------- |
| `cat`   | `cat FILE`                                                    | `read`  | the read tool caps one read at 2000 lines / 50 KB and appends a continuation notice     |
| `head`  | `head [-n] N FILE`, `READER \| head -N`                       | `read`  | identical for a file that fits one read; the same cap applies                           |
| `tail`  | `tail -n +N FILE`                                             | `read`  | only the `+N` form: the LAST N lines need the file's length, which no tool call returns |
| `sed`   | `sed -n 'A,Bp' FILE`, `'A,$p'`, `'Np'`                        | `read`  | a line window maps exactly; `-i` and the substitute/write commands are writes           |
| `grep`  | `grep [-n] [-i] [-F] [-r\|-R] [-C N] [--include=GLOB] P PATH` | `grep`  | numbered match lines, a 100-match default, shortened long lines, .gitignore respected   |
| `ls`    | `ls [-a] [-1] [PATH]`                                         | `ls`    | sorted entries, a trailing slash on directories, dotfiles always, a 500-entry cap       |
| `find`  | `find PATH -name GLOB [-type f]`                              | `find`  | files only, one glob, .gitignore respected, a 1000-result cap                           |

The window arithmetic is the one place tersh does real work rather than renaming
a flag: `sed -n '440,520p'` is `offset: 440, limit: 81`, `sed -n 'Np'` is
`limit: 1`, `A,$p` is an offset with no limit, and a trailing `| head -N`
**folds into the window** (`sed -n '2,6p' f | head -2` is `offset: 2, limit: 2`)
because a window and its first N lines intersect. On a search the same head
becomes a truncation of the rendered output, which is exactly what `head` does to
a stream.

## Accepted syntax, and what is refused

Accepted: one command per line or joined by `&&` or `;`; one pipe stage and only
a trailing `| head -N`; a trailing `2>/dev/null`; single and double quotes as
literal quoting; `cd DIR` to move the base path of the statements after it.

Refused, with the token position in the message: `||`, `|&`, a background `&`,
`$name` and `$(...)`, backticks, an unquoted backslash, an unquoted glob
(`* ? [ ]`) because bash would expand it and a tool call would not, `~`,
redirections other than `2>/dev/null`, subshells and groups, comments, an empty
argument, and every command that is not a row of the table. A quoted `$name` is
literal in bash, so single quotes are accepted and the refusal is only for double
quotes, where bash would expand it.

Two refusals are the study's most useful answers:

- `cat f | grep x`, `cat f | wc -l` — a second stage that is not a trailing head
  is refused rather than folded. `grep x f` is the sentence that maps; `wc -l`
  has no tool at all, because a count is not a window.
- `python3 -m json.tool f`, `jq . f`, `awk ...` — a language runtime or filter
  is exec-by-construction ([d194](../docs/d194-codemode2-closed-tool-surface.md)'s
  roster), and no harness tool runs one. They stay on the bash/approval path.

## The pattern rewrite

`grep -rn "launchWorkload\|function main"` is BRE: `\|` is alternation. The tool's
grep is ripgrep, whose regex engine reads `\|` as a literal pipe, so the pattern
is **translated, not passed through**: an escaped BRE operator (`\|`, `\+`, `\?`,
`\(`, `\)`) is unescaped, an escaped metacharacter (which means the same thing in
both dialects) is kept, and any other escape (`\b`, `\w`, `\d`, a brace
interval) is refused rather than guessed. That single rule is what makes the
common `grep 'a\|b'` idiom exact instead of subtly wrong.

## The location policy, and the approval path

A path outside the session workdir is **still rewritten**, and the result opens
with a warning line (`tersh: warning: path outside the session workdir: /etc/passwd`);
a `cd` that leaves the workdir warns too, and its calls warn again as they
resolve. The check is lexical — a symlink inside the workdir can point out of it —
so the warning is a statement about the path the sentence named, not a containment
claim. The owning decision is d251's, and it is the same beat as the harness's
path policy: warn loudly, let the tool that resolves the path be the boundary.

A refusal is an `isError` tool result that says nothing ran and tells the model to
call `bash` with the same source. That is the fallback the request named: the
operator's approval belongs to the bash call, where the human sees the sentence.

## What the suite measures

`tersh/tests/tersh.test.mjs` runs the corpus against a fixture tree with bash as
the oracle:

- **Mapping** — every accepted idiom produces exactly the planned tool call and
  arguments (a table test), and `SUBSET` and the planners agree in both
  directions.
- **Equivalence** — every read-window case compares the plan's output with the
  command's stdout, byte for byte after the trailing newline; every grep case
  compares the match and context records (path, line number, text, match/context)
  against `grep -Hn`; `find` compares file sets; `ls` compares entries and pins the
  dotfile as the declared delta.
- **Subset discipline** — every accepted source passes `bash -n`, and every
  policy-refused source passes it too, so a refusal is a choice and not a syntax
  error hiding as one.
- **Refusals** — 30 policy cases assert the reason and the position; the syntax
  cases assert a position.

Three deltas are **measured, and therefore known**, rather than asserted in prose:

- `grep -m N` is refused. GNU grep counts matches **per file** and the grep tool's
  `limit` counts the **whole search**, so the same flag means two things; the
  corpus noticed this with a red test before the record did.
- `ls` includes dotfiles without `-a`, so `ls` and `ls -a` map to the same call and
  the extra entries are the delta the test names.
- `cat`/`head`/`sed` inherit the read tool's 2000-line/50 KB cap, so a window
  larger than one read gets a continuation notice where bash would print the rest.

`tersh/tests/index.test.mjs` pins the pi entry with a fake host: the registered
tool's name, parameters and `reachesTools`, a refusal that makes **no** tool call,
the delegation and its warning prefix, the trailing-head truncation, and the
propagation of a nested tool failure.

## Reproduce

```sh
./node-run.sh --test tersh/tests/*.test.mjs          # the corpus and the entry
./node-run.sh tersh/tersh.mjs --cwd . "sed -n '1,20p' notes.txt"
./node-run.sh tersh/tersh.mjs "cat f | python3 -m json.tool"   # exit 1, a refusal
```

The CLI prints the translation as JSON and exits 0 on a plan, 1 on a refusal, 64
on usage. `--workdir DIR` sets the warning boundary when it is not `--cwd`.

## The artifacts

| file                   | what it is                                                           | who owns the words |
| ---------------------- | -------------------------------------------------------------------- | ------------------ |
| `tersh.mjs`            | the lexer, the parser, the planner, `runPlan`, and the CLI           | this file          |
| `index.mjs`            | the pi entry: one `sh` tool, the refusal path, the delegation        | this file          |
| `package.json`         | the pi package manifest (`pi.extensions: ["./index.mjs"]`)           | this file          |
| `tests/tersh.test.mjs` | the mapping table and the differential corpus                        | this file          |
| `tests/index.test.mjs` | the entry's contracts, against a fake pi                             | this file          |
| `tests/harness.mjs`    | the four tool contracts over a fixture tree, plus bash as the oracle | this file          |
| `GOTCHAS.md`           | the traps that outlive a design change, and a rejected direction     | `GOTCHAS.md`       |

## Open items

1. **The host types are structural.** `index.mjs` declares the three host shapes
   it uses instead of importing `@earendil-works/pi-coding-agent`, so the folder
   works with no install. A shipped unit takes the devDependency and the real
   types, the way every `pi-*` folder does (d107). That is the first change when
   this stops being a spike.
2. **The corpus has not run against the live tools.** The reference tools in
   `tests/harness.mjs` were written from the host's sources, and three host
   behaviours are deliberately not modelled: .gitignore, the byte caps, and image
   reads. Running the same corpus through `ctx.executeTool` is the measurement
   that closes the gap, and it needs a harness session.
3. **The approval fallback is a message, not a re-dispatch.** A refusal returns
   the source and tells the model to call bash. From inside a tool, pi cannot
   start the operator's approval for another call, so the round trip through the
   model is the design until the harness grows a refusal hook.
4. **`sed` and `head` fold, but a reader pipeline does not.** `cat f | grep x` and
   `grep x f | sed -n '1,5p'` are exact folds with no new tool; the subset refuses
   them to stay at one shape. Each is a row to add when the corpus says the
   models write it.
5. **No Windows half.** The tool calls are the harness's, so `findstr`, `dir` and
   `type` would map the same way, but nothing here has measured them.

## Folder rules

- One copy unit (d113): no `lib/`, and `tests/` reads only this folder. The host
  package is a peer, not a dependency, and bash is a test oracle, not a runtime
  path.
- `tersh.mjs` is the only implementation of the subset; `SUBSET` inside it is the
  decision and the test pins it against the planners. Do not add a command to the
  table without a planner branch and a corpus case.
- The entry types the host structurally on purpose (see Open items). Do not copy
  the ignore into another unit: a shipped `pi-*` extension carries the real types.
