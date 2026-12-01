---
id: pi-tmux
type: module-design
status: draft
title: "pi-tmux — driving a program in a pane: which four verbs a tmux tool earns, and what stays a bash call"
parent: architecture
references: [d096, d139, d150, d244]
tags: ["pi", "extensions", "tmux", "tools", "shell", "assessment"]
---

# pi-tmux — driving a program in a pane

**pi-tmux** is a proposed pi package: four tools that start, feed, read and
await a program running in a tmux pane, reachable from `codemode` scripts and
never declared to the model. Everything else tmux can do stays a `bash` call.
This file is the folder's front door and its only artifact: the surface, the
measured tmux behaviour that surface depends on, how the binary arrives, and
what is still open.

The claim is narrower than "wrap tmux". A tmux session buys a program a
**persistent pty and a scrollback buffer that outlive the tool call, the agent
turn and the pi process** — the one thing `bash` cannot give a codemode script,
because the sandbox has no timers and a call still running when the script ends
is cancelled. The tools exist to make that property usable, not to re-spell the
seven commands a tmux cheat sheet already lists.

## Status

Draft — an assessment with a measured base, no code. Every tmux behaviour below
was measured on **tmux 3.8**, installed through mise's aqua backend. Every pi
statement comes from the installed `@earendil-works/pi-coding-agent` 1.5.2
docs. Nothing here is loaded by a harness.

## Why a tool, and which one

