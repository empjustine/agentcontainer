---
id: quadronegro-gap-register-archive
type: module-design
status: done
title: "Quadronegro gap register — entries whose files were deleted"
parent: quadronegro
references: [quadronegro-gap-register, quadronegro, d265]
---

# Archived gap-register entries

On 2026-11-30 the pool deploy (`deploy-system.sh`), its harness, the nine
Quadlet units and the renderer were deleted: the pool was never going to be
rolled out from this repository as normal Quadlet units, and the rootful
`globalping-probe` is deployed by neither repository. Every entry below cited
one of those files, so it moved here as history rather than staying in the live
register. Their substance may still apply to the containers running on the host;
re-derive it against the host, not against this file.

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

### A1. `quadronegro` or `quadro-negro` · resolved

**Where** [d260 › Decision](../docs/archive/d260-pool-is-named-quadronegro.md#decision)
(the title too), `config/pool.json` (the `mountpoint` key),
`quadronegro-render.py:99-104`,
[quadronegro-at-home-design.md › Model and invariants](quadronegro-at-home-design.md#model-and-invariants).

**What** DR-054's title recorded `quadro-negro`; its own 2026-11-25 amendment
said the hyphen was wrong because systemd escapes `-` as `\x2d`, and every
artifact uses `quadronegro`. The renderer _rejects_ a hyphenated mount point,
citing DR-054 — which was the amendment, not the title, so a reader arriving at
the record first learnt the name that the code refuses.

**Settled by** The record moved into this tree as
[d260](../docs/archive/d260-pool-is-named-quadronegro.md) and was retitled on the way:
the title, `## Decision` and `## Consequences` all read `quadronegro`, and the
amendment stays as the account of why the hyphen went. Nothing here is left
unowned, so the entry carries no `Start`.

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
waits on them either. A1's row is gone for the other reason: [d260](../docs/archive/d260-pool-is-named-quadronegro.md)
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
