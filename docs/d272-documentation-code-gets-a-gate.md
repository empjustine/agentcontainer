---
id: d272
type: architecture-design
status: active
title: "d272 — the code inside documents gets a gate"
parent: architecture
depends-on: [d042, d140]
references: [writing-style, spec-graph-standard, d107]
tags: ["docs", "gates", "tooling", "markdown", "lint"]
---

# d272 — the code inside documents gets a gate

A document's prose has had a contract and a gate since d142: `oxfmt` decides its
shape and `docs/spec-graph-standard.md` states the invariants
`docs/spec-check.mjs` enforces. The code a document carries had neither. A fence
could claim `json` and hold a transcript; a `./build.sh` could name a script that
became `build.mjs` two refactors ago; a link could point at a record that moved
up a directory. Nothing read any of it, so it drifted in silence until a reader
followed it.

## Problem

Measured over every tracked Markdown file outside the vendored `docs/docs/`:

| what                                         | checked | failing |
| -------------------------------------------- | ------- | ------- |
| fenced blocks in nine declared languages     | 404     | 20      |
| relative Markdown links                      | 776     | 15      |
| `./` / `../` paths in code, living documents | 451     | 20      |

The failures were not style differences. A python line sat under a `bash` tag; an
object literal with `…` elisions claimed `js`; `datalakehouse/firefox-extension`
linked `../docs/d204-…` — one directory short of the file it meant;
`./estige/build.sh` survived a rename to `build.mjs` in three places; the
archive's `[d077](d077-…)` links had been left behind when the log moved up a
directory.

Each is decidable by a machine, offline, in a few seconds — which is the whole
argument for a gate rather than a habit.

## Decision

**`docs/code-check.mjs` decides the code half of `docs/writing-style.md`, and
`./lint.sh` gates on it.** Four finding codes, printed `path:line: [code]
sentence`, exit 0 clean / 1 findings / 2 cannot read the tree — the shape d140
established for the spec-graph gate, so a reader who can read one gate can read
both:

| code             | rule                                                                                |
| ---------------- | ----------------------------------------------------------------------------------- |
| `fence-language` | a fence tag outside the gate's vocabulary — a fragment is `text`, not a false claim |
| `fence-syntax`   | a block tagged with a parsed language must parse                                    |
| `path-missing`   | a `./`/`../` path in code must resolve                                              |
| `link-missing`   | a relative link target must exist                                                   |

Four properties make it the right shape rather than a nicer grep:

- **The tag is a claim, so the vocabulary is closed.** `sh`/`bash`/`shell`,
  `py`/`python`, `js`/`javascript`/`mjs` and `json` are parsed; `jsonc`, the
  compiled languages and the prose-in-a-fence tags are known and unparsed, each
  for a stated reason; anything else is a finding. Learning a language is one
  table row plus its parser, which is the only way to keep a gate's meaning from
  arriving by accident.
- **A `./` prefix means "relative to this document, in this repository".** The
  gate resolves it against the document's folder and then the repo root. That
  sentence is what lets a cross-repo path be written honestly — it loses the
  prefix — and it is why the gate needs no per-file allowlist.
- **Records narrate, living documents claim.** The decision log and the archive
  are exempt from `path-missing`, and so is any document whose `status` is `done`
  or `deprecated`: a finished document measured a tree at one moment. Neither is
  exempt from `link-missing`, because navigation that 404s is broken on the day
  it is read.
- **The tree is one of the gate's own test cases.** `docs/tests/code-check.test.mjs`
  pins a fixture per code, both exemptions, the two masking traps (a `](…)`
  inside a code span is not a link; a fence inside a longer fence is body) and
  the CLI's exit statuses, then asserts the committed tree is clean.

The change landed green: all 55 findings were fixed at their sites in the same
commit, because a leg that lands red is wallpaper — the argument that took
`oxfmt` from advisory to gating, and d107's posture for every JS gate since.

## Consequences

- A reader who follows a document's code lands on something that exists, and a
  rename that misses a document is caught by the next `./lint.sh` instead of by
  a reader.
- A fragment now says `text`. That costs syntax highlighting on 16 blocks, which
  is the honest price of a tag that means something.
- The gate reads Markdown, not prose: a `./` path in a sentence stays a word, and
  a documented command that fails on a live host stays out of reach (the sweep
  stays offline by contract, `docs/freshness.sh`'s reason in reverse).
- A new tag, a new parser or a new exemption is a one-line edit in the gate,
  reviewed like any other rule change — the vocabulary cannot grow silently.

## Alternatives rejected

- **An advisory leg first.** Measured: 55 findings, every one fixable at its
  site. `./lint.sh` carries one advisory stage (shfmt) that earns its place as a
  deliberate format-drift report; a second advisory would be a list nobody reads.
- **Extending `docs/spec-check.mjs`.** Its contract is the spec-graph standard
  and its codes are that standard's table; documentation code is a different
  contract with a different owning document. Two walkers over one tree cost
  milliseconds and keep each gate answerable on its own.
- **An allowlist of paths that "legitimately" do not resolve.** Every entry would
  need a reason that the next reader must trust. The `./`-is-a-claim sentence and
  the gitignore rule covered all but four sites, and those four were claims the
  document should not have made.
- **Executing the snippets.** The interesting failure — a documented command that
  no longer works — needs a host, a network and side effects, and would make the
  lint sweep depend on the machine it runs on.

## Deferred

- **shellcheck and ruff over doc blocks.** They would add a style surface with
  its own sweep; syntax is the half that rots silently.
- **`console` transcripts**, parsed by stripping `$ ` prompts, and **JSONC**,
  which needs a parser dependency this repo does not carry.
- **The prose legs** `docs/writing-style.md` holds in its deferred section. They
  wait on their own sweeps, and this gate does not move them closer: it reads
  code, and the prose rules are about sentences.

## Verification record

- `./node-run.sh docs/code-check.mjs .` reports the findings the sweep fixed
  and `clean` afterwards; the finding list is reproducible against the
  pre-change tree by checking out its parent commit.
- `./node-run.sh --test docs/tests/code-check.test.mjs` passes 20 cases, one per
  code plus the exemptions, the masking traps and the CLI exit statuses.
- `./check-types.sh` is green: the gate is a JSDoc-typed `.mjs` in the tsc
  program like every other script here.
- The vendored `docs/docs/` and the generated `model-cards/` were excluded before
  the numbers above were taken: 735 of the 793 broken relative links in the tree
  are the vendored guides' own, which is why an exemption for foreign text was
  the first rule written.
