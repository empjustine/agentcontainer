---
id: quadronegro-gap-register
type: module-design
status: active
title: "Quadronegro gap register: what the pool corpus is missing, leaves ambiguous, or already decides"
parent: quadronegro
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
audit and availability notes, decisions d260 through d263 (which dotfiles wrote as DR-054 through
DR-057; the other `DR-NNN` names it cites stay that tree's own), a declaration
and a renderer, a root deploy, a lifecycle manifest and two harnesses. It is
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
allocator and its neighbours: `bin/…`, `config/upkeep/…`,
`config/systemd/user/…` (the user-side tmux units it sets up),
`tests/upkeep-poc/…`, `deploy.sh` (its user half), a bare
`declarative-upkeep.md` or `known-issues.md`, `docs/declarative-upkeep.md`,
`docs/system.md`, `docs/execution-map.md`, `docs/research/…` and its record
folder `docs/decisions/`. A `docs/dNNN-*.md`
or `docs/spec-check.mjs` path is this tree's. The paths that exist in neither
tree — `bin/workload-apply`, `config/workloads/` — are named as absent under
M4.

## Framing: the legacy system, its replacement, and the layer nobody built

Three things get confused with each other in the corpus, and most of what looks
like a contradiction is one entry answering a question about a different one.
They are worth stating once, because they decide what "fixed" can mean here:

- **The Btrfs pool is the legacy system, not the foundation.** One Btrfs
  filesystem inside three LUKS members, mounted continuously, parked by an ordered
  stop event: d263 replaces this with the byte-transparent object store
  ([juntapanelas](../juntapanelas/README.md)) and drains the current data into the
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
  [d260](../docs/d260-pool-is-named-quadronegro.md), which was retitled on the way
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
  d260…d263 (DR-054…DR-057 in the dotfiles tree),
  `tests/deploy-system.sh`, `tests/upkeep-poc/run.sh`.
- Read for the M5 settlement and not part of the corpus: this host's
  `/etc/subuid` (`deck:524288:65536`), `/etc/login.defs` (`SUB_UID_MIN
  524288`, `SUB_UID_MAX 600100000`, `SUB_UID_COUNT 65536`), and `userdbctl`'s
  container-user window (`524288`–`1879048191`) reported by the owner from the
  booted host — the container is a sandbox and has no `userdbctl`. Plus the
  reference the owner named,
  `~/agentcontainer/androidfied-bazzite/android-user-create-example.sh`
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

### M1. The pool is mounted continuously; maintenance is the only thing that takes it down · partial

**Where** `deploy-system.sh:209-211`, `quadronegro-render.py:300-310`,
[README.md › Shutdown is refused while the pool is mounted](config/README.md#shutdown-is-refused-while-the-pool-is-mounted),
[quadronegro-availability-and-threats.md › Open questions](quadronegro-availability-and-threats.md#open-questions).

**What** The old entry asked whether the pool is up at boot or only in an
attended window. The owner answered it, and the answer is neither: _"some
workloads indeed need the pool mounted continuously and will require shutdown
before the pool can enter maintenance."_ Three readings follow, and the third had
no document at all:

- **Continuously.** The mount is not a maintenance window. The _unlock_ is
  attended — a passphrase per member, typed by hand — but once mounted the pool
  stays up for as long as the machine is up. Syncthing and transmission are the
  reason: a copy has to run while nobody is at the machine.
- **Maintenance is explicit and ordered.** Entering it means stopping the
  writers first, then parking. The README already says that, but as recovery
  advice ("if the close pass fails while a container is still writing, stop the
  writers first"); it is the normal path, not a fallback.
- **A reboot is a maintenance event.** Nothing is mounted at boot, so the
  sequence is: boot → unlock each member by hand → start
  `quadronegro-pool.target` → writers come back.

The residual three-way split from the first pass still explains why nothing has to
be assembled: the data directory needs no initialisation, the LUKS mappings are
the only state that has to be created, and the btrfs filesystem presents one UUID
and mounts from any complete set of members — it is not a pool any other layer
sees before that.

**What the parked target does not do**, and the old entry implied it did:
`quadronegro-parked.target` is a _maintenance_ boundary, not a boot state.
`quadronegro-render.py:307` says so in the rendered unit's own comment —
"Nothing is mounted at boot, so the pass is a no-op there and cannot block it" —
so enabling it buys a named target for the documented window and nothing else.
Prevention of a reboot from the pool state is the inhibitor's job alone, which is
why the inhibitor rather than the target is the load-bearing unit.

**Settled by** Nothing; the owner answered. What it changes is registered
elsewhere, because three entries were written against the old reading: O2 (the
timeouts govern the attended unlock-and-mount, not a window that closes), M10 (a
member dropout is now an outage of everything in the pool, with nobody
attending), and A6 — the list of writers that must stop for maintenance is exactly
the allocator's list of jobs, which is the strongest argument yet that the
allocator owns the lifecycle.

**Five residuals left as found, because they are code and declarative text rather
than prose** — each still states the boot reading this entry retires, and none is
edited here:

- `deploy-system.sh:40-43` — the header: "Enabling quadronegro-parked.target (so
  boot lands parked) and starting quadronegro-pool.target (so boot mounts)". The
  second clause is worse than the first: nothing mounts at boot.
- `deploy-system.sh:205,210` prints
  `systemctl enable quadronegro-parked.target   # boot into the parked state`
  under the comment "parked is the safe state and the one worth enabling".
- `config/quadronegro-pool.target.example:11` — "Boot belongs to
  quadronegro-parked.target".
- `config/quadronegro-parked.target.example:7-9` — enable it "so boot
  always lands here and never in the mounted state".
- `quadronegro-render.py:252` — "nothing enables this target, so boot lands in
  the parked state".

The README and the availability note are corrected; these five are what a reader
of the script and the rendered units still sees.

**Start** `nothing`. The availability note's own open question — "does any
workload need the pool mounted continuously, or can it be a maintenance
window?" — is answered in place at `:336-342`, and its account of the parked
target now matches this entry.

### M2. There is no key material by design; the deferred TPM path leaves machinery unowned · partial

**Where**
[README.md › If the unlock ever stops being by hand: TPM2](config/README.md#if-the-unlock-ever-stops-being-by-hand-tpm2)
(the deferred procedure),
[README.md › What this does and does not buy](config/README.md#what-this-does-and-does-not-buy)
(the two-store claim it contradicts),
`config/pool.json:18-30`, `quadronegro-render.py:139-150,362-374`,
`config/upkeep/quadronegro.json:40-42`,
[key-custody.md › What TPM sealing actually gives](../workload-manager/key-custody.md#what-tpm-sealing-actually-gives),
and
[quadronegro-availability-and-threats.md › The host root volume is not the pool's problem](quadronegro-availability-and-threats.md#the-host-root-volume-is-not-the-pools-problem)
— the rungs
that price a TPM2 keyslot, now qualified with the settled judgement instead of
concluding "worth doing regardless".

**What** The owner's requirement, stated here because no file states it: **a key
must not be usable by an adversary who takes the system offline and copies the
root partition.** Today nothing in the tree meets it, and nothing tries.

Three positions, none of them a working installation. (1) The README states the
durable key copy is root-owned at `/etc/credstore.encrypted/luks-<uuid>` and is
"referenced by the rendered `LoadCredentialEncrypted=` drop-ins". (2) The
renderer only emits `LoadCredentialEncrypted=` when a member declares a
`credential` field, and `pool.json` declares `"key": "none"` for all three
members, so nothing is rendered today. (3) The lifecycle manifest reads
`${HOME}/.config/credstore.encrypted/luks-<uuid>` — a user-level path in a
different store, described in the README as "the interim/rollback copy". Nothing
in the tree writes, encrypts, rotates or validates any of these files.

Against the owner's requirement, each of the three is worse than it looks:

- `systemd-creds encrypt` with its default `--with-key=auto` uses the host secret
  **and** the TPM2 when one is detected, but falls back to the host secret alone
  silently when it is not. The host secret is `/var/lib/systemd/credential.secret`
  — on the root partition. So the same copy the adversary takes is enough to
  decrypt an `auto` credential made on a host without a detected TPM, and nothing
  in the tree would say which kind it made.
- The manifest's user-level store is on `/var/home`, also the root partition, and
  reachable by the workload uid the manifest runs as.
- `"key": "none"` with LUKS2 tokens is the _one_ path that already satisfies the
  requirement, because a TPM2 keyslot seals inside the LUKS header on the member
  disk: nothing on the root partition to copy. `quadronegro-render.py:455-457`
  already says so ("a TPM2-bound keyslot unlocks with no secret on disk"), and
  no member has one.

`../workload-manager/key-custody.md` already carries the reasoning and the limits — a
machine-in-hand attacker can boot it, PCR 7 is brittle across firmware updates,
the passphrase keyslot stays as the escape from a cleared TPM.

**Settled (owner, this session): the unlock stays by hand and TPM sealing is
deferred — not for lack of capability but on reliability.** _"The reason why
unlocks are by hand is because sealing secrets in TPM was considered unreliable
and required an escape hatch in atomic systems."_ That names the failure mode
`key-custody.md` describes from the other side: PCR 7 and the measured boot state
move with the OS's own updates, so a sealed secret becomes either a boot blocker
after an update or a passphrase prompt anyway — with the extra property that the
failure arrives at exactly the moment the machine must come back up. A passphrase
also keeps working through a cleared TPM, a firmware change and a rebuilt host.

So the requirement this entry carried is met by having no key file at all:
`"key": "none"`, one passphrase per member, nothing on disk to copy. What the
three positions above describe is machinery for a path that is not being taken.

Consequences, recorded so the reasoning is not lost:

- The README's TPM section is now titled as what to do _if_ the unlock ever stops
  being by hand, not as the direction. Its PIN flag is labelled a recommendation
  inside a deferred option, not a pending decision.
- The escape hatch _is_ the passphrase, and it is the only keyslot that matters.
  Nothing rotates it and nothing needs to.
- The reason itself belongs in a decision record rather than a README comment.
  "We tried TPM sealing and it was unreliable on an atomic system" is exactly the
  judgement that gets re-litigated every time someone notices the unlock is
  manual.

**On whether the reporting matters** (the owner asked): it does not, for the path
taken. `systemd-creds`' `auto`-versus-`host+tpm2` distinction, the silent
fallback to `/var/lib/systemd/credential.secret`, and the one command that tells
them apart are all properties of a credential shape nothing creates. The check is
now a step inside that alternative in the README, where a reader who chooses it
will meet it; the claim that the _procedure_ verifies anything is withdrawn,
because it did not.

**Still open** (why this is `partial`, not `resolved`): what to delete. The
machinery for the deferred path is still in the tree and now has no owner — the
renderer's `credential` field (`quadronegro-render.py:139-150,362-374`), the
durable-copy bullets in
[README.md › What this does and does not buy](config/README.md#what-this-does-and-does-not-buy),
and the manifest's
`${HOME}/.config/credstore.encrypted` read. Leaving them is a trap for the next
reader; deleting them removes the only description of a shape that may be wanted
later.

**Settled by** Whether that machinery is deleted, kept as an unowned option, or
kept behind a comment saying it is not in use — and, separately, the decision
record for the hand-unlock rationale.

**Start** `now`; it is deletions and one record.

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

### M9. Nothing measures "sync is complete" before the unmount · open

**Where**
[quadronegro-at-home-audit.md › Open questions for the live host](quadronegro-at-home-audit.md#open-questions-for-the-live-host)
(question 5),
`config/upkeep/quadronegro.json:145-180`, `quadronegro-render.py:376-402`.

**What** Both shutdown paths stop the writers, run `sync`, unmount, and close the
members. `sync` returning is not "Syncthing finished its folder" or "Transmission
finished its torrent"; the audit asks exactly that and the answer never arrives.
The renderer's park script is explicit that it "does not know which writer is
busy" — it stops units and hopes. The three plausible gates (Btrfs writeback,
Syncthing folder completion API, Transmission torrent completion) have different
failure modes, and a parking transition that ignores them can close a mapping
under a half-written file.

**Settled by** What counts as synced for each writer, and whether a hung writer
aborts the park (stays mounted, loud) or is killed (parks anyway, data risk).
This is the same question the shutdown inhibitor answers bluntly, so the two
should be decided together.

**Start** `now` for the policy; any assert that implements it waits on the policy.
This is the entry most likely to be answered wrongly by guessing, because "run
`sync`" reads like it already answers it.

### M10. A failed mount or a failed park has no documented operator path · open

**Where** `quadronegro-render.py:113-121,323-352`,
`config/quadronegro-park.service.example:88-98`,
[README.md › Who opens the mapping](config/README.md#who-opens-the-mapping).

**What** The renderer's refusals (no `nofail`, no hyphen, no duplicate UUID) are
the only guard, and they run at render time, not at boot. When a member is
missing at start, the mount fails loud and the pool target fails; when the park
pass leaves something open, its script exits 1 with one line on stderr. Neither
outcome has a documented next step, a notification, or a state to return to —
`quadronegro-parked.target` and `quadronegro-pool.target` are described as the two
states, but a host in neither state (mount failed, mappings half-open) is not
described at all, and that is the state an operator actually meets.

**Settled by** The recovery procedure for each failure, and whether the parked
target is entered unconditionally on a mount failure (`OnFailure=`) or only by
an explicit command.

**What M1 added to it**: with the pool mounted continuously, the failure that
matters is no longer "a member is missing at start" — that is now the rare case,
because starting is an attended act. The common one is **a member dropping out
later**, while Syncthing and transmission are mid-copy and nobody is at the
machine. Nothing in the tree describes that state either: the mount is already
up, so no render-time refusal applies, the park oneshot only runs when asked, and
`timeout_sec: 120` bounds the mount, not the hours after it. O2's timeouts cannot
cover it for the same reason. So M10 and O2 are one question seen from two sides,
and the answer needs a notification path (the allocator has one: `journal`
capture) or at least a documented next step.

**Start** `now` — writing the two procedures needs no decision beyond M1, which
is now narrow: nothing about a failed mount depends on when the pool is up.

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

### A1. `quadronegro` or `quadro-negro` · resolved

**Where** [d260 › Decision](../docs/d260-pool-is-named-quadronegro.md#decision)
(the title too), `config/pool.json` (the `mountpoint` key),
`quadronegro-render.py:99-104`,
[quadronegro-at-home-design.md › Model and invariants](quadronegro-at-home-design.md#model-and-invariants).

**What** DR-054's title recorded `quadro-negro`; its own 2026-11-25 amendment
said the hyphen was wrong because systemd escapes `-` as `\x2d`, and every
artifact uses `quadronegro`. The renderer _rejects_ a hyphenated mount point,
citing DR-054 — which was the amendment, not the title, so a reader arriving at
the record first learnt the name that the code refuses.

**Settled by** The record moved into this tree as
[d260](../docs/d260-pool-is-named-quadronegro.md) and was retitled on the way:
the title, `## Decision` and `## Consequences` all read `quadronegro`, and the
amendment stays as the account of why the hyphen went. Nothing here is left
unowned, so the entry carries no `Start`.

### A2. `545db2db-…` is absent from the declaration and open in nine documents · open

**Where** `config/pool.json:7`,
[README.md › The filesystem UUID](config/README.md#the-filesystem-uuid),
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

### A4. Mount options: `defaults,noatime` declared, `nodev,nosuid,noexec` recommended · open

**Where** `config/pool.json:13`, `config/fstab.example:76-78`,
`quadronegro-render.py:113-121`.

**What** The declaration the renderer installs says `defaults,noatime`. The
reference fstab recommends adding `nodev,nosuid,noexec` "the pool holds data,
not programs" — and the renderer validates only that `nofail` is absent, so the
hardening options are quietly optional. Since the pool is where per-uid views and
workload data live (multi-uid note), `noexec` is a real decision (a workload that
must run a binary from its data directory would break) and not a default.

**Settled by** Whether any workload executes from the pool; if none does, make
the hardened option set the declared one and add its absence to the renderer's
rejections.

**Start** `now` for the decision; the `pool.json` change is what waits on it.

### A5. Two credential schemes, two owners, one lifecycle · open

**Where**
[README.md › What this does and does not buy](config/README.md#what-this-does-and-does-not-buy),
`config/upkeep/quadronegro.json:40-42`, `quadronegro-render.py:362-374`,
the dotfiles tree's `docs/declarative-upkeep.md`, “Open decisions for a future record”.

**What** The same key is described as a root-owned system credential
(`/etc/credstore.encrypted/luks-<uuid>`, consumed by
`systemd-cryptsetup` through `LoadCredentialEncrypted=`) and as a user credential
(`${HOME}/.config/credstore.encrypted/luks-<uuid>`, consumed by the allocator's
`${CREDENTIALS_DIRECTORY}`). The README presents the second as "interim/rollback"
and the first as durable, but only the second has a consumer today (the system
one is unreachable without a `credential` field), so the interim copy is the
working one — the reverse of what the README says. `declarative-upkeep.md` still
lists "whether credentials are user or system credentials" as open.

**Settled by** M2's answer reframes this rather than closing it: the unlock is by
hand and the TPM path is deferred, so the durable copy is not being created at
all right now — which leaves the question as _whether either store stays_. If the
answer is no, both consumers go with them (the manifest's `${CREDENTIALS_DIRECTORY}`
read and the renderer's `credential` field); if yes, say which one a hand-run
unlock uses.

**Start** `now` for the decision; overlaps M2.

### A6. One lifecycle, two implementations, no stated authority · open

**Where** `config/upkeep/quadronegro.json`, `quadronegro-render.py:376-450`,
`config/*.target.example`,
the dotfiles tree's `docs/declarative-upkeep.md`, “Why `/var/mnt/quadronegro` and not `/run/media/quadronegro`”,
the dotfiles tree's `docs/declarative-upkeep.md`, “Open decisions for a future record”.

**What** Unlock → mount → writers → sync → unmount → close exists twice: as the
allocator manifest and as systemd targets plus the park oneshot. The note says
the manifest "is still useful where a systemd mount unit does not exist, as the
shutdown step chain, and as the testable schema", which is three roles and no
owner: the pool does have a systemd mount unit now, so the first clause has
expired, and the second duplicates the park unit. Deciding this decides M11 and
half of A12.

**What M1 added to it** (the maintenance answer, registered here because the
consequence is A6's, not M1's): with the pool mounted continuously, "stop the
writers, then park" is not a step anyone can improvise — and the list of writers
that must stop is exactly the allocator's job list, in the allocator's order. The
manifest names them once, `syncthing.service transmission.service hister.service`
in `quadronegro-start-writers` and in `quadronegro-stop-writers`, and every other
job in the file hangs off that pair by `after:`. So it is the only place the writer
list exists as data, and the only place the order does — the strongest argument yet
that it owns the lifecycle rather than being a fixture for the systemd one.

What that argument does **not** rest on is the `extdisk` resource the same jobs
declare. `extdisk` is an example tag: correct tagging to the system's real limits
is an operator task, and the pool's serialisation comes from the `after` graph
instead — the writers are locked behind the point where persistence is available
(`quadronegro-start-writers` is `after: ["quadronegro-mount"]`, and shutdown
mirrors it), not behind a token two jobs could hold at once.

**Settled by** Which of the two is the pool's real lifecycle. If systemd, the
manifest stays a harness fixture only and says so at the top; if the allocator,
the targets stay examples and `deploy-system.sh` should not install the park unit.

**Start** `now` — this is a naming-and-scope decision, not new design.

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

### A11. Stop budgets are invented per unit · open

**Where** `config/quadlet/hister.container:16,33` ("a placeholder until one live
stop is measured", `StopTimeout=30`), `syncthing.container:19` (30),
`transmission.container:17` (60), `globalping-probe.container:35` (60),
`quadronegro-at-home-design.md`.

**What** Four units, three numbers, one of them labelled a placeholder, and no
measurement behind any of them. The design note treats the stop chain as the
thing that decides whether a member loss is survivable, so a stop budget that
expires early (or late) changes the failure mode. The previous session's summary
records "the hister health endpoint and stop budget are unknown" as open, and the
placeholder comment agrees.

**Settled by** One measured stop per writer on the live host, or an explicit
"unmeasured, tuned by feel, revisit" note per unit. Then the comment goes.

**Start** `waits on M3` for measurement; `now` for the wording.

### A12. Rootful or rootless — never answered, and the units assume both · open

**Where**
[quadronegro-at-home-audit.md › Open questions for the live host](quadronegro-at-home-audit.md#open-questions-for-the-live-host)
(open question 2),
`config/quadlet/hister.container:1-40` vs `config/quadlet/ts6.container`,
`deploy-system.sh:40-60,197-200`,
[quadronegro-at-home-design.md › Strict versus degraded](quadronegro-at-home-design.md#strict-versus-degraded),
[quadronegro-at-home-design.md › Containers and volumes](quadronegro-at-home-design.md#containers-and-volumes).

**What** The audit asks whether the installed Podman is rootless-with-linger or
rootful, and no later note answers it. The Quadlets are shaped by the answer:
three carry `[Install]`/`WantedBy=` (installable units), `ts6` has no `[Install]`
and `Pull=never` (quadlet-rendered, deliberately not enabled), and
`globalping-probe` is installed as a _system_ Quadlet by `deploy-system.sh`
because it needs a privileged port. The design note adds `Before=user@UID.service`
to the mount unit for the rootless path. So the corpus supports: system Quadlets,
user Quadlets, and linger, with no line saying which the pool's writers use.

**Settled by** The host answer (M3), then one sentence per unit saying which
manager installs it. This also settles M11's `systemctl --user`.

**Start** `waits on M3`.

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

### A14. The park service hardcodes the mount unit's name · open

**Where** `quadronegro-render.py:433` (`After=var-mnt-quadronegro.mount`),
`quadronegro-render.py:99-104` (the `mount_unit()` helper),
`config/pool.json:12`.

**What** The mount point is declared and the unit name is derived everywhere
except one literal in the park service's `After=`. Today the two agree; a
mountpoint change (or the fourth member moving the pool to another name) leaves
the park unit ordered against a unit that no longer exists, and nothing rejects
or notices it — `mount_unit()` is not called there.

**Settled by** Whether the mount point is a fixed decision (then say so and keep
the literal with a comment) or a variable (then derive the name and let the
renderer's own tests cover a renamed mount point).

**Start** `now` — it is a one-line change plus a test, whichever way it goes.

## Over-defined

The corpus decides more precisely than the evidence supports, or records a
decision in code where the process expects a record.

### O1. `pool.json` is a strict schema over four unverified facts · open

**Where** `config/pool.json`,
`quadronegro-render.py:50-56,113-208,410-450`.

**What** Every field is required, unknown fields are errors, and four of the
values cannot be confirmed on this host (the three member UUIDs and the
filesystem UUID — M3/A2). The declaration also carries a `_comment` array inside
the contract, which the renderer allows but which means the one file that must be
exactly correct is also the file carrying prose. A wrong UUID now produces a
failed unit rather than a review comment, and the honest state ("unverified") has
nowhere to be written inside the file.

**Settled by** Either a verification step (`quadronegro-render verify` hitting
`cryptsetup isLuks`/`blkid`, or the deploy refusing to install unverified
members) or an explicit "these are typed by hand, once, and the deploy is the
check". The `_comment` belongs in the README either way.

**Start** `now`.

### O2. Three timeouts encode one policy, and the numbers contradict the rationale · open

**Where** `config/pool.json:14-30`,
`quadronegro-render.py:339-352,362-368`.

**What** Three numbers, no derivation. `filesystem.timeout_sec: 120` becomes both
`TimeoutSec=` (the mount command) and `JobTimeoutSec=180` (the unit's job); each
member's `timeout_start_sec: 90` becomes a `TimeoutStartSec=` on its
`systemd-cryptsetup@` drop-in. Nothing in the declaration says how those relate:
the members unlock in parallel (the crypttab generator gives each device unit the
`BindsTo=` on its cryptsetup unit), so the mount's 180 s job covers a 120 s mount
plus however much of the parallel unlock is left — which means the comfortable
case and the failing case differ by whether the unlock and the mount queue or
overlap, and that is decided by systemd, not by the file. The 90 s member timeout
was also written against the rationale that "the pool is started while someone is
at the machine, not at boot" — and the owner has since said the mount stays up
continuously (M1). That does not make the 90 s wrong: it governs the attended
unlock-and-mount, which is still attended even though the result persists. But it
narrows what the numbers claim to cover to that one moment.

**What no timeout covers, now that the mount is continuous:** a member that
drops out later. `BindsTo=` on the member device unit stops the mount when the
device goes away, the workloads lose their data directory, and no timer, retry or
attended pass runs — this is M10's repair path, and with a continuous mount it is
the common failure rather than a corner. `TimeoutStopSec=` on the mount governs
the unmount, not this.

**Settled by** Recomputing the three numbers against M1's answer (continuous,
unlocked by hand, TPM deferred — M2 for why), writing the relationship beside
them, and deciding whether a member timeout close to or above the job timeout
should be a renderer error.

**Start** `now`; the reading it settles on is the one the numbers were implicitly
written for, and only the dropout case needs an answer.

### O3. The interim inhibitor is specified in detail before it is observed · open

**Where**
[README.md › Shutdown is refused while the pool is mounted](config/README.md#shutdown-is-refused-while-the-pool-is-mounted),
`quadronegro-render.py:258-296` (the `quadronegro-inhibit` unit).

**What** The README states the observable behaviour of `systemd-inhibit
--what=shutdown:sleep --mode=block` as fact ("a graphical 'Power Off',
`loginctl poweroff` or the physical power key is then **refused**, naming
`quadronegro` and the reason in the session's dialog"). The renderer's comment
beside the same unit is more careful and lists three ways past it — a second
`systemctl poweroff --force`, a 5 s power-button hold, and `systemd-shutdown`'s
force-unmount once the transaction has started — so the stronger claim lives in
the document and the hedge in the code, where a reader of the README does not
meet it. The unit is also marked interim for a reason the README gives as future
work ("under the target shape each writer takes its own lock in its own
`ExecStart`"), which means the durable shape depends on the declarative user
manager that does not exist yet (M8).

**Settled by** One live test of the inhibitor (what the dialog says, what
`loginctl poweroff` does, whether the second `--force` gets through), then the
README quoting the renderer's three holes instead of asserting the refusal
absolutely.

**Start** `now` for the test — it needs no decision, only a spare five minutes at
the machine — and `waits on A12` for the writers' own locks that would replace it.

### O4. Per-unit Quadlet policy is pinned with no shared rule · open

**Where**
`config/quadlet/{hister,syncthing,transmission,ts6,globalping-probe}.container`.

**What** Five units decide health checks, `StopTimeout`, `Pull=`, `PublishPort=`,
`[Install]` presence and bind-vs-volume independently, each with a comment
explaining that one unit's choice. `Pull=never` on `ts6` versus the default on the
others is the clearest case: it is a per-unit judgement about image tags that
reads as policy. Since none of these units is installed by anything (M8), the
policy is being fixed before the mechanism that would apply it exists.

**Settled by** One paragraph of shared Quadlet policy (pull policy, stop budget,
health check, install) plus per-unit exceptions, or an explicit "each unit is a
separate draft" note.

**Start** `waits on A12` (which manager) but the shared-policy paragraph can be
written `now`.

### O5. Several renderer rejections are policy recorded only as Python · open

**Where** `quadronegro-render.py:99-104` (hyphen),
`113-121` (`nofail`), `136-141` (duplicate UUID), `142-144` (fs UUID as member),
`184-190` (home allowlist), `196-215` (subid overlap, ≥65536), `215-220` (uid range).

**What** Each `raise` is a decision about the pool: the mount point must be
hyphen-free, `nofail` is forbidden, a home may not live on the pool, subid ranges
must be ≥ 65536 and non-overlapping, uids live in 1000-59999. Most of these are
argued in a comment beside the code and nowhere else; the hyphen rule cites
d260, and the rest cite nothing. Both trees keep decisions in a `docs/` folder —
the dotfiles tree split its records into `docs/decisions/`, this one keeps them
directly in `docs/` — so for every refusal but the hyphen rule the enforcement
is discoverable and the decision is not.

The seven split by layer, which is why the entry survives the POSIX deferral. Four
belong to the legacy pool and are still live — the hyphen rule, `nofail`, the
duplicate UUID and the fs-UUID-as-member check. Three (`184-190`, `196-215`,
`215-220`) guard payload identities that only a compatibility layer would create,
so they are deferred with M5 and A9.

**Settled by** Either one record ("the renderer's refusals are the pool's
invariants") citing the code, or folding each into the DR it belongs to — plus
saying, for the three payload refusals, that they are dead code until a layer
exists.

**Start** the four legacy-pool refusals `now`; the other three wait with
_Deferred to a compatibility layer_.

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

### X2. The README describes drop-ins the renderer does not render · open

**Where**
[README.md › What this does and does not buy](config/README.md#what-this-does-and-does-not-buy),
`quadronegro-render.py:362-374`, `config/pool.json:18-30`.

**What** See M2/A5. Stated as a contradiction: the README says the
`LoadCredentialEncrypted=` drop-ins are rendered and reference the root-owned
store; the renderer emits them only for a member with a `credential` field; no
member has one. The README's sentence is unconditionally false for the committed
declaration.

**Settled by** M2. Minimum change: the README says "when a member declares a
`credential`".

**Start** `now`.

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

### Y3. Nothing states the toolchain, so a missing `python3` or `cmp` reads as a failing tree · open

**Where** `tests/deploy-system.sh`, `tests/upkeep-poc/run.sh`,
`deploy-system.sh:69-71`
and `:150`, `lint.sh:19-20`.

**What** Both harnesses and all five python tools assume a bare `python3`, and
`deploy-system.sh` additionally assumes `cmp` from diffutils — and no file in the
tree says so. On this image, which has neither, the failure modes are worse than
a missing tool:

- No `python3`: `tests/upkeep-poc/run.sh` reports message-text mismatches
  (`phase must be one of`, `credentials are local`, `unknown type`, `unknown
  expansion`) because the assertions compare stderr from a command that never
  ran; `tests/deploy-system.sh` reports 48 failures. A missing interpreter
  and a real regression are indistinguishable.
- `python3` present, `cmp` absent: `install_file` (`deploy-system.sh:69-71`) runs
  `cmp -s` in a condition, so exit 127 is read as "the file differs" — every
  re-deploy reports all 15 artifacts installed, sets `changed=1`, reloads
  systemd and rewrites the shared blocks. Four harness checks fail
  (`nothing is reported installed`, `no daemon-reload when nothing changed`,
  `crypttab drifted on a no-op run`, `the mount unit was not restored`) and the
  rest pass, which reads exactly like a partially broken deploy.

With the toolchain present both harnesses are green: 60 checks in
`tests/deploy-system.sh`, 102 in `tests/upkeep-poc/run.sh`, exit 0 — so the
coverage is real and this entry is only about the precondition. The recipe that
got there, since mise is installed but selects none of it: `mise x
shellcheck@0.11.0`/`shfmt@3.14.1` (or their install paths under
`~/.local/share/mise/installs/`), and a `python3` from uv's interpreter under
`~/.local/share/uv/python/`. `uv run python` is not enough, because the scripts
call `python3` directly.

**Settled by** A precondition block in both harnesses (`command -v python3 cmp`
→ one line, a distinct exit code, no per-check noise) and either a fallback for
`cmp` in `deploy-system.sh` or a stated dependency — the second matters beyond
testing, because a host without diffutils would silently re-install and
re-load every unit on every run, which is the opposite of the idempotence the
script's comment claims.

**Start** `now`. Both harnesses having been run, the corpus's claims about them
are no longer unverified; the missing precondition is what stays open.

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

### Y6. The deploy harness sits where no gate glob reaches it · open

**Where** `tests/deploy-system.sh` (this unit's `tests/`), `test.sh:13-14`
and `:76`, the dotfiles tree's `lint.sh:54` and `:65`.

**What** In the dotfiles tree `lint.sh` ran both harnesses explicitly, so the
deploy harness was part of the gate and a broken deploy unit could not
land green. Nothing here runs it. `test.sh` states the glob as its contract —
"a new `*/tests/*.test.mjs` or `*/tests/*.sh` is picked up without editing this
file, so a unit cannot add a test that the sweep silently skips" — but the node
leg globs two levels (`./*/tests/*.test.mjs ./*/*/tests/*.test.mjs`) and the
shell leg one (`./*/tests/*.sh`), and this harness sits two levels deep at
`tests/deploy-system.sh`. It passes when run by hand; nothing runs it for
you, and `lint.sh` here has no leg that would.

**Settled by** One of three, in order of preference: the harness moved to
`tests/run.sh` under this unit with its `$0` resolution adjusted, so the existing
shell glob picks it up; a `lint.sh` leg that runs it; or a widened `test.sh` glob
— which needs Y3 first, because without the preflight a missing `python3` or
`cmp` turns `./test.sh` red across the whole tree with 48 misleading failures.

**Start** `now`, but wire it only after Y3.

## Deferred to a compatibility layer

This is the third layer of the framing above: the pool publishes no mountpoint,
its surface is the S3 facade, and a POSIX payload layer is unbuilt, unproposed and
unpromised. Everything below assumes that layer, so none of it is an
implementation problem today. The entries stay because the arithmetic was expensive to get right (M5 took
three wrong turns) and because a compat layer should not have to rediscover it —
not because anything here blocks the pool from working. Nor does moving them change
their status: `open` and `partial` mean what they say, and what each one leaves
unowned is a compat layer's problem whenever it is built.

### M5. The uid/subid ledger has two incompatible shapes · partial

**Where**
[workload-provisioning.md › The shape of the answer](../workload-manager/workload-provisioning.md#the-shape-of-the-answer),
[workload-provisioning.md › The declaration](../workload-manager/workload-provisioning.md#the-declaration),
[workload-provisioning.md › What has to be built, and what must not be](../workload-manager/workload-provisioning.md#what-has-to-be-built-and-what-must-not-be),
`quadronegro-render.py:174-215`,
[README.md › Payload users](config/README.md#payload-users),
`~/agentcontainer/androidfied-bazzite/android-user-create-example.sh`,
`~/agentcontainer/docs/d252-androidfied-bazzite.md:110`.

**What** Two ledgers, both unimplemented. The provisioning note wants
`"subid": "auto"` resolved against "a JSON file with the assigned numbers,
checked for collisions and never decremented"; the README wanted the number
written into the declaration by hand, with the renderer refusing an overlap
("Subid ranges are a ledger: allocated once, never reused"). The renderer
implements only the second, and would reject `"subid": "auto"` outright
(`require(subid, "start", …, int)`). Neither shape had a file, a writer or a
free-list query.

**Settled (owner, this session): neither — derive it from the uid**, and take
the `subuid` **and** `subgid` slice from Fedora's rootless container range. The
reference is the androidfied-bazzite profile work, whose script computes
`(10301 - 1000) * 65536 + 524288` for `u0_a301` and whose `d252` note states the
policy: "Fedora's `useradd` assigns each account a 65536-range subuid/subgid
slice automatically, so podman rootless works in a fresh profile out of the box."

That reference formula is the one the tree adopts; an earlier draft of this entry
rejected it on a wrong reading, and the correction is worth keeping because the two
numbers are easy to confuse (owner, on `userdbctl`'s output: _"where does the much
smaller 600100000 comes from?"_):

- **systemd's container uid window**: `userdbctl` reports `524288`–`1879048191`,
  i.e. `CONTAINER_UID_BASE_MIN 0x00080000`–`CONTAINER_UID_BASE_MAX 0x6FFFFFFF`,
  and a container's 65536-aligned uid base has to sit inside it. It never binds
  here: the naming rule's largest uid, 19999, derives `0x4A3F0000`, and the window
  would only be reached at uid 29663 — half again as far out as the naming rule's
  largest uid — so the window is a fact about the arithmetic, not a bound on it.
- **`SUB_UID_MAX 600100000` is not a limit at all**: it is shadow-utils' automatic
  allocation ceiling in `/etc/login.defs`, in the same block as `UID_MIN 1000` /
  `UID_MAX 60000`, and it bounds what `useradd` will _pick_, not what an
  `/etc/subuid` line may say. Podman reads the file and never consults it.

So the rule is:

- name `u0_a<NNN>`, uid `10000 + NNN`, with **200 ≤ NNN ≤ 9999** — so payload uids
  run `10200`–`19999`. Android numbers app ids from 10000, so `u0_a1`…`u0_a199`
  exist there; here all 200 of them are **reserved** and nothing may be created
  below `u0_a200` — partly because the first 149 (`u0_a0`…`u0_a148`) would derive
  slices on `useradd`'s own grid (below).
- `start = 524288 + (uid - 1000) * 65536`, `count` 65536, for **both**
  `/etc/subuid` and `/etc/subgid` — so `u0_a200` takes `603455488` and `u0_a301`
  takes `610074624`, the number the reference script itself computes.
- and nothing else: the two windows above are satisfied by construction for every
  uid the name rule allows, so neither of them is the rule's bound and the rule
  needs no third clause.

That makes the range a pure function of the uid: no ledger file, no `"auto"` to
resolve, no collisions inside the declaration (the renderer rejects a duplicate
uid), and no drift when entries are added, removed or reordered. Indexing from uid
1000 rather than from the payload block's base is also the better of the two:
block-indexed, every payload would sit inside the band `useradd` draws from
(`u0_a200` at `13631488`, the 201st slot on that grid), while indexed from 1000
the **lowest valid** payload is `603455488` and already above `SUB_UID_MAX 600100000`
— no valid payload can meet a login account's slice, however many accounts the host
grows.

The reserved names are what that argument needs to stay true: `u0_a0` is
`590348288` and `u0_a148` is `600047616`, the last slice `useradd` can still pick.
Those 149 names (uids 10000–10148) are exactly the band the rule reserves: created
anyway, they would share the grid with the host's accounts and only the account
count would keep them apart (~9000 accounts to meet `u0_a0`). From `u0_a149` up the
slices start at `600113152`, past `SUB_UID_MAX`, and the two allocations cannot meet
however many accounts the host grows. Nothing refuses the reserved band: the
renderer validates the uid's _magnitude_ (1000–59999) and `USER_RE` as a plain
login name, but never compares `NNN` with the uid, so `u0_a0` at uid 10000 — or
`u0_a20000` at uid 30000 — renders without complaint.

**And it falsified the example that was there.** The README's illustration used
`"start": 524288`, which is uid 1000's own slice — the operator's — so the first
payload user would have taken the login account's rootless range. Corrected to
`603455488` in `config/README.md`, where the rule and both windows now
live.

**Still open** (why this is `partial`, not `resolved`): the renderer requires a
literal `{start, count}` and has no derivation, so the declaration format and the
rule disagree until one of them moves; and four cases no check covers — a range
already in the host's `/etc/subuid` for a foreign user; reuse of a uid whose payload
was deleted (the derived range comes back with it, which is the one "never reused"
case the arithmetic cannot see); the **reserved band**, since nothing compares
`NNN` with the uid, so `u0_a0` at uid 10000 is accepted and its slice lands on
`useradd`'s grid; and the name rule itself, since `u0_a20000` at uid 30000 is also
accepted and derives `0x71500000`, outside the container window the rule assumed
nobody could leave. Nothing in the tree refuses either range the name rule rules
out.

**And the rule contradicts two documents that were not touched.**
[multi-uid-data-access.md › Idmapped views over subuid plumbing](multi-uid-data-access.md#idmapped-views-over-subuid-plumbing)
and
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia)
both write
`u0_a200:524288:65536` (the second as `promnesia:524288:65536`), and the former
builds a worked example on that base: "gid 3003 in the namespace of the worked
example (`u0_a200`, block `524288:65536`) is on disk `524288 + 3003 = 527291`"
(`:400-403`). Under the derived rule the same id pair is at
`603455488 + 3003 = 603458491`, so that arithmetic — the note's proof that a
`views/` bind mount maps without `podman unshare` — is right in method and wrong
in number. Left uncorrected like the rest of this register, but it is a real
contradiction between the two notes and the README rule, not a gap.

**Settled by** Whether the renderer accepts `"subid": "derived"` (or omits the
field) and computes it, or the README's rule stays prose that a human applies;
whether `deploy-system.sh` grows a check against the host's existing `/etc/subuid`;
and whether the renderer enforces the name range itself — refusing any `NNN`
outside `200 ≤ NNN ≤ 9999`, which is the only check that refuses both renderings
the entry's unchecked cases rest on (comparing `NNN` with the uid would refuse
neither: `u0_a0` at uid 10000 and `u0_a20000` at uid 30000 both satisfy
`uid = 10000 + NNN`).

**Start** once a compatibility layer exists — otherwise it is one branch in the
renderer's member loop that nothing calls.

### A9. `"subid": "auto"` or a hand-written range · partial

**Where**
[workload-provisioning.md › The declaration](../workload-manager/workload-provisioning.md#the-declaration),
[workload-provisioning.md › What has to be built, and what must not be](../workload-manager/workload-provisioning.md#what-has-to-be-built-and-what-must-not-be),
`quadronegro-render.py:196-215`,
[README.md › The name and the range are both derived](config/README.md#the-name-and-the-range-are-both-derived).

**What** The provisioning note's declaration uses `"subid": "auto"` and delegates
allocation to a ledger; the renderer requires `{"start": int, "count": int}` and
rejects a string with a type error the author will read as a bug. M5 settles what
the numbers mean — derived from the uid — but leaves the syntax split: the
provisioning note still shows `"auto"`, which the renderer still refuses.

**Settled by** M5's implementation branch: if the renderer derives, "auto" is the
natural spelling; if a human applies the rule, the note's example has to show the
computed pair.

**Start** once a compatibility layer exists — it is a one-line change to whichever
document loses.

### A15. The `u0_` prefix and the uid range have no definition · partial

**Where** [README.md › Payload users](config/README.md#payload-users)
(`u0_a200` / uid 10200),
[workload-isolation-and-egress.md › Minimum steps to start isolating](../androidfied-bazzite/workload-isolation-and-egress.md#minimum-steps-to-start-isolating)
(`u0_syncthing` / 10201),
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia)
(`promnesia` / 10204),
`quadronegro-render.py:174-179` (uid range 1000-59999, `USER_RE`).

**What** Three payload users, two conventions: `u0_a200` (with `u0_syncthing`
beside it) and a bare `promnesia`. The `u0_` prefix is Android's `u0_a…`, which
`multi-uid-data-access.md` uses as its model, and nothing said so.

**Settled (M5):** `u0_a<NNN>` for an Android-shaped payload uid, `10000 + NNN` with
`200 ≤ NNN ≤ 9999` (uids `10200`–`19999`), and the uid picks the subid range
arithmetically. So the prefix is load-bearing — it is the uid block, not
decoration — the range belongs to the rule rather than to the renderer's
1000–59999, and the examples are now wrong in a specific way: `u0_syncthing` fits
no block, and `promnesia` carries no block at all.

**Still open:** whether a payload that is _not_ app-shaped gets a second family
(`u0_s…` for services?) or all payloads take `u0_a<NNN>` regardless, and whether
the uids already cited in the notes (10201, 10204) are grandfathered or renamed.

**Settled by** Renaming or keeping those two examples, which is one paragraph in
whichever note owns each, and the renderer's `USER_RE` if a second family appears.

**Start** once a compatibility layer exists; the examples are unreachable until
then.

### A7. Three directory layouts for the pool's payload data · open

**Where** `config/quadlet/syncthing-data.volume:16` and siblings
(`/var/mnt/quadronegro/var/lib/<name>`),
[workload-provisioning.md › Worked example: promnesia](../workload-manager/workload-provisioning.md#worked-example-promnesia)
(`/var/mnt/quadronegro/workloads/<name>`),
[multi-uid-data-access.md › Idmapped views over subuid plumbing](multi-uid-data-access.md#idmapped-views-over-subuid-plumbing),
[multi-uid-data-access.md › and gid together, so neither side is left at overflow](multi-uid-data-access.md#and-gid-together-so-neither-side-is-left-at-overflow)
(`/var/mnt/quadronegro/views/<name>`).

**What** Three top-level layouts coexist: `var/lib/<name>` (what the four Quadlet
volumes bind), `workloads/<name>` (what the provisioning note's tmpfiles create
and its asserts check), `views/<name>` (what the multi-uid note's idmapped views
mount). `views/` is plausibly the view layer over `workloads/`, but `var/lib/`
is a third place and only the Quadlet files use it.

**Settled by** The layout, written once in the pool README, with the three
consumers pointing at it.

**Start** once a compatibility layer exists; then the Quadlet `Device=` lines
follow.

### A8. Payload homes: `/var/home/<name>` or `/var/lib/workloads/<name>` · open

**Where** `quadronegro-render.py:184-190`,
[README.md › Payload users](config/README.md#payload-users),
[workload-isolation-and-egress.md › Minimum steps to start isolating](../androidfied-bazzite/workload-isolation-and-egress.md#minimum-steps-to-start-isolating).

**What** The renderer refuses any home that is not `/var/home/<name>` or
`/home/<name>`, and the README gives the reason (the pool is never a home, so a
parked disk cannot take logind down). The isolation note's `sysusers.d` line
gives the workload user the home `/var/lib/workloads/u0_syncthing`, which the
renderer would reject. Both cannot be the rule; the renderer's reason is the
stronger one, but the isolation note is what a workload implementer reads.

**Settled by** The home path for payload users, recorded in one place, with the
isolation note's example corrected.

**Start** once a compatibility layer exists: a home exists only if some layer
publishes it.

## What can start now

Two tables and one paragraph. The split is by what the answer _changes_: entries
below need no answer before work begins, entries after them change what the work
produces, and the last line lists the few that need part of the corpus built
first.

**Nothing has to be answered first** (the answer changes only what the work says):

| Entry | Work                                                                                                                                         |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Y1    | Restore the three `§` characters, and decide whether the gate should check the convention                                                    |
| Y3    | State the toolchain: `command -v python3 cmp` preflight in both harnesses, and a `cmp` fallback or declared dependency in `deploy-system.sh` |
| Y4    | A repository `mise.toml` pinning shfmt/shellcheck/node so `lint.sh`'s `mise exec` resolves on any host                                       |
| Y6    | Make the deploy harness reachable from a gate once the Y3 preflight exists                                                                   |
| X1    | Stop claiming a shared declaration; add a comparison between the two member lists                                                            |
| A3    | Propagate `raid1` to the two notes that still say `RAID1c2`                                                                                  |
| A14   | Derive the park unit's mount-unit name, or declare the literal intentional                                                                   |
| A13   | Say which role `declarative-poc.json` has, and whether the harness should use it                                                             |
| O5    | Turn the renderer's refusals into a record, or fold them into d260                                                                           |
| Y2    | Gate leg that validates fenced JSON in the docs against the allocator's schema                                                               |
| M3    | One host session answering the ten questions (unblocks A2, A12, X4, A11)                                                                     |
| O3    | One live test of the shutdown inhibitor (confirms or narrows the README's claim)                                                             |

**Needs one shape decision, then it can start** (each decision is a paragraph and
a record, and several of them are the same decision):

| Entry | Work                                                                                                                                                            | After   |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| A6    | Which lifecycle is authoritative (systemd targets or allocator)                                                                                                 | —       |
| A12   | Which manager owns the writers                                                                                                                                  | M3      |
| M2    | What to delete: the renderer's `credential` field, the README's durable-copy bullets and the manifest's user credstore all describe a path that is now deferred | —       |
| A5    | Which credential store is authoritative, if any survives that deletion                                                                                          | M2      |
| A4    | Hardened mount options or not                                                                                                                                   | —       |
| M11   | What runs the allocator, and against which manager                                                                                                              | A6, A12 |

Five entries that were in this table are gone from it: M5, A7, A8, A9 and A15 all
describe a POSIX payload layer the storage core does not have, so they are
_Deferred to a compatibility layer_ — nothing starts on them, and nothing else
waits on them either. A1's row is gone for the other reason: [d260](../docs/d260-pool-is-named-quadronegro.md)
now reads `quadronegro` in its title and its Decision, so there is nothing left
to amend.

**Needs code before it can be written**: O1 and O2 (recomputed timeouts — O1's
verification step does not exist), M6 and M7 (assert kinds and the `.owner`
marker, once the decision behind them lands), M8 (the launcher, also A12), and
O4/O6 (schema hardening, which needs the mechanism that would apply it). M4, M9
and M10 have no table row on purpose: M4 and M9 are shape decisions nobody has
taken, and M10 is prose.

The load-bearing order is **M3 (host facts) → A6/A12 (which implementation and
which manager) → everything that renders or orders a unit**. M1 is out of the
chain entirely now: the owner's answer (continuous mount, manual LUKS unlock, the
btrfs filesystem as one UUID) settles when the pool is up and turns the parked
target into a maintenance boundary rather than a boot state, so nothing waits on
it and its enable is a convenience. Everything else in this register can be
answered without it, which is why the first table is longer than it looks: the
corpus is mostly blocked on one host session and one decision about who owns the
lifecycle.