A shell line loses nothing when its argv is fixed and its result is text to
eyeball. It loses something in three cases: the argument is **arbitrary text**,
the result must be **data a script branches on**, or the step is **compound and
must undo itself on failure**. That test is [codemode2](../codemode2/README.md)'s
[What earns a tool](../codemode2/README.md#what-earns-a-tool), and it is what
splits the surface below. The complementary rule matters as much: a tool earns
its place by being **narrower** than the shell it replaces, so an interpreter
wrapper (`node --eval`, `python -c`) is excluded by construction rather than by
taste.

## The surface: four verbs

| tool         | the calls it composes                                                                                     | what it narrows                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tmux_spawn` | `new-session -d`, `set-option remain-on-exit`, `set-option history-limit`, `set-hook pane-died`, geometry | five commands and tmux's own `;`-escaping, undone as a unit when one fails; refuses an existing name so a retry after a cancelled call attaches instead of double-starting                                                               |
| `tmux_send`  | `send-keys -l`, `send-keys <key>`, `load-buffer`/`paste-buffer -p`                                        | arbitrary text as JSON, through `execFile` with no shell — no quoting step to get wrong, one Enter rather than one per line                                                                                                              |
| `tmux_read`  | `capture-pane -p -J -S -N`, `display -p '#{pane_dead} …'`                                                 | three calls and their combination become `{lines, dead, exit_code, command, cwd, cursor}`; called without a session it lists the sessions that way                                                                                       |
| `tmux_wait`  | `wait-for <channel>`, or a `pane_dead` poll                                                               | a deadline that returns `{state: "exited" \| "timeout" \| "gone"}`, or `{state: "running", handle}` when the deadline loses the race with the tool's abort signal, instead of exit codes 0/124/1 plus a second call to learn the verdict |

`tmux_send` covers fixed key sequences (`C-c`, `Escape`) as well as text. A bare
key has no quoting hazard, so `bash` handles it fine; the reason both live in
one verb is that two mental models for one session is the larger cost.

## What stays a bash call

Every line below has a fixed argv and a text result: no quoting hazard, nothing
to undo, nothing to branch on.

```sh
tmux list-panes -a -F '#{session_name}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_current_path}'
tmux has-session -t =build
tmux kill-session -t =build
tmux set-option -t =build remain-on-exit off
tmux pipe-pane -O -t =build 'cat >> /tmp/build.log'
```

`pipe-pane` sits here rather than inside `tmux_spawn` because it answers a
`history-limit` that turned out too small, and a spawn that tees every session
pays for a file nobody reads. `history-limit` itself is set at spawn: the
default is 2000 lines, and a long job's head is otherwise gone.

## Not exposed at all

`run-shell`, `source-file`, `bind-key`, `if-shell`, control mode (`-CC`) and
`attach` are the verbs that make tmux a shell rather than a pane driver — the
family [codemode2](../codemode2/README.md)'s surface excluded when it dropped
multiplexers. They stay hand-written `bash` so the model can still reach them
deliberately, with the intent legible in the transcript.

## Exposure

The tools register with `exposure: "codemode"`: callable from every script
whenever registered, listed in the `codemode` description, never declared to the
model. `deferred` is the stricter variant (not listed either, reachable through
`tool_search`), and `hidden` withdraws a registration.

Three consequences:

- The container already sets `codemode.mode: "only"`, so every tool is
  script-only there anyway and this choice costs nothing.
- ThinkRail loads no code-mode runtime and rewrites the `codemode` value to
  `deferred` ([d150](../docs/d150-codemode-and-base-tooling.md)), so the verbs
  arrive there through `tool_search` rather than the description.
- `promptGuidelines` travel into the `codemode` description with the tool, which
  makes that field the home of the bash-half conventions above (`-t =name`, the
  `list-panes` format, `pipe-pane` as the history answer).

## The measured tmux behaviour

Eleven facts the surface is built on, each run against tmux 3.8.

| behaviour                         | measurement                                                                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| exit status of a finished program | a session created as `new-session -d -s s 'cmd'` with `remain-on-exit on` reports `#{pane_dead}=1` and `#{pane_dead_status}=7`; the dead pane's output is still capturable |
| the same, typed into a shell      | sending `cmd` with `send-keys` leaves the shell as the pane's program: `pane_dead` stays 0 and no status is ever recorded                                                  |
| signal before any waiter          | `wait-for -S ch` with no waiter is **remembered**; a later `wait-for ch` returns at once                                                                                   |
| signal twice                      | a second `-S` on an already-woken channel removes it, so the next `wait-for ch` blocks forever — channels must be per job, never per session                               |
| waiting needs a client            | `wait-for` without `-S` errors with `not able to wait` where no client exists; `-S` needs no client, so a server-side hook can signal                                      |
| per-session death hook            | `set-hook -t s pane-died 'wait-for -S ch'` fires on a **detached** session and woke an outside waiter in 500 ms                                                            |
| signaling from inside the pane    | `sh -c 'job; tmux wait-for -S ch'` inside the pane woke an outside waiter in 400 ms — the cheat-sheet pattern works                                                        |
| waiter and server death           | a blocked waiter exits 1 when the server dies, so a timeout may kill the client without leaving server-side state                                                          |
| session name matching             | 3.8 does **not** prefix-match for `has-session` (`-t worke` and `-t work` both fail); `-t =name` stays as the exact form                                                   |
| modes need a client               | `copy-mode -t <detached session>` fails with `no current client`, so a detached pane cannot be parked in a mode that swallows keystrokes                                   |
| capture                           | `capture-pane -p -J` joins wrapped lines; `-S -N` is the relative tail; `-e` adds the escape sequences the model does not want                                             |

## The wait contract

`tmux_spawn` installs the wake as part of the session, so the model never writes
it: `remain-on-exit on`, then `set-hook -t <session> pane-died 'wait-for -S
<job-channel>'`. `tmux_wait` then blocks on `wait-for <job-channel>` and reads
the exit status from `#{pane_dead_status}` afterwards.

Two questions stay separate, which is the whole reason both mechanisms exist:
the **channel** answers _finished_, the **pane status** answers _succeeded_. A
`&&`-joined signal answers neither, because a failed job never signals and the
waiter hangs to its deadline.

The channel name is per job, because the latch is one-shot: a remembered signal
returns the next wait instantly, which is how a reused name reports a finished
job that never ran. A pane that never dies — a dev server that became ready, a
TUI program sitting at its prompt — has nothing to signal, so that case polls
`#{pane_current_command}` being back at the shell, or a pattern in the capture.

A codemode script cannot implement either form: the sandbox has no timers, and a
call still pending when the script ends is cancelled. Auto-backgrounding is
therefore not a convenience: `tmux_wait` races its deadline and the tool's abort
signal and returns `state: "running"` with a handle, and the pane lives on
because it is tmux's child, not the script's. The handle is that pane's own
identity: a later `tmux_wait` arms its deadline against the handle instead of
re-deriving the target, so an auto-backgrounded call costs one follow-up wait,
not a second spawn-and-search. Two further constraints shape the
surface — at most two codemode workers exist per pi process and a cancelled
worker holds its slot until it exits, so a blocking wait starves the pool; and
`state` must lead the result, because silent backgrounding is how an agent
reports a green test that never ran.

## How the binary arrives

tmux is **not** a `dnf` line. mise's registry maps `tmux` to
`aqua:tmux/tmux-builds` (preferred) and `asdf:mise-plugins/mise-tmux` (a source
build, which needs the C toolchain the image deliberately lacks), and the aqua
feed publishes a **static** binary:

```sh
mise registry tmux                     # aqua:tmux/tmux-builds  asdf:mise-plugins/mise-tmux
mise install aqua:tmux/tmux-builds@3.8
```

so one pin in `coding-agent/config.toml` sits beside `pi = "latest"`, the
existing `RUN mise install` fetches it, and `PATH` already carries the mise
shims for every process in the image (`ENV PATH=…/mise/shims:$PATH`) — not only
login shells. Pin the minor rather than `latest`: the tool's vocabulary is
tmux's format names, and `wait-for` grew `-E`, `-l` and `-w` only after 3.5a.
The host side has no such path: tmux is absent on a dev host by default, so the
package's test skips loudly when the binary is missing, the way
`llm-local-inference`'s card-fetch test skips without python3, rather than
adding a non-gate tool to `dev-tools.sh` ([d139](../docs/d139-dev-toolchain-bootstrap.md)).

## Cache warming is orthogonal, with one exception

Blocking does not cost cache: `cacheWarming` (`off`/`streaming`/`idle`, default
`idle`) warms during active runs, so a long blocked call is warmed like any
other. The interaction that does exist is `cache_warming_decision`, which fires
per refresh with `warmCost`, `missCost`, `continuationProbability` and pi's own
action. A tmux tool knows the one thing pi can only estimate: **when the wake
arrives**. That is worth an override in exactly one regime — a job whose
remaining time exceeds the 30-minute idle window, where thirty minutes of
refreshes end in a cold request anyway and `{action: "stop"}` is honest. The
other direction, warming once when a pane death is imminent, is the cheap one.

The refresh is also strictly cheaper than the alternative it replaces: a
`cache_warm` request carries no input or output tokens and never enters the
model's context (`usage` entry kind `cache_warm`), while a turn typed only to
keep the cache alive appends to the transcript and raises the price of every
later request. Turning warming off and hand-rolling it is the worse deal — and
in this repository it is partly forced: no `pi-*` provider declares
`promptCache`, and a model without a declared lifetime is not eligible.

## Open items

1. **No code.** The measurements are a shell transcript, not a test file. The
   first artifact is `index.mjs` (four `registerTool` calls, one namespace) plus
   `package.json`, the test suite under `tests/`, and the folder contract of
   [d096](../docs/d096-pi-synthetic-extension.md) — run with
   `../node-run.sh --test pi-tmux/tests/*.test.mjs`.
2. **Terminfo in `fedora:45` is unchecked.** A static tmux needs no shared
   libraries, but panes get `TERM=screen`, so `infocmp screen` inside the built
   image is the check that settles it.
3. **The `-E` event form is unmeasured.** 3.8 accepts
   `wait-for [-ELSUlv] [-F format] [-w waiter]`; whether `-E pane-died` with a
   `-F` filter can replace the per-session hook is open, and the hook is the
   measured path.
4. **Push is not designed.** A long-lived `wait-for` child per job could post a
   `followUp` message on pane death, which turns a 25-minute suite into a
   message instead of a poll. It needs the hook measured under load and must be
   scoped to tool-spawned sessions, or every pane death steals a turn.
5. **The truncation policy is provisional.** `history-limit` raised at spawn
   covers a long job in one session; a job that outgrows it needs `pipe-pane`,
   which the model must reach for deliberately.
