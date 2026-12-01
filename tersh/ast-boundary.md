---
id: tersh-ast-boundary
type: submodule-design
status: draft
title: "tersh's AST boundary: the nine node families the safety claim needs, read against four harness classifiers"
parent: tersh
depends-on: [d251, d194]
references: [codemode2, d150, d153]
tags: ["shell", "parser", "ast", "classifiers", "security", "research"]
---

# tersh's AST boundary

tersh parses a sentence and never executes it: seven commands, four tool calls,
one pipe shape, and a refusal with a token position for everything else. This
note answers the question the parser raises — **which parts of the shell grammar
must that parse cover, and can the answer be deterministic?** — using four
harnesses' command-danger classifiers as evidence rather than as inspiration.

## The question, and what is not the question

Classifying a command as dangerous is an **open** vocabulary: any program can
destroy something, the list of them rots, and the answer is a judgement. tersh's
job is a **closed** one: is this sentence one of seven read idioms, and if not,
which token made it something else. So the classifiers below are not a design to
copy — they are a measurement of where a classifier's view and the shell's actual
behaviour diverge, and only the divergences matter here.

The test for inclusion is one sentence: **a node is load-bearing when it changes
which program runs, or which bytes reach that program's argv.** Nothing else
earns a parse branch.

## What four harnesses do

| harness      | mechanism                                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code  | Prefix match on the command string (`Bash(git log:*)`), ordered deny → ask → allow. No AST.                                                                                                                                                               |
| OpenAI Codex | Starlark `prefix_rule(pattern=[...], decision=allow\|prompt\|forbidden)` matched over ordered tokens, plus `host_executable(name, paths)` binding a name to specific binaries; a `bash -lc "…"` wrapper is lowered into segments before the rules see it. |
| mistral-vibe | tree-sitter-bash. `analyze_shell_command` returns the command identity, one approval reason per offending **node type**, and an `invalidates_scope` flag.                                                                                                 |
| Gemini CLI   | `web-tree-sitter` + `tree-sitter-bash` (WASM) with a query; recurses into `command_substitution` and `subshell`, strips shell wrappers, and fails safe when the parse fails.                                                                              |

Three of the four ended up on a bash grammar, and the two that did not are where
the bypass histories live: Claude Code's prefix rules were reported to allow
`safe-cmd && other-cmd` under `Bash(safe-cmd:*)`, and its docs now claim
operator-awareness for `&&` — a claim a prefix match cannot generalise to `;`,
`|`, `||` or a substitution. Codex keeps string-level rules but pays for it with
a lowering step and a curated safe-command fast path beside the policy.

mistral-vibe's file is the most useful because its failure modes are named. It
fails closed on a parse error, on `\` followed by a newline (POSIX removes the
pair before tokenizing while the grammar does not, so policy and shell can see
different commands), on heredoc bodies (the body is the program a `python <<EOF`
runs), on redirect targets, on `variable_assignment` prefixes (`HOME=/x git
status` grants any environment, including one whose gitconfig redirects what git
runs), on ANSI-C strings, on brace expansion inside a `concatenation`, and on
Zsh-sensitive words (`=cmd`, `~user`, `***`) that the bash grammar treats as
literals. Its `_unquoted_word` helper exists for one question only: whether a
`$`, glob or backslash is **live** — because `'$x'`, `"$x"` and `$x` are three
different things and a character-level filter cannot tell them apart.

## The answer: nine node families

| node family                                             | why it is load-bearing                                               | tersh today                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------- |
| quote context (`raw_string`, `string`, unquoted `word`) | only an unquoted `$`, glob or backslash is live                      | refused by character spelling, not by context |
| `command_substitution`, `process_substitution`          | runs a second program before the first sees an argument              | refused                                       |
| parameter/`simple_expansion`                            | the argv word is decided at run time                                 | refused                                       |
| unquoted glob                                           | bash expands one word into N words; a tool call takes one            | refused                                       |
| brace expansion in a `concatenation` (`{a,b}`)          | one token becomes several before argv exists                         | **not covered**                               |
| `variable_assignment` prefix                            | the environment changes behaviour, including matching (`LC_ALL=C`)   | **not covered**                               |
| control operators (`;`, `&&`, `                         |                                                                      | `, `                                          | `, `&`) | which commands run, in what order, or after the caller returns | `;`/`&&` accepted, the rest refused |
| redirection (`file_redirect`, heredoc)                  | a write that is not in argv; a heredoc body is the program itself    | only `2>/dev/null` accepted                   |
| line continuation (`\` + newline)                       | stripped before tokenizing, so the parse can disagree with what runs | **not covered**                               |

The three unchecked rows are the research's actual contribution, and one of them
is not an addition but a **rule change**: refusal has to be decided on the node
or the quote context rather than on a character appearing in the source. Two
spellings of one node (`$x`, `"$x"`) and one spelling with two meanings (`'$x'`
versus `"$x"`) are exactly where a character filter disagrees with the shell,
and that disagreement is the whole attack surface a rewriter has.

## What the research does not license

- **Not prefix rules.** A prefix match is a string comparison, and a string
  comparison loses to `;`. Claude Code's chaining report is that lesson in public.
- **Not a heuristic dangerous-command list as the gate.** It is an open
  vocabulary that rots, and tersh's claim is closed. A list may sit beside a
  test; it may not be the decision.
- **Not an arity table.** mistral-vibe needs a table of how many tokens a
  command's identity covers only because it _grants_ `git status *` — it must
  bound a wildcard's reach, which is why `sudo $CMD` gets the special case. tersh
  writes no wildcard: it requires an exact argv, so the question never arises.
- **Not "fail closed on a parse error" as the whole insurance.** tree-sitter can
  parse successfully and still disagree with bash, which is why mistral-vibe
  carries a second list of unfaithful parse nodes on top of `has_error`. tersh's
  equivalent is its differential corpus: every accepted source must be valid bash
  and print what the command prints. That corpus is the reason a real bash parser
  has not been needed, and the reason the three new rows enter as refusals rather
  than as accepted forms.

## Determinism

Every rule above is a node type or a quote context: a parser either produces it
or does not. There is no score, no threshold, no model — and, decisive for the
claim, an **unknown node type is a refusal with its position**, so the closed set
stays closed as the grammar grows. The only lookup table the design admits is a
`SUBSET` row, and a test already fails when a row and a planner branch disagree.

## Consequences for the corpus

The three additions are refusal cases first: an environment assignment
(`LC_ALL=C grep …`), a brace expansion, and a line continuation. Adding them to
the refusal table costs one row each and no planner branch, and each carries a
position and a reason, so the existing "every refusal passes `bash -n`" assertion
keeps proving that a refusal is a choice rather than a syntax error hiding as
one.
