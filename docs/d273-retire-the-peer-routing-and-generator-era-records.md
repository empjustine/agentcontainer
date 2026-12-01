---
id: d273
type: architecture-design
status: active
title: "d273 — retire the peer-routing and generator-era records: the edge is the tunnel, the catalog is fetched per run, and no unit ships a generated artifact"
parent: architecture
depends-on: [d108, d113, d191, d189, d232, d169]
references: [d033, d071, d074, d188, d227, d236, d239]
tags: [verification, decision-log, peer-routing, generators, catalog, archive]
---

# d273 — retire the peer-routing and generator-era records

This record reports a verification pass over the records that still describe the
peer-routing edge, the shared `lib/` and the generated-artifact pipeline, and
retires the ones whose mechanism has left the tree. It changes no runtime
behaviour and rewrites no older body: each retired record keeps its id, its
number and its prose, gains a Status line naming this record, and moves to
`docs/archive/` under d232's rule. The surviving law is restated here once, so a
reader who meets `PEER_BASE_URLS`, `llm-reverse-proxy.json`, `generate.sh` or a
committed `models.json` in an older record can settle the present from this page
instead of following that id for history. It is not a provider-contract record:
where a question is "what does a provider row look like", d232 already owns the
answer.

## Status

Verification complete. Twelve records move to `deprecated` and into
`docs/archive/`, and eighteen more that were already `deprecated` but still sat
on the `docs/` root finally move there too — d232 decided that deprecation moves
the file, and the archive index had been promising it since. One record's stale
"implementing change is pending" line is corrected in place, and the living
documents that still stated the retired shape (`docs/requirements.md`,
`docs/architecture.md`, `docs/environments-and-variants.md`, `README.md`'s `pi-*`
layout block) are corrected in the same pass.

The signal was the same as d232's and it found the same genre of rot: a record
whose every named file is gone, still marked `active` because nobody re-read it
after the mechanism left. The most cited of them were promoted to `active` by
the generator-era passes themselves, which is why the count of cites in a body
says nothing about whether the body is still true.

## Verification scope

| record | finding                                                                                                                                                                              | verdict                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| d114   | The fetch chain "direct → relay → stale copy". The relay chain left with d027/d063, no catalog is committed, and a run without one aborts (`coding-agent/refresh-models-dev.mjs`).   | Deprecate; d191 owns the fetch.               |
| d025   | Shared model-data tables in a repo-root `lib/`. No root `lib/` exists (d113); the tables are per-unit and d254 folded the GGUF one into `llm-local-inference/07-model-entries.json`. | Deprecate; d113 and d254.                     |
| d038   | `llm-reverse-proxy` routes a union of three catalog sources. The unit is estige and the routing table is deleted (d108).                                                             | Deprecate; d108.                              |
| d034   | Parallel peer probing and `PEER_BASE_URLS` multi-hop chains. No code reads the variable; a probe asks the canonical upstream once.                                                   | Deprecate; d033's reachability rule, d191.    |
| d027   | Path-prefix peer routing in `llm-reverse-proxy`. The unit is estige, the routing table and allowlist left with d108.                                                                 | Deprecate; d108.                              |
| d022   | The cline-pass generator's direct-first/peer cascade. The generator is gone; the lineup is the vendor's published table (d189).                                                      | Deprecate; d189, d232.                        |
| d035   | A dynamic default-model picker (`generate-default-model.mjs`). No such file; d036 owns the selection mechanism.                                                                      | Deprecate; d036.                              |
| d030   | A flow audit of `coding-agent/run.sh`, `generate.sh` and `lib/workload-runtime.sh`. None exists; the entry points are per unit and `run.mjs`.                                        | Deprecate; d113, d227.                        |
| d031   | A flow audit of the `llm-reverse-proxy` unit. The unit is estige, build and run are Go subcommands, the router is gone.                                                              | Deprecate; d108, d236.                        |
| d021   | An unreadable catalog must skip providers rather than abort the layer. The code does the opposite on purpose: a run with no catalog aborts.                                          | Deprecate; d191.                              |
| d028   | Extensions versus generated config, left as an open question. Answered: the family is extension-first (d100, d235, d239).                                                            | Deprecate; d100, d235, d239.                  |
| d079   | Proxy-first harness transport with git-sourced catalogs. The transport is the environment proxy (d074); the catalog is fetched per run.                                              | Deprecate; d074, d191.                        |
| d104   | Its Status says the implementing change is pending. It shipped as v5's admission layer, and d236 skipped only the mixed-generation handling.                                         | Correct the Status line in place; stays live. |

