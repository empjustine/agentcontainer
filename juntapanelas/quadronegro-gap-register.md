---
id: quadronegro-gap-register
type: module-design
status: active
title: "Quadronegro gap register: what the pool corpus is missing, leaves ambiguous, or already decides"
parent: juntapanelas
references:
  [
    key-custody,
    multi-uid-data-access,
    quadronegro-at-home-audit,
    quadronegro-at-home-design,
    quadronegro-availability-and-threats,
    workload-isolation-and-egress,
    workload-provisioning,
  ]
tags: ["research", "quadronegro", "storage", "register"]
---

# Quadronegro gap register

The pool corpus arrived as one working session's worth of proposal: the design,
audit and availability notes, decisions d261 through d263 and d266 (which dotfiles wrote as DR-054 through
DR-057; the other `DR-NNN` names it cites stay that tree's own), a declaration
and a renderer (since deleted), a lifecycle manifest and a harness. It is
coherent enough to read and incomplete enough that several decisions cannot be
taken without the owner, and the incompleteness is unevenly distributed — some
parts stop at a name, others decide more precisely than the evidence behind them
supports.

This register lists those places so they can be answered one at a time. It
decides only what the owner has answered since it was written: those entries
carry the answer and the reasoning, and the settlement is recorded in the document
that owns it. No code and no declarative manifest has been changed, and no gap is
closed by assertion — an entry is removed when its settlement lives where it
belongs (a record for a decision, the owning note for a fact). Read it before
acting on any part of the pool: it assumes the layers named under [the
framing](#framing-the-legacy-system-its-replacement-and-the-layer-nobody-built).

A path is this folder's unless it names the dotfiles tree, which kept the
allocator and its neighbours: `bin/…`, `config/upkeep/…` (the pool manifest is
deleted), `config/systemd/user/…`, `tests/upkeep-poc/…`, `deploy.sh`, a bare
`declarative-upkeep.md` or `known-issues.md`, `docs/declarative-upkeep.md`,
`docs/system.md`, `docs/execution-map.md`, `docs/research/…` and
`docs/decisions/`. A `docs/dNNN-*.md` or `docs/spec-check.mjs` path is this
tree's. The declaration, its examples, the renderer, the deploy and the Quadlet
units are deleted; a `config/…`, `deploy-system.sh` or `quadronegro-render.py`
path below is a historical reference, and the entries whose files the 2026-11-30
rulings deleted are in [the register archive](gap-register-archive.md). The paths
that exist in neither tree — `bin/workload-apply`, `config/workloads/` — are
named as absent under M4.

## Framing: the legacy system, its replacement, and the layer nobody built

Three things get confused with each other in the corpus, and most of what looks
like a contradiction is one entry answering a question about a different one.
They are worth stating once, because they decide what "fixed" can mean here:

- **The Btrfs pool is the legacy system, not the foundation.** One Btrfs
  filesystem inside three LUKS members, mounted continuously, parked by an ordered
  stop event: d263 replaces this with the byte-transparent object store
  ([juntapanelas](README.md)) and drains the current data into the
  new schema. Everything the register says about members,
  keyslots, mount options, the shutdown inhibitor, the allocator and the stop chain
  belongs to _this_ — and its answers are "how to keep it healthy while it is
  drained", not architecture the replacement inherits. A mount that fails at 3am
  is still a real failure while the data is still there.
- **The target is object storage with an S3 facade.** d263 makes juntapanelas a
  byte-transparent object store — multipathing and several disks, straight
  verified copies — with an S3 facade as the consumer interface; d264 puts the
  gocryptfs-wire crypto layer beside it rather than inside the object format, and
  POSIX metadata compatibility is intentionally discouraged. The workload side
  went the same way: the androidfied profile dropped its visible mountpoints, so
  **the pool publishes no mountpoint**, and a workload that needs a path mounts a
  front of its own (the crypto layer's FUSE view over the store).
- **The POSIX payload layer is a layer nobody has built.** Payload identities,
  `u0_a<NNN>` names, uid→subid arithmetic, payload homes and pool layouts belong
  to a compatibility layer that is unbuilt, unproposed and unpromised. They are
  in _Deferred to a compatibility layer_, kept as reference. No live entry
  depends on them.

So "fixed" means three different things: the legacy pool's gaps get answered well
enough to run it and drain it; the target's contradictions get settled in the
record that owns the decision; the deferred layer's entries get re-derived when
somebody proposes the layer, not before.

## Settled so far

Five listed entries carry an owner's answer rather than a proposal, and the
2026-11-30 rulings deleted the ones whose subject vanished:

- **The deploy, its harness and the nine Quadlet units are deleted.** The pool
  was never going to be deployed from this repository as normal Quadlet units,
  and the rootful `globalping-probe` is deployed by neither repository. Every
  entry below that cites `deploy-system.sh`, `tests/deploy-system.sh` or
  `config/quadlet/` is therefore a historical reference to a deleted file; its
  remaining substance must be re-read against the host's actual containers.
- **Parity/FEC and the effective-copy tag rule stay** in juntapanelas. The tag
  arithmetic models correlations between disks, not availability zones.
- **Garage is prior art only.** It never detects or prevents corrupted data from
  being served, so the store needs an underlayer with checksums (LUKS/Btrfs) and
  verifies object digests before replicating or repairing.
- **The gocryptfs-over-object-store placement is a hypothesis**, to be verified
  when both layers exist.

Five entries now carry an owner's answer rather than a proposal:

- **M1** — the pool is mounted continuously; maintenance is an explicit event that
  starts by stopping the writers. Recorded in
  `quadronegro-availability-and-threats.md`.
- **M2** — the unlock stays by hand because TPM sealing was judged unreliable on
  an atomic system, where the measured boot state moves under the OS's own
  updates. The TPM2 procedure is kept as a deferred option. Recorded in
  `config/README.md`.
- **M5, A9, A15** — payload names and their subid/subgid slices are derived from
  the androidfied profile work rather than kept in a ledger. Recorded in the same
  README, and **deferred with the rest of the POSIX layer**: the pool's core is
  object storage with an S3 facade (d263) and publishes no mountpoint, so the
  rule describes a layer nobody has built. It stays in _Deferred to a compatibility
  layer_ as reference, not as work.
- **O7** — the storage core is byte transparent, distributed by multipath and several disks, with crypto as a separable layer and keys as workload identity. Recorded in [d263](../docs/d263-juntapanelas-is-byte-transparent-object-storage.md) and [d264](../docs/d264-gocryptfs-wire-is-a-separable-layer.md).
- **A1** — the pool is named `quadronegro` everywhere. Recorded in
  [d260](../docs/archive/d260-pool-is-named-quadronegro.md), which was retitled on the way
  in so its title and its `## Decision` read the same token the renderer enforces.

Each stays in the list while what it leaves unowned is open, which is why two of
them read `partial` rather than settled: M1 because five code and declarative
statements still print the boot reading it retires — the deploy's header, the
deploy's printed next steps, two example units and a renderer comment — and M2
because machinery for the path nobody is taking is still there to delete. A1 is
the one that reads `resolved`: the record it named now agrees with itself.

## How to read an entry

Each entry carries four fields:

- **Where** — the files and lines that disagree or stop short.
- **What** — the gap in one sentence, then the evidence for it.
- **Settled by** — the answer that closes it, phrased as the question to answer.
- **Start** — `now` when work can begin without the answer (the answer only
  changes what the work says), or `waits on ...` naming the entry that blocks it.

Statuses: **open**, **partial**, **resolved** — the same three `known-issues.md`
uses, because this is the same kind of list for a narrower subject. A settled entry
stays in the list, as `partial`, while anything it left unowned is still open;
nothing here invents a fourth status.

#### How a citation is written

Same reason `known-issues.md` gives: _entries reference sections by name rather
than line numbers so they survive edits._ Here that is enforced rather than asked
for:

- **A note or document is cited as a link to its section**: the file's name and
  the heading are the text, and the target is that file, relative to this one,
  plus the heading slug — as in
  the dotfiles tree's `docs/declarative-upkeep.md`, “Open decisions for a future record”.
  That tree's gate resolved the fragment against the target's real headings, so a
  renamed or deleted section failed it instead of silently pointing at whatever
  moved into those lines. This tree's gate resolves ids only, so a sibling link
  here is the reader's aid rather than a check.
- **Code, config and unit files keep `path:line`**, because they have no headings
  and no other stable handle: `quadronegro-render.py:174-215`,
  `deploy-system.sh:69-71`, `config/pool.json:12` — 61 of these.
- **Frontmatter and out-of-tree files keep `path:line` too**: frontmatter has no
  heading to name, and `~/dotfiles/...` has no file this tree's gate can read.

This replaced 44 single-line citations and 11 that named several positions apiece
(28 positions between them) with 55 section links; two citations stay as line
numbers, for the two reasons above. The reason to record it here is that the drift
this removes will happen again: the pool README gained eight lines between two
commits of this same branch, and every citation past that point moved under it —
which is how three of the converted links had to be re-pointed by hand.

## Provenance

- Read: `config/{pool.json,README.md,*.example}`,
  `quadronegro-render.py`, `deploy-system.sh`,
  `config/upkeep/{quadronegro.json,jobs.json,declarative-poc.json}`,
  `config/quadlet/*`, `docs/declarative-upkeep.md`, the three
  `quadronegro-*.md` notes, the satellite notes they cite,
  d261…d263 and d266 (DR-054…DR-057 in the dotfiles tree),
  `tests/deploy-system.sh`, `tests/upkeep-poc/run.sh`.
- Read for the M5 settlement and not part of the corpus: this host's
  `/etc/subuid` (`deck:524288:65536`), `/etc/login.defs` (`SUB_UID_MIN
  524288`, `SUB_UID_MAX 600100000`, `SUB_UID_COUNT 65536`), and `userdbctl`'s
  container-user window (`524288`–`1879048191`) reported by the owner from the
  booted host — the container is a sandbox and has no `userdbctl`. Plus the
  reference the owner named (carried in the tree as the procedure),
  `~/agentcontainer/androidfied-bazzite/android-user-creation.md`
  and `~/agentcontainer/docs/d252-androidfied-bazzite.md`. Anything from there is
  cited as a reference, not as this tree's contract.
- Executed here: `node docs/spec-check.mjs` → exit 0; `quadronegro-render.py
  plan` and `render`; `tests/deploy-system.sh` → 60 checks, exit 0;
  `tests/upkeep-poc/run.sh` → 102 checks, exit 0; `shfmt -d` and `shellcheck`
  over the 25 tracked `*.sh`/`*.bash` files → no findings. `zsh -n` was not run
  (no zsh, and it does not install from mise here — see Y5).
- This host's toolchain comes from mise and uv, and none of it is selected by
  default: `python3` is absent (`uv run python` is not what the scripts call),
  `shellcheck`/`shfmt` are installed but have no version set, `cmp` from
  diffutils is absent, and zsh is unavailable. The exact recipe that made the
  runs above possible, and the reason each one failed without it, is Y3–Y5.
  Anything in this register that reads "unverified" was verified after that
  recipe was found; the two harnesses pass.
- Out of scope by the owner's instruction: the satellite notes are cited only
  where they contradict the pool corpus; their own open questions are not
  registered. `~/unraid-at-home/` was not inspected.

## Missing

Something is named and relied on, but no artifact implements it, or the shape
stops one step before an observable end state.

### M3. The five live-host questions have no owner, no step and no record · open

**Where**
[quadronegro-at-home-audit.md › Open questions for the live host](quadronegro-at-home-audit.md#open-questions-for-the-live-host)
(five questions),
[quadronegro-availability-and-threats.md › The host root volume is not the pool's problem](quadronegro-availability-and-threats.md#the-host-root-volume-is-not-the-pools-problem)
(five more),
[quadronegro-at-home-design.md › Status](quadronegro-at-home-design.md#status)
(placeholders).

**What** Ten questions for the live host are written as prose in three notes and
never reach an artifact. Two of them are load-bearing for code that exists:
whether `545db2db-…` is a fourth member (A2) and whether the host's Podman is
rootless-with-linger or rootful (A12). Answering them requires one sitting at the
machine with `cryptsetup isLuks`, `findmnt`, `loginctl show-user`, `podman info`
— none of which is scripted anywhere, and none of which is assigned to a
document or a date.

**Settled by** Each question answered in the note that asks it, with the command
that answered it; the ones that turn out to be decidable from the repository
deleted instead of carried.

**Start** `now` — one host session plus paste-back, no design dependency. This is
the cheapest entry in the register and it unblocks A2 and A12.

### M4. `bin/workload-apply` and `config/workloads/*.json` are named, absent, and unreplaced · open

**Where**
[workload-provisioning.md › Two privilege domains, one applier](../workload-manager/workload-provisioning.md#two-privilege-domains-one-applier),
[workload-provisioning.md › The declaration](../workload-manager/workload-provisioning.md#the-declaration),
[workload-provisioning.md › What has to be built, and what must not be](../workload-manager/workload-provisioning.md#what-has-to-be-built-and-what-must-not-be),
[workload-provisioning.md › Open questions](../workload-manager/workload-provisioning.md#open-questions).

**What** The provisioning note's worked example is an allocator job whose steps
are `./bin/workload-apply apply --phase system config/workloads/promnesia.json`
and the same with `--phase user`. Neither the binary nor `config/workloads/`
exists, and the note leaves the replacement shape open ("a new binary or a
`render` job field in the allocator"). Meanwhile the renderer has grown a
`users` section in `pool.json` that renders sysusers/tmpfiles from the pool
declaration — a third candidate that the note does not mention, because it
arrived after the note.

**Settled by** Which of the three is the provisioning path: a separate
`workload-apply`, a `render` step inside the allocator, or the pool declaration's
`users` list extended beyond payload identities to full workload declarations.
One of them should then be deleted.

**Start** `now` for the choice, since the renderer's `users` shape is already a
working precedent to compare against; the code waits on the choice.

### M6. Five assert kinds the notes use do not exist in the assert library · open

**Where**
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia),
`bin/upkeep_asserts.py:29-35`.

**What** The provisioning note asserts `user_exists`, `subid_present`,
`unit_active`, `port_bound_on` and `file_contains`, and says in the same
paragraph that they "are new". The library implements seven other kinds —
`path_exists`, `path_is_dir`, `path_is_mount_point`, `command_exists`,
`block_device_exists`, `credential_present`, `env_present` — and no manifest
uses the five named ones. Nothing tracks the gap: an unknown kind is a schema
error, so the note's example manifest cannot run, and the gate cannot see that
the note names kinds the library does not have (Y2).

**Settled by** For each of the five: implement it, or replace it with a
`command_exists` plus a shell step that checks it. `port_bound_on` is the one
that needs a decision rather than a rewrite, because "bound on" can mean `ss`
output, a connect attempt, or a container port mapping.

**Start** `now` — four of the five are mechanical once the choice is made.

### M7. The `.owner` marker has no producer · open

**Where**
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia).

**What** One assert reads `/var/mnt/quadronegro/workloads/promnesia/.owner` for
the uid `10204`, which presumes something writes that file when a workload's
directory is created. The tmpfiles lines in the same example create the
directory and set owner/mode but write no marker; nothing else mentions `.owner`
in the tree. The marker is the only durable statement of which uid owns a
directory on a filesystem whose own ids mean nothing after a remap.

**Settled by** Is `.owner` real (then: written by tmpfiles, by the provisioning
step, or by the first workload start) or is ownership read from the filesystem
and the assert should be `stat`-based? Writing a uid into a file inside a
directory the workload can write is itself a decision.

**Start** `now` for the decision; it is a one-line producer either way.

### M8. The workload launcher and its Landlock domain are prose only · open

**Where** [d262 › Decision](../docs/d262-every-workload-launcher-applies-a-landlock-domain.md#decision),
[workload-isolation-and-egress.md › Minimum steps to start isolating](../androidfied-bazzite/workload-isolation-and-egress.md#minimum-steps-to-start-isolating).

**What** DR-056 (now d262) records that the workload launcher applies a Landlock domain, and
the isolation note specifies per-workload uids, slices and netns. No launcher
exists, no `pool.json` user has a `landlock` field, and the pool corpus never
names the thing that starts a workload: the Quadlet units are installed by
nobody (`declarative-upkeep.md` lists "no automatic installation of the user
Quadlet units" as deliberately not done), and the manifest starts services by
`systemctl --user start syncthing.service …`. A decided record therefore
constrains a component that has not been designed.

**Settled by** Whether the launcher is a new binary, a Quadlet wrapper, or the
allocator, and whether the domain is declared per workload or derived. The
record already says the rest: d262 landed `draft` and its `## Status` reads
"proposed and not in force", so nothing is left to re-label.

**Start** `waits on M4` (same missing component) and on A12 (which manager).

### M11. No unit or timer runs the allocator, and no scope decides which manager · open

**Where** `bin/upkeep-everything-2.py:800-807`, `config/upkeep/jobs.json:1-9`,
`config/upkeep/quadronegro.json:145-171`, `config/systemd/user/tmux-upkeep.*`,
the dotfiles tree's `docs/declarative-upkeep.md`, “Open decisions for a future record”.

**What** `upkeep-everything-2.py` takes a manifest and a phase under the _user_
manager (its backends are `systemctl --user` and tmux) — and no timer, unit or
deploy step installs it, so its cadence is wherever the operator types it. The
same note lists "how a user-scoped unit can be ordered after a system mount at
all" as still open, while `config/upkeep/quadronegro.json` already does exactly
that: its `quadronegro-mount` job asserts `path_is_mount_point` on a system mount
and its `stop-writers` job calls `systemctl --user`. The pool's writers are
therefore assumed to be user units while the pool is a system mount, and the
previous session's own summary records the same item as open ("which writer
manager owns the units is the open question").

**Settled by** Which manager owns the writers (and so whether `--user` is right),
what starts the allocator and on what schedule, and whether the pool lifecycle
stays duplicated in the allocator at all (A6).

**Start** `waits on A6` and `A12`.

## Ambiguous

More than one answer is live in the tree; the owner has to pick one.

### A2. `545db2db-…` is absent from the declaration and open in nine documents · open

**Where** `config/pool.json:7`,
`README.md › The filesystem UUID`,
`config/crypttab.example:44`,
`config/quadronegro-park.service.example:93-95`,
`config/fstab.example`,
the dotfiles tree's `docs/declarative-upkeep.md`, “The quadronegro manifest”,
the dotfiles tree's `docs/declarative-upkeep.md`, “Viability assessment”,
[multi-uid-data-access.md › Open decisions](multi-uid-data-access.md#open-decisions),
[quadronegro-at-home-audit.md › Open questions for the live host](quadronegro-at-home-audit.md#open-questions-for-the-live-host),
[quadronegro-at-home-design.md › Multi-device mount sketch](quadronegro-at-home-design.md#multi-device-mount-sketch).

**What** One unchecked UUID appears in nine files, each with its own hedge: "an
unverified fourth candidate" (pool.json), "do not add a fourth candidate … until"
(README), "add the fourth candidate once the inventory question is settled"
(park example), "verify with …" (crypttab example), "including whether
`545db2db-…` is a live fourth member" (audit), "a possible fourth member"
(design), and two open-question lists that carry it as an item. No file records
what was checked or what would settle it, so every reader re-inherits the same
uncertainty, and the one-line answer would delete seven of the nine mentions.

**Settled by** One `cryptsetup isLuks` / `btrfs filesystem show` on the host
(M3), then either the member appears in all six or the UUID is deleted from all
six.

**Start** `waits on M3`.

### A3. The profile is `raid1` in one note and `RAID1c2` in another · open

**Where**
[quadronegro-availability-and-threats.md › Corrections this round adds to the record](quadronegro-availability-and-threats.md#corrections-this-round-adds-to-the-record)
(settled: "btrfs has no `raid1c2` … `-d raid1c2` is rejected"),
[quadronegro-at-home-audit.md › Method and correction](quadronegro-at-home-audit.md#method-and-correction),
[quadronegro-at-home-design.md › Model and invariants](quadronegro-at-home-design.md#model-and-invariants),
[quadronegro-at-home-design.md › Strict versus degraded](quadronegro-at-home-design.md#strict-versus-degraded).

**What** The availability note resolves the question the other two still ask:
`mkfs.btrfs` accepts `raid1`, `raid1c3`, `raid1c4`, not `raid1c2`, and the prose
"RAID1c2" in the tree means "RAID1, two copies". The design note uses `RAID1c2`
four times — including in its one-failure analysis — and the audit records
"RAID1c2" as an owner-supplied fact. A reader cannot tell whether the pool is
`raid1` or whether someone believes a profile exists that does not.

**Settled by** `btrfs filesystem df` on the host, then the three prose occurrences
corrected in the two notes that still say `raid1c2`.

**Start** `now` — the availability note already carries the correction; this is
propagation, not a new decision.

### A10. `extdisk` is an example tag, not the pool's lock · open

**Where** `config/upkeep/jobs.json:1-9` (`"extdisk": 2`),
`config/upkeep/quadronegro.json` (every pool job declares `"extdisk": 1`, and the
file's own `resources` block declares that same tag).

**What** The token looks like the pool's serialisation and is not. It is an
example tag — the owner's words: _"this is just a 'example tag'. Actually correctly
tagging those to conform to system limitations is operator task."_ What actually
orders pool work is the `after` graph: `quadronegro-unlock-members` →
`quadronegro-mount` → `quadronegro-start-writers`, mirrored on the shutdown side.
The writers are therefore locked behind the point where persistence is available,
not behind a resource, and no pool job can run beside another however the token is
scored. Read the other way, the manifest is misleading: a capacity of 2 against one
token per job says the pool admits two jobs at once, which is the opposite of what
the lifecycle is for, and `config/upkeep/jobs.json:566` already has a job taking
both.

**Settled by** Nothing in the pool: the tagging is an operator task, and this entry
exists so the next reader does not read `extdisk` as the lock. What would close it
is either deleting the token from the pool jobs (and letting the graph speak) or a
line above `resources` saying the tags are placeholders until an operator sets them
from the real limits.

**Start** `now` — it is a comment and a decision about whether the token stays.

### A13. `declarative-poc.json`: fixture or proposal? And why two fixtures? · open

**Where** the dotfiles tree's `docs/system.md`, “2. Component inventory”,
the dotfiles tree's `docs/declarative-upkeep.md`, “Why `/var/mnt/quadronegro` and not `/run/media/quadronegro`”,
the dotfiles tree's `docs/declarative-upkeep.md`, “What is deliberately not done”,
`config/upkeep/declarative-poc.json`, `tests/upkeep-poc/manifest.json`.

**What** The inventory row now calls `declarative-poc.json` "the test fixture for
the allocator"; the note it describes calls the same file "proof-of-concept
replacements for the build, local containers and verb-only Oracle scripts" —
i.e. proposed real jobs. The harness, meanwhile, does not use it: it has its own
`tests/upkeep-poc/manifest.json` plus `lifecycle.json`. Three manifests, two
described roles, one harness that ignores the one the docs name.

**Settled by** Whether `declarative-poc.json` is a fixture (then move it under
`tests/` and point the harness at it) or a proposal (then restore the note's
wording and delete the duplication).

**Start** `now`.

### O6. The allocator schema is pinned while its own open list says parts are unsettled · open

**Where**
the dotfiles tree's `docs/declarative-upkeep.md`, “What is deliberately not done”,
the dotfiles tree's `docs/declarative-upkeep.md`, “Open decisions for a future record”,
`bin/upkeep-everything-2.py:800-807`, `config/upkeep/jobs.json`,
`tests/upkeep-poc/run.sh`.

**What** A `draft` note fixes the phase vocabulary, the `credentials` shape, FIFO
ticket ordering, resource tokens as integers, `defaults.timeout/retries`, and
`allow_failure` as step numbers — and the same note lists `allow_failure`,
the remote transport and the credential scope as still open. One harness already
pins the pinned parts (`tests/upkeep-poc/run.sh`, 354 lines), so changing them
later costs a test rewrite. That is the right trade for a shape being exercised,
and the wrong one for the two items the note itself calls unsettled.

**Settled by** Deciding `allow_failure` and the credential scope (A5) now, so the
schema stops moving under the harness; leaving the rest as-is.

**Start** `waits on A5`; the `allow_failure` half is `now`.

### O7. d263 pinned storage mechanics ahead of the storage design · resolved

**Where** [d263 › Decision](../docs/d263-juntapanelas-is-byte-transparent-object-storage.md#decision)
(byte-transparent objects, straight copies, multipath and several disks, S3
facade), [d264 › Decision](../docs/d264-gocryptfs-wire-is-a-separable-layer.md#decision).

**What** The record once decided gocryptfs inside the object format, straight
copies, degraded domains and an S3 facade together, ahead of the notes that
compare the layer split. The owner has since ruled on all four: the store is
byte transparent and "distributed" means multipathing plus several disks, not
availability zones; crypto is a separable gocryptfs-wire layer and inside the
format is only an optimization; the key daemon is workload identity, not storage.

**Settled by** d263 reworked and d264 added. The layers are independently
replaceable and the record is a proposal rather than a position paper.

**Start** done.

## Contradictions between notes

Two places assert different things about the same fact. These are the entries
where no amount of reading settles which is right.

### X1. "Both come from the same declaration" — they do not · open

**Where**
the dotfiles tree's `docs/declarative-upkeep.md`, “Why `/var/mnt/quadronegro` and not `/run/media/quadronegro`”,
`config/upkeep/quadronegro.json:40-42`, `config/pool.json:18-30`.

**What** The note says `quadronegro.json` "exercises the same lifecycle through
the allocator, and the two agree on the member list because both come from the
same declaration". There is no shared declaration: the renderer reads
`pool.json`, and the manifest carries the three UUIDs again, inline, in its
`credentials` map and its `block_device_exists` asserts. Adding the fourth member
to one leaves the other stale — and the stale one is the shutdown path, whose
close pass names members explicitly (by design, to avoid a `luks-*` glob).

**Settled by** Either the manifest reads `pool.json` (a `--pool` argument or a
`include` field, which the strict allocator schema does not have yet) or the note
stops claiming a shared source and says "two lists, kept in step by review, and
here is the check". A harness that compares the two would be better than either.

**Start** `now` — the comparison is mechanical and the claim is false as written.

### X3. `raid1` versus `RAID1c2` · open

See A3. Recorded here because it is two notes disagreeing about a fact, not a
choice.

### X4. USB members are in the pool and recommended out of it · open

**Where**
[quadronegro-availability-and-threats.md › Availability arithmetic](quadronegro-availability-and-threats.md#availability-arithmetic)
("USB out of
the pool … recommended"), `config/pool.json:18-30` (three members,
USB among them per the audit),
`config/quadronegro-park.service.example:93-95` ("a LUKS backup disk
mounted only for the backup window").

**What** The availability note's recommendation is to take the USB transports out
of the write path and keep them as `btrfs send` targets. The declaration keeps
them as RAID members, and the park example treats a fourth LUKS disk as a backup
disk — so the tree simultaneously holds "USB is a member" and "USB is a backup
target", which is a different RAID profile, a different failure model and a
different unlock sequence.

**Settled by** Which role the USB disks play, decided before the member list is
finalised (it changes `pool.json`, the close pass and the availability note's
verdicts).

**Start** `waits on M3` for the inventory; `now` for the decision.

### X5. "No stop budget" versus four `StopTimeout=` values · open

See A11. The design note's framing (the stop chain decides survivability) and the
units' invented budgets are one contradiction; the hister placeholder comment is
the corpus admitting it.

### X6. `extdisk` capacity 2 versus a graph that admits one job · open

See A10. The two readings are not equal claims about one manifest: the graph says
one job at a time, the tag says two.

### X7. `"subid": "auto"` versus a required `{start, count}` · open

See M5/A9, both in _Deferred to a compatibility layer_. The renderer's type error
is the contradiction surfaced as a crash.

### X8. Payload home on `/var/home` versus `/var/lib/workloads` · open

See A8, in _Deferred to a compatibility layer_.

### X9. `declarative-poc.json` is a fixture and a proposal · open

See A13.

## Found while importing

Not part of the pool corpus. Y1–Y3 became visible at the import; Y4 and Y5 only
when the toolchain was finally reachable and `lint.sh` was read against it; Y6
when the harnesses were finally run from here and the gate's globs were read
against their new paths.

### Y1. Three `§` characters in `docs/system.md` were replaced by backticks · open

**Where** the dotfiles tree's `docs/system.md`, “2. Component inventory” — the
inventory row for the gate, which should
read `links/anchors/§ cites` and now reads ``links/anchors/` cites``; `:145`
— the execution-map section-8 cite, where the `§` became a backtick before the
`8` and the link it followed kept its brackets; `:179` — the execution-map
section-5.1 cite, same damage.

**What** Section cites lost their `§` and became stray backticks. `:145` and
`:179` also now have an unbalanced backtick, which changes how the following
prose renders. `docs/spec-check.mjs` passes: it validates link targets, not the
`§` convention, so this class of damage is invisible to the gate.

**Settled by** Restoring the three characters, and — separately — deciding
whether the gate should check the convention (`§` followed by a digit, no
unbalanced inline backticks). The second is the part worth a decision.

**Start** `now`; deliberately not fixed in this change, per the instruction that
the import carry the work as found.

### Y2. The gate cannot see doc-named asserts that the library lacks · open

**Where** `docs/spec-check.mjs`,
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia),
`bin/upkeep_asserts.py:29-35`.

**What** M6 exists because nothing checks that a documented `assert` kind is
implemented. The same blindness applies to `resources` keys and `phase` values
named in prose. The allocator validates a manifest at run time, so a wrong kind
fails there — but only for manifests that are run, and the provisioning note's
example is not a manifest in the tree.

**Settled by** Whether the gate grows a leg that walks fenced JSON blocks in the
docs and validates them against the allocator's schema (`--check-only`), which
would catch M6, X7 and any future drift of the same shape.

**Start** `now` — and it is the highest-leverage item in this register, because it
converts several manual findings into a check.

### Y4. `lint.sh` calls `mise exec <tool> --` without a pinned version, and this image selects neither · open

**Where** `lint.sh:19-20`.

**What** Both tool legs are `mise exec shfmt -- shfmt ...` and `mise exec
shellcheck -- shellcheck ...`. `mise exec` with no version resolves the
_selected_ version; shellcheck 0.11.0 and shfmt 3.14.1 are installed here but
absent from `~/.config/mise/config.toml`, so both legs fail with `No version is
set for shim: shfmt` and the gate exits non-zero before it has checked anything.
Nothing in the repository declares the tools it needs (`mise exec
shellcheck@0.11.0` works, bare `shellcheck` on PATH does not, and there is no
`.mise.toml`), so the requirement lives only in `lint.sh`'s command lines and in
prose in `docs/system.md` and `docs/execution-map.md`.

**Settled by** A repository `.mise.toml` (or `mise.toml`) pinning
`shfmt`, `shellcheck` and `node`, so `lint.sh`'s `mise exec` form resolves
without per-host configuration — the same fix
the dotfiles tree's `docs/execution-map.md`, “Dotfiles — Expected Execution Map”
already documents as "3.14.1 + shellcheck" without a mechanism.

**Start** `now`.

### Y5. `zsh -n` cannot run here and degrades to a line in `report.txt` · open

**Where** `lint.sh:22-30`.

**What** `lint.sh` guards the `zsh -n` leg with `command -v zsh` and, when it is
missing, appends "zsh -n skipped (zsh not found)" to `report.txt` and continues —
the right behaviour, and why the gate can pass while three `profile.d/*.zsh`
files are unchecked. In this image zsh is absent and does not install from mise
(`mise x zsh@latest` → "couldn't exec process"), so the leg is a permanent skip
here rather than a transient one.

**Settled by** Nothing in the corpus; it is an environment gap, recorded because
the gate's green means "no zsh findings _where zsh exists_". Either the image
carries zsh, or the skip is promoted to a warning line the gate surfaces.

**Start** `now` (one-line change), or never, if the skip line is considered
enough.

## Deferred to a compatibility layer

This is the third layer of the framing above: the pool publishes no mountpoint,
its surface is the S3 facade, and a POSIX payload layer is unbuilt, unproposed and
unpromised. Everything below assumes that layer, so none of it is an
implementation problem today. The entries stay because the arithmetic was expensive to get right (M5 took
three wrong turns) and because a compat layer should not have to rediscover it —
not because anything here blocks the pool from working. Nor does moving them change
their status: `open` and `partial` mean what they say, and what each one leaves
unowned is a compat layer's problem whenever it is built.
