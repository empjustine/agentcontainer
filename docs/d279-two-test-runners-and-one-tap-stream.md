---
id: d279
type: architecture-design
status: active
title: "d279 — two test runners: `unit.sh` stops at the first red test, `test.sh` censuses them as one TAP stream"
parent: architecture
depends-on: [d113, d139, d245]
references: [d122, d123, d219, d294]
tags: ["tests", "gates", "entrypoints", "shell", "tap", "sweep"]
---

# d279 — two test runners, and one of them speaks TAP

## Status

Implemented and verified on this tree: `./unit.sh` → exit 0 in 29 s, `./test.sh`
→ exit 0 with `1..68` points in 1 m 22 s, and an injected failure in each runner
behaves as described below. Amended by d294 and d297: the globs match the
colocated `*_test.py`, `*.test.mjs` and `*.test.sh` names, so Python suites get one
point per file like the node ones. The Go leg's skip path is untested on this host (its
toolchain is present); the code is one `if`, and the TAP `# SKIP` form it emits is
the one observed in the failing run before the toolchain was repaired.

## Problem

`test.sh` ran every leg in a `set -eu` shell, so the first red test aborted
everything after it — the remaining shell tests, the Go suite, the sbex reactor.
Two stale tests sat in the tree and a full sweep could only ever reveal the first;
the second surfaced a sweep later, and only because the first was fixed by hand in
between. A sweep whose job is "is anything broken" answered "the first thing that
is broken", one per run.

The opposite use — the loop while working — wanted the reverse: stop at the first
failure, because the first failure is the one to read. One entry cannot be both,
and this tree had only the fail-fast shape for both jobs.

## Decision

**Two entries, two jobs, one contract each.**

- **`./unit.sh`** — the loop. The node sweep in one process, the Python test
  files, and every `*.test.sh` that needs nothing beyond the host's `sh`,
  `bash`, `python3/uv` and node; `set -eu`, so the first failure ends the run.
  29 s here.
- **`./test.sh`** — the census. Every leg, every file, no first-failure abort, one
  TAP stream on stdout, exit 1 if any point is red. 1 m 22 s here, 68 points.

**A test that needs a host capability opts out of `unit.sh` from its own header.**
The marker is a first-block comment, `# sweep-class: host`, and it is there rather
than in a list inside `unit.sh` for two reasons: a new host-dependent test needs no
edit to the runner, and the reason sits beside the test that owns it. Two files
carry it today — `sbex/run.test.sh` (JDK + maven) and
`datalakehouse/cold-export.test.sh` (a real duckdb). Both already skip loudly
when the capability is missing, so `test.sh` still reports them honestly on a host
that cannot run them.

**TAP is emitted per file, around the test, not inside it.** `test.sh` wraps each
test file: the file's exit status is one point named by its path, and a red file's
output follows as `#` diagnostics. Converting the 14 shell tests to report their
own assertions would be truer TAP and would cost every test file a rewrite to buy
attribution nobody has needed yet; the wrapper keeps the tests plain `set -eu`
scripts. Consequences of composing:

- stdout carries only TAP (`ok`/`not ok`/`#`/`1..N`); the runner's own log lines go
  to stderr, which is why `test.sh` exports `LOG_STREAM=stderr` (log.sh's
  documented case for a script whose stdout is a payload).
- each test runs in a subshell with `LOG_STREAM` unset, so the runner's stream
  choice cannot change a child's own output — `cleanup`'s tests parse the JSON
  their tool logs on stdout, and inheriting `stderr` made them red.
- a missing toolchain is a TAP skip (`ok N - estige suite # SKIP no go toolchain`)
  rather than a pass or a failure, so a reader can tell "ran and passed" from
  "could not run here".
- the plan (`1..N`) is printed last, because the point count is only known then.

## Consequences

- `set -eu` is no longer how `test.sh` finds out something is broken: `run_point`
  captures the status, so the script continues with `set -u` only. A leg that
  fails to _start_ (a bad path, a missing function) is still one red point, which
  is the right answer for a census.
- Node runs one process per test file in `test.sh` (52 of them, ~10 s of extra
  startup) and one process for the whole glob in `unit.sh`. The split is
  deliberate: the census wants failures attributed to files, the loop wants speed.
- The `# sweep-class: host` marker is a second thing a new test can declare about
  itself. It is one line, it is read by `grep`, and a test that forgets it is still
  correct — it only costs `unit.sh` the runtime of a leg that self-skips.
- `docs/d245`'s "a sweep's scope is its own folder" now binds three entries:
  `unit.sh` and `test.sh` both cd to their own folder and take no argument.

## Alternatives rejected

- **One runner with a `--fail-fast` flag.** Two behaviours in one entry means the
  flag is the contract, and a reader has to hold two meanings for one name; the
  split names the two jobs instead.
- **Aggregating inside the old structure** (a `failed=1` flag, no TAP). It fixes
  the abort and leaves every failure unattributed: the log shows a wall of output
  from several files with no machine-readable line saying which failed.
- **TAP inside every test** (each assertion its own point). The right end state if
  a consumer ever needs per-assertion attribution; today it would rewrite 14
  scripts to produce output nothing parses.
- **Keeping the fail-fast sweep and teaching CI to bisect.** A sweep that hides
  N−1 failures makes a red tree's cost proportional to how many tests are red,
  which is exactly backwards.
