---
id: d278
type: architecture-design
status: active
title: "The spec-graph standard owns this tree's contract and its gate, not the tooling's behaviour"
parent: architecture
depends-on: [d111, d140]
references: [spec-graph-standard]
tags: ["docs", "spec-graph", "ownership", "contract"]
---

# The standard owns the contract and the gate, not the tooling

`docs/spec-graph-standard.md` states the frontmatter contract this repository enforces, and
`docs/spec-check.mjs` is its mechanical half. What the base spec-graph tooling requires, writes,
indexes or reports is not this repository's contract: it is released elsewhere, on its own schedule,
and nothing here can gate it. This record settles that boundary and the task-spec lifecycle that
crossed it.

## Problem

The standard had taken on a second job — describing the tooling. It stated `spec_validate`'s three
failure classes, `spec_create`'s scaffold, that `covers` is written but never resolved, and which
trees the index does and does not walk. Three failures followed from that.

- **A claim went false unobserved.** "`spec_create` scaffolds only `id` and `type`" was a measurement
  (d140's amendment), and the installed 0.5.0 writes `title`, plus `status` and `parent` when passed.
  No gate can notice: the sentence describes code this repository does not own.
- **A timeless document carried a measurement.** d142 keeps a living doc timeless and leaves
  time-anchored claims to records. The tooling table was a measurement wearing the contract's voice.
- **The claims were load-bearing.** "Keep exactly one copy of the vendored spec" and "nothing durable
  may live in `.thinkrail/`" were justified by what the index does, so a version bump could silently
  change a rule that records had already been written against.

The task-spec lifecycle had drifted the same way. The standard said a landed task-spec is removed and
that it "disappears when the work lands". The base skill retires it with `status: done` and never
deletes it, and the host keeps every `.thinkrail/context` artifact — a landed task-spec is the
account of what the work did, and this tree's rule told an agent to destroy it.

## Decision

- **The standard states this tree's contract and the gate that enforces it.** It does not describe
  the tooling's requirements, vocabulary, index, reports or version behaviour. A rule that needs the
  tool's cooperation states the invariant — one copy, a duplicate is a duplicate — never the
  mechanism that produced it.
- **A green run of the base tool is evidence about the base tool.** The gate decides whether this
  tree's contract holds, and it is the only thing here that can fail a build.
- **A task-spec is retired, not deleted.** Landing the work sets `status: done` and leaves the file
  where it is: it is the account of the work, and the durable content has already moved into the
  owning spec.

## Consequences

- The standard loses its tooling-versus-contract table and its scaffold sentence; one paragraph
  naming the boundary replaces them, and the gate's own description carries the rest.
- "No durable node in `.thinkrail/`" gives way to the narrower true statement: the gate cannot see
  that tree, and a landed task-spec is the one durable thing it may hold.
- An agent that reads only the standard no longer learns what `spec_validate` reports. That is the
  accepted cost: this tree relies on the gate's finding codes, and the base report's three classes
  add nothing to them.
- The gate keeps skipping `.thinkrail/`, now for a reason it owns — the durable tree does not depend
  on that folder — rather than a claim about what some index resolves.

## Alternatives rejected

- **Keep the table and maintain it per tool version.** Rejected: nothing pins it, it already went
  false once, and a table of another program's vagaries in a contract is a rule nobody can enforce.
- **Delete the standard and point at the base skill.** Rejected on d111's ground: a checkout with no
  tooling and an agent with none of its skills must still know the shape a document needs.
- **Let a landed task-spec be deleted as the standard said.** Rejected: it destroys the record of the
  work, contradicts the host's rule that only the user removes artifacts, and buys nothing — the
  tools skip a `done` task-spec and the file is small.

## Verification status

- `./node-run.sh docs/spec-check.mjs` on this tree: clean.
- `./lint.sh`: green, including the `spec graph`, `documentation code` and markdown legs.