Kept after verification, because each one's law still holds even where its file
names moved on: d033 (reachability decides a lineup), d071 (peer vocabulary
retired), d188 (the tunnel contract), d227 (the launcher gates no config),
d232 (the provider and entrypoint contract), d236 and d169 (the v5 channel).

## Decision

### Egress is the tunnel, and no URL is rewritten

The edge serves `/vpn` and nothing else: every non-tunnel path answers the
funnel's plain 404 (d108, d188). A provider is reached at its canonical upstream
through the environment's own proxy handling — `NODE_USE_ENV_PROXY=1` plus
`HTTP(S)_PROXY` from `./node-run.sh` and the image (d074) — so the generators
carry no route substitution, no peer cascade, no `PEER_BASE_URLS` chain and no
install-time rewrite. A generated artifact holds the upstream URL it will use;
the host's proxy env decides where that request actually goes.

### The catalog is fetched per run

A run fetches `models.dev` into its own output directory and deletes it with the
run (d191). There is no committed catalog, no fact cache and no stale copy to
fall back to: the out path is required, and a run whose catalog cannot be read
aborts instead of publishing layers that claim prices it never saw. The
candidate chain that tries an operator's relay then the canonical upstream is
`coding-agent/route-probe.mjs`'s, and "reachable ≠ authenticated" — a 401/403 is
a usable path, not a failure — is d033's rule, still in force.

### A folder is the copy unit

Every unit owns its generator, builder, `lib/` copy and tests (d113), and the
entry points are per unit: `<unit>/build.mjs` and `<unit>/generate.mjs`, with the
interpreter and npm trampolines the only shared shell at the root (d138). The
`pi-*` family is the exception that proves the rule: each package is an
extension whose catalog comes from pi itself or from the vendor at request time,
so its `generate` script is a stub that states there is nothing to generate, and
no `models.json` is committed or emitted (d190, d191).

### Cline-pass is the vendor's published table

The cline-pass lineup is the published docs table, priced by `models.dev`, with
a single guard on the billing prefix (d189). There is no per-provider
reachability cascade deciding it, and no generator rewrites its base URL.

### A record's own Status line is part of the record

A record whose body opens with "the implementing change is pending" is making a
claim about the present, and the present moves. d104's admission credential
ships — as v5's admission layer, with d236's settled corrections — so its
Status line is the one thing in the body this pass edits: mechanical accuracy,
the class d072 permits, rather than a rewrite of what it decided.

## Consequences

- A search for a retired id still finds its body, now under `docs/archive/`, with
  d273 in its Status line. Every graph edge survives, because ids do not change.
- Path links from living documents and from records are retargeted to the
  archive; links inside an archived body are retargeted too, so navigation
  resolves from where the file now sits (d272's link gate refuses a 404 link
  whatever a record's date).
- Code comments that name a retired id stay accurate as history. A new comment
  that states current behaviour names the surviving owner above.
- The deprecation adds no code, configuration or generated artifact. The living
  documents corrected in the same pass state what the tree does, not what these
  records hoped it would do.

## Alternatives rejected

- **Leaving the records `active` with a note that they no longer apply.** That is
  how the generator-era set accumulated its edits: a reader still had to
  reconstruct the present from an archaeology of its past.
- **Rewriting their bodies into current prose.** d072 keeps the log as curated
  history; the present law lives in a new record and in the module docs, not in a
  retrofitted decision.
- **Deleting them.** Their reasoning is why the current shape was chosen — the
  peer cascade and the catalog fallbacks were real options with real costs, and
  the tunnel-only edge is cheaper to defend when those costs are still readable.
- **Deprecating d104 with the rest.** It is cited by the live admission path, and
  its own body says the opposite of its frontmatter: the honest fix is a
  corrected Status line, not a retirement of the credential that ships.
