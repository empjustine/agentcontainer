---
id: tersh-gotchas
type: submodule-design
status: draft
title: "tersh gotchas: the traps that outlive a design change, measured where a measurement was possible"
parent: tersh
depends-on: [d251, d194]
references: [tersh-ast-boundary, codemode2, d228]
tags: ["shell", "security", "traps", "findings", "busybox"]
---

# tersh gotchas

Each entry below is a trap that survived the argument that produced it: something
that bit, something that would have bitten, or a direction that looked
attractive and is recorded so it is not re-proposed. Nothing here is a decision —
[the README](README.md) owns the subset and [the AST boundary](ast-boundary.md)
owns the parse. This file is the evidence a later change has to keep true.

## The directory writes argv

The sharpest trap, and it is measured. In a directory that contains a file
literally named `-o`:

```sh
ls -A                  # -o  data  notes.txt
sort *                 # intent: print every file, sorted
echo $?                # 0
cat data               # aaa — aaa came from notes.txt
```

`sort *` **overwrote `data`**. The model never typed `-o`; the directory listing
did, and `sort` promoted it to a flag. No shell operator is involved, no
redirection is written, and the applet is being used exactly as documented. GNU
findutils 4.11 on the same tree:

```sh
find *                 # find: possible unquoted pattern after predicate `-delete'?
```

GNU `find` has a heuristic for this and refuses. **That guard cannot be counted
on**: it is one implementation's courtesy, `sort` has none, and busybox's `find`
is a different parser with different leniency. A surface whose safety rests on
the applet's own paranoia is version-dependent by construction.

## Binding is not the flag roster

The trap above passes a flag roster. `sort` _without_ `-o` is a read, and the
sentence used `sort` without `-o`. So the two questions are independent and both
must pass:

| gate        | question                                               | decided by                        |
| ----------- | ------------------------------------------------------ | --------------------------------- |
| **binding** | is every argv token the model's own literal text?      | the parse, per token, via quoting |
| **effect**  | can this applet with these flags write, exec, or dial? | the applet/flag roster            |

A roster-only allowlist admits the measured write. A binding-only rule admits
`find . -delete`. Any proposal that merges the two gates has reintroduced one of
these.

## Always-insecure constructs, classified by presence

An argv token whose value comes from outside the model's literal text is insecure
**by presence**, with no reasoning about what the filesystem or environment
happens to contain and no enumeration to decide:

- unquoted glob (`*`, `?`, `[ ]`), brace expansion (`{a,b}`)
- `~`, `$name`, `` `…` ``, `$( )`, `<( )`
- argv fed by `xargs` or by the applet reading a list from stdin
- any unquoted word whose value a shell would derive rather than the model write

The parse is still required — to classify these precisely and to name the repair
— but it never has to answer "would this particular expansion have been
harmless". That question is undecidable from the sentence, which is exactly why
presence is the verdict.

## Content-authored argv is a weaker cousin

`grep -f patterns`, `find -files0-from`, `sed -f script`: the _contents_ of a file
become arguments. Admissible only where the applet's grammar cannot promote that
data into an option or an exec position — a pattern slot may be filled from a
file, an argv slot may not.

## Output fidelity has its own traps

- **A typed result is not an option.** A restructured answer (`{matched, shown,
  complete}`) forces the model to model the mangling and destroys the familiarity
  that earns the surface. The result is what the command would print, and the
  only truncation allowed is the one `bash` already applies to every call.
- **Output equality can mask an argv difference.** One argument and two can print
  the same bytes. A corpus that only compares stdout will pass a lexer that splits
  wrongly, so the argv the tool derived needs its own assertion, compared against
  POSIX word splitting.
- **Line-oriented output versus newline filenames** is a fidelity delta to
  declare, not a security question: the applet's own ambiguity, inherited.

## Version drift

An applet's flags are not stable: a release can add an option that writes
(`sort -o` arrived the same way). So the binary is pinned, an unknown flag is a
refusal rather than a pass-through, and `codemode2/taxonomy.json`'s
`functions`/`class` fields are a **pointer to where to look**, not proof of
safety — the corpus lists only _unexpected_ capability, so its silence about an
applet says nothing (d194).

## A direction rejected, with its blockers

Rewriting the same intent into pi's own tools — or into a generated `codemode`
script — looks attractive and fails on specifics, recorded here so the argument is
not re-run:

- `grep`'s `limit` is a **global** match cap (default 100) while GNU `grep -m`
  counts **per file**; the tool has no `offset`, and 50 KB of bytes binds before
  the line cap. Emulating `-m N` in one call is silently lossy.
- Per-file emulation costs one nested call per file, bounded by `find`'s 1000
  results and `ls`'s 500.
- A `codemode` script cannot start another `codemode` script, so a rewriter
  cannot delegate to it.
- Completeness would have to be reconstructed by parsing tool **text**:
  `grep` declares no output schema, so a script receives a string.
- Rewriting introduces a delta per row (the README's "delta it admits" column).
  Running the same applet with the same argv leaves that column empty, which is
  the argument for executing rather than reimplementing.

## Not traps, so nobody "fixes" them

- **`bash` stays the fallback**, and the operator's approval stays there. The
  unit reduces prompts for provable reads; it does not remove the category.
- **A refusal is shell-shaped** and names the repair (`find . -name '*.txt'`
  instead of `find *`). A refusal that changes shape breaks the familiarity, and a
  silent rewrite is the mangling the fidelity rule forbids.
