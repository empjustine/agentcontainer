---
id: quadronegro-pool
type: module-design
status: draft
title: "quadronegro: the pool declaration, its renderer and the derived units"
parent: quadronegro
references:
  - d260
  - d261
  - d263
  - multi-uid-data-access
  - quadronegro-at-home-design
  - quadronegro-gap-register
  - workload-provisioning
tags: ["storage", "pool", "systemd", "luks", "declaration"]
---

# quadronegro: the pool declaration, its renderer, and the two examples

This directory holds the pool's one declaration and everything derived from it:
the renderer that validates it, the deploy that installs the result, and the
annotated reference copies of the units that used to be hand-written. Read it
before changing a UUID, a mount point or a payload range, because no fact is
typed twice and the renderer rejects a declaration it cannot derive. The
reasoning behind the pool's shape is not here — [the candidate
design](../quadronegro-at-home-design.md) and [the gap
register](../quadronegro-gap-register.md) own it, and
[d260](../../docs/d260-pool-is-named-quadronegro.md) owns the name.

This directory holds **one declaration** and the **annotated reference copies**
of what used to be hand-written units. The installed units are generated, not
checked in:

| file                          | role                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `pool.json`                   | the host facts: mount point, filesystem UUID, LUKS members, payload users                    |
| `../../quadronegro-render.py` | validates the declaration and renders the system artifacts                                   |
| `../../deploy-system.sh`      | installs the rendered tree under `/etc` and `/usr/local/libexec`                             |
| `*.example`                   | reference copies with the reasoning; they are **not** installed and are no longer the source |

The `*.example` files stay because their comments are the rationale (why
`noauto`, why `BindsTo=`, why the parked target exists). When reasoning changes,
change it here and in the renderer; when a UUID or a range changes, change
`pool.json` only.

## The rule: facts are derived, never typed

Everything in `pool.json` is a fact about the machine. A UUID typed from memory
is a unit that fails to start, not a silent fallback — which is why the
declaration is validated strictly and why `plan` refuses a declaration it cannot
render.

### The LUKS members

```sh
# Which block devices are LUKS members, and which of them belong to this pool:
lsblk -o NAME,TYPE,FSTYPE,UUID,SIZE
sudo cryptsetup isLuks /dev/disk/by-uuid/<uuid> && echo "is LUKS"

# The members of a mounted btrfs filesystem, by their mapper names:
sudo btrfs filesystem show /var/mnt/quadronegro
#   Label: none  uuid: a95e1c63-2126-4d6c-b682-7dfbc2d1b631
#   	Total devices 3 FS bytes used ...
#   	devid    1 size ... used ... path /dev/mapper/luks-3ddf2a7e-...
```

Each `/dev/mapper/luks-<uuid>` is one `members[].uuid`. The `luks-` prefix and
the member name are derived (`luks-<uuid>`), not declared: two names for one
mapping is one name too many.

### The filesystem UUID

```sh
sudo btrfs filesystem show /var/mnt/quadronegro | head -1   # the uuid: field
findmnt -no UUID --target /var/mnt/quadronegro              # the same, while mounted
```

This is the **filesystem** UUID, not a member UUID. `What=/dev/disk/by-uuid/<fs>`
is what the mount unit uses, because a btrfs multi-device filesystem mounts from
any complete set of members and the member units are ordered separately.

Do not add a fourth candidate (the tracked `545db2db-...`) until
`cryptsetup isLuks` says it is a member of _this_ filesystem: a plausible UUID
in this file is a boot-time unlock attempt against an unrelated disk.

### The mount point and its unit name

```sh
systemd-escape -p --suffix=mount /var/mnt/quadronegro
# var-mnt-quadronegro.mount
```

The renderer computes the same name and refuses a mount point containing a
hyphen: systemd escapes `-` as `\x2d` in path-derived names, so a hyphenated
pool would put a backslash in every filename and every `after` edge
([d260](../../docs/d260-pool-is-named-quadronegro.md)).

### Payload users

> **Compatibility-layer reference only — nothing here applies to the pool today.**

The storage core is juntapanelas, byte-transparent object storage with an S3
consumer facade ([d263](../../docs/d263-juntapanelas-is-byte-transparent-object-storage.md)),
with the crypto layer separable beside it
([d264](../../docs/d264-gocryptfs-wire-is-a-separable-layer.md)); POSIX metadata is
discounted on purpose, and the workload side dropped its visible
mountpoints the same way: **the pool publishes no mountpoint**, and a workload that
needs a path mounts it itself. So there is no payload identity to create, no home
to hand out and no subid range to write until some compatibility layer offers POSIX
semantics — and none is proposed. What follows is the arithmetic such a layer
should start from, kept here because it was expensive to get right (M5 in the gap
register, where this whole section sits under _Deferred to a compatibility layer_).

`users` is empty today: every workload still runs as uid 1000. An entry is one
host identity, its scratch home, its groups, and a subid range:

```json
{
  "name": "u0_a200",
  "uid": 10200,
  "home": "/var/home/u0_a200",
  "groups": ["media-ro"],
  "subid": { "start": 603455488, "count": 65536 },
  "linger": true
}
```

The renderer refuses an overlapping range, a uid below 1000, a count under 65536
(rootless Podman needs at least a full 65536), and a home that is not
`/var/home/<name>` or `/home/<name>`. The last one is the load-bearing check:
the pool is never a home, because a parked disk would take logind,
`systemd --user`, Podman and ssh down together. A payload that wanted a path into
the pool would mount it itself, under its own home; `pool.json` only declares the
identity.

#### The name and the range are both derived

Two conventions, borrowed from this unit's own Android profile work
(`android-user-create-example.sh`, and [d252](../../docs/d252-androidfied-bazzite.md)
for the reasoning), so that neither number is
a decision anybody has to remember:

- **The name is `u0_a<NNN>` and the uid is `10000 + NNN`**, with **200 ≤ NNN ≤
  9999** — so payload uids run `10200`–`19999`. Android numbers app ids from
  10000, so `u0_a1`…`u0_a199` exist there; here they are **reserved**, and nothing
  may be created below `u0_a200`. The block starts at 10000 so payload ids never
  collide with the login users (1000–9999).
- **The subid/subgid range is `start = 524288 + (uid - 1000) * 65536`, count 65536**,
  for both `/etc/subuid` and `/etc/subgid` — a slice of the container uid window,
  indexed by the uid exactly as the androidfied script computes it. Derived, it
  needs no ledger file, cannot collide inside the declaration (the renderer
  rejects a duplicate uid), and cannot drift when entries are added, removed or
  reordered.

That arithmetic is why the example above changed. The range written here used to
be `524288`, which is **uid 1000's own slice** — the operator's — so the first
payload user would have taken the login account's rootless Podman range. For
`u0_a200` the derived start is `524288 + 9200 * 65536 = 603455488`, and for
androidfied's `u0_a301` it is `610074624`, the same number that script computes.

#### Neither window binds it; the name range does

Two ranges look like they bound the formula, and neither of them can:

- **systemd's container uid window** — `userdbctl` prints it as
  `524288`–`1879048191` (`0x00080000`–`0x6FFFFFFF`), the range a container's
  65536-aligned uid base may live in. Every valid payload sits inside it with room
  to spare: the lowest base is `0x23F80000` (`u0_a200`, uid 10200) and the highest
  `0x4A3F0000` (`u0_a9999`, uid 19999). The window would only start to bind at uid
  29663 — half again as far out as the naming rule's largest uid — so it is a fact
  about the arithmetic, not a bound on it.
- **shadow-utils' automatic allocation ceiling** — `SUB_UID_MIN 524288`,
  `SUB_UID_MAX 600100000`, `SUB_UID_COUNT 65536` in `/etc/login.defs`, in the same
  block as `UID_MIN 1000` / `UID_MAX 60000`. It bounds what `useradd` will _pick_
  for a new account, not what an `/etc/subuid` line may say — the same way
  `UID_MAX 60000` does not make uid 70000 invalid. Podman reads the file directly
  and never consults it. Every valid payload starts above it (`u0_a200` →
  `603455488`), so `useradd` can never hand out a slice a payload already holds.

The name range is what keeps both true, and that is the part nothing checks. The
renderer accepts any uid in 1000–59999 and never looks at `NNN`: a declaration for
`u0_a0` (uid 10000) or `u0_a20000` (uid 30000) renders without complaint. The
reserved band is the one that matters — `u0_a0` starts at `590348288` and `u0_a148`
at `600047616`, the last slice `useradd` can still pick. Those 149 names are exactly
the band the rule reserves; created anyway they would share the grid with the
host's own accounts, and only the account count would keep them apart. From
`u0_a149` up (uid 10149, base `600113152`) the two allocations cannot meet however
many accounts the host grows.

Two more things neither the convention nor the deploy checks: a range already
present in the host's `/etc/subuid` for a _foreign_ user, and reuse of a uid whose
payload was deleted (the derived range returns with it). The renderer's overlap
check only sees the declaration.

## The workflow

```sh
# 1. edit pool.json (UUIDs, members, users)
# 2. see exactly what would change, as the user who will run the deploy:
./quadronegro-render.py plan
#    new       0644 /etc/systemd/system/var-mnt-quadronegro.mount
#    changed   0644 /etc/crypttab
#    unchanged 0644 /etc/subuid
# 3. install:
sudo ./deploy-system.sh
```

`plan` is the same code path as the deploy's first step: rendering is
unprivileged and writes nothing outside `--out`, so a deploy can be read before
it is run. `--prefix DIR` stages the whole tree under `DIR` (targets included),
which is how the test harness runs the real script without root.

The deploy **installs**: it does not choose the pool's state.

```sh
systemctl start quadronegro-pool.target      # unlock (or adopt), mount, writers reach the pool
systemctl enable quadronegro-parked.target   # enter maintenance by name, not by memorised order
```

Both are operator decisions and both are printed by the deploy rather than
taken.

`quadronegro-pool.target` is never enabled: the two targets conflict. The parked
target is worth enabling as a **name for the maintenance window** — stop the
writers, then activate this instead of typing the close pass from memory. It is
not a boot state: nothing is mounted at boot, so the close pass is a no-op there
(the rendered unit says so in its own comment), and what keeps a reboot from
happening on top of a mounted pool is the shutdown inhibitor, not this target.

## Who opens the mapping

Either you, or systemd. Unlocking by hand before starting the pool is the normal
path, because the pool is opened while someone is at the machine, not at boot:

```sh
sudo cryptsetup open /dev/disk/by-uuid/<member-uuid> luks-<member-uuid>
systemctl start quadronegro-pool.target
```

The renderer makes that work rather than tolerating it. The mount's
`Requires=`/`After=`/`BindsTo=` name the **mapper device unit**
(`dev-mapper-luks\x2d<uuid>.device`, hyphens escaped like the mount name itself),
not the `systemd-cryptsetup@` unit that may have created it: a device unit appears
for whoever opened the mapping. Each unlock unit carries
`ConditionPathExists=!/dev/mapper/luks-<uuid>`, so on an already-open member it
stands down instead of failing on a busy device - and the mount does not notice,
because it was never waiting on that unit.

The `BindsTo=` follows the same rule in reverse: a member that disappears - a
cable, or `cryptsetup close` typed by hand - stops the mount before btrfs sees a
half-device.

## If the unlock ever stops being by hand: TPM2

The unlock above is by hand **by decision, not by omission**: sealing the pool
secret in the TPM was judged unreliable, because an atomic/ostree host moves the
measured boot state under its own updates and a sealed secret then needs the
escape hatch anyway — at the worst moment, during a boot that has to come back up.
A passphrase also keeps working through a cleared TPM, a firmware change and a
rebuilt machine. [Key custody](../../workload-manager/key-custody.md) carries the reasoning and
the limits; [the gap register](../quadronegro-gap-register.md) M2 records the
decision and what it leaves unowned.

What follows is therefore **a deferred option, not the direction**. It is kept
because a TPM2 keyslot is the one shape that puts nothing on the root partition
for an attacker who copies the disk, so if the judgement above ever changes this
is the procedure.

### The keyslot shape (no declaration change)

A LUKS2 keyslot can hold a secret sealed by this machine's TPM: the blob lives in
the LUKS header on the member itself, so the root partition holds nothing usable.

```sh
# 1. Is there a usable TPM2? Do not guess: a host without one is exactly the
#    case that silently degrades the other shape (below).
systemd-creds has-tpm2 && echo 'TPM2 available'

# 2. Enroll a token on each member. --tpm2-with-pin=yes is a recommendation
#    *inside this deferred option*: without it the pool unlocks unattended for
#    anyone holding the machine, which contradicts the rest of this directory.
for uuid in 3ddf2a7e-ca8a-42a7-be96-27cbdf1ca49b \
            1e062823-d885-40bc-a3c3-2f62f93a4f05 \
            09e568da-76c4-4dd9-8198-9be1c36aa223; do
	sudo systemd-cryptenroll --tpm2-device=auto --tpm2-pcrs=7 \
		--tpm2-with-pin=yes /dev/disk/by-uuid/"$uuid"
done

# 3. Verify: the token names its PCRs, and the passphrase keyslot is still there.
sudo cryptsetup luksDump /dev/disk/by-uuid/<member-uuid> | sed -n '/Tokens:/,$p'
sudo cryptsetup luksDump /dev/disk/by-uuid/<member-uuid> | sed -n '/^Keyslots:/,/^Tokens:/p'
```

Nothing else changes. `pool.json` keeps `"key": "none"`, the rendered crypttab
keeps `none  noauto`, and `systemd-cryptsetup` tries the LUKS2 token before it
prompts (`quadronegro-render.py` says so in the crypttab comment). The unlock
is still `systemctl start quadronegro-pool.target`, with a PIN entry instead of a
passphrase.

Keep the passphrase keyslot. It is the only way back in after a cleared TPM or a
firmware update that moved PCR 7, and `systemd-cryptenroll` leaves it alone
unless you ask it not to.

### The alternative: a TPM-bound credential (the renderer's `credential` field)

Only if a key file must stay in the flow — and it inherits the same judgement, so
it is an option, not a recommendation. The key becomes a keyslot, then the copy
that unlocks it is encrypted so that **this host and this TPM** are both needed:

```sh
sudo dd if=/dev/urandom of=/root/luks-<uuid>.key bs=64 count=1
sudo cryptsetup luksAddKey /dev/disk/by-uuid/<member-uuid> /root/luks-<uuid>.key
sudo systemd-creds encrypt --with-key=host+tpm2 --name=luks-key \
	/root/luks-<uuid>.key /etc/credstore.encrypted/luks-<uuid>
sudo shred -u /root/luks-<uuid>.key
```

Then declare it — `credential` and `key` are mutually exclusive, so the `key` field
goes away:

```json
{
  "uuid": "3ddf2a7e-ca8a-42a7-be96-27cbdf1ca49b",
  "credential": "/etc/credstore.encrypted/luks-3ddf2a7e-ca8a-42a7-be96-27cbdf1ca49b",
  "timeout_start_sec": 90
}
```

`./quadronegro-render.py plan` then shows a new drop-in per member carrying
`LoadCredentialEncrypted=luks-key:` and an `ExecStart=` that hands the decrypted
credential to `systemd-cryptsetup attach`, and `deploy-system.sh` installs it.

**`--with-key=host+tpm2` is not optional.** The default, `auto`, uses the TPM when
it finds one and falls back to the host secret alone when it does not — and the
host secret is `/var/lib/systemd/credential.secret`, on the root partition. A
credential made with `auto` on a host whose TPM was not detected is therefore
decryptable from exactly the disk copy this section is meant to defeat, and nothing
in the file says which kind it is. `host+tpm2` refuses to create the file instead.

**And check it, because the weaker file looks identical.** Passing the same key
requirement to `decrypt` makes the check a failure rather than a suspicion: a
credential made with `auto` on a TPM-less host stops here, a `host+tpm2` one does
not.

```sh
sudo systemd-creds decrypt --with-key=host+tpm2 --name=luks-key \
	/etc/credstore.encrypted/luks-<uuid> - | wc -c    # expect 64
```

That check exists only in this alternative. The keyslot shape above has nothing on
the root partition to verify.

### What this does and does not buy

- It defeats a stolen disk, **including** a copy of the root partition.
- Without `--tpm2-with-pin=yes` it does not defeat a machine-in-hand attacker: the
  TPM unseals for whoever boots it.
- PCR 7 moves when firmware, `db` or the kernel's Secure Boot state changes, and the
  token then refuses. That is a re-enrolment chore, not a data-loss event, because
  the passphrase keyslot is still there.
- Nothing here protects the key once it is unsealed and in RAM.

## Two homes, one name

The coding agent runs as a user called `deck` inside a container. That is **not**
the host account of the same name, and its home is disposable.

- `${HOME}` in `config/upkeep/quadronegro.json` (the dotfiles tree) is the
  **host** account's home -
  the one that runs `cryptsetup` and the upkeep manifest. It lives on `/var/home`.
- The durable copy of the key material is root-owned:
  `/etc/credstore.encrypted/luks-<uuid>`, referenced by the rendered
  `LoadCredentialEncrypted=` drop-ins. The manifest's user-level credstore is the
  interim/rollback copy, deliberately a second copy rather than the same file.
- The container's `$HOME` is scratch. Anything written there - including a
  credstore - is rebuilt, so it must never be the only copy of a key, and the
  pool is never chowned to that uid.

## Shutdown is refused while the pool is mounted

No unit may veto a shutdown transaction, so the refusal comes from logind:
`quadronegro-inhibit.service` holds
`systemd-inhibit --what=shutdown:sleep --mode=block` for as long as the mount is
up, and a graphical "Power Off", `loginctl poweroff` or the physical power key
is then **refused**, naming `quadronegro` and the reason in the session's dialog.

That is deliberate and blunt: it does not know which writer is busy, and it also
swallows the power button while the pool is mounted. Power off in this order
instead:

```sh
systemctl start quadronegro-parked.target   # close pass; fails loudly if a member will not close
```

The parked target `Requires=` the close pass, so a failure there leaves you in the
pool state with the mappings intact rather than "parked" over a busy mapper. If
the close pass fails while a container is still writing, stop the writers first
(`systemctl --user stop syncthing.service transmission.service` for the POC
Quadlet units).

Escape hatches, in order of preference: park; `systemctl stop
quadronegro-pool.target` (which drops the inhibitor, at the cost of the clean
close); `systemctl poweroff --force` twice; a five-second power-key hold.

**This lock is interim.** It is one holder for the whole mounted state because
today the writers are Quadlet units in the deck user manager, and Quadlet owns
their `ExecStart`. The target shape gives each payload its own declarative user
manager, and then each writer takes its own lock in its own `ExecStart` —
`systemd-inhibit` is an exec wrapper, so the lock's lifetime is exactly the
container's, it names the writer in the dialog, the power button works whenever
nothing is running, and no inhibitor unit exists at all.

## What gets installed, and why it is a renderer

| artifact                                                                                                          | why it cannot be hand-written                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `var-mnt-quadronegro.mount`                                                                                       | one `Requires=`/`After=`/`BindsTo=` line **per member's mapper device**, and the filesystem UUID                                    |
| `quadronegro-pool.target`, `quadronegro-parked.target`                                                            | the member unit names again, plus the mutual `Conflicts=`                                                                           |
| `systemd-cryptsetup@luks-<uuid>.service.d/quadronegro.conf`                                                       | one `TimeoutStartSec=` per member: the generated unit sets `TimeoutSec=infinity`, so a stalled disk otherwise holds the job forever |
| `/usr/local/libexec/quadronegro-park`                                                                             | the member list, twice (close, then verify)                                                                                         |
| `quadronegro-inhibit.service`                                                                                     | a `systemd-inhibit` block lock, interim: under the target shape it moves into each writer's own `ExecStart`                         |
| `/etc/crypttab`                                                                                                   | one `noauto` line per member, **merged** into a file the host also owns                                                             |
| `/etc/sysusers.d/quadronegro-users.conf`, `/etc/subuid`, `/etc/subgid`, `/etc/tmpfiles.d/quadronegro-linger.conf` | the identities and their ledger entries; the subid lines are the one place with no upstream executor                                |

`/etc/crypttab`, `/etc/subuid` and `/etc/subgid` are shared files, so the
renderer emits a **block** with `BEGIN`/`END` markers and the deploy replaces
just that block: foreign lines survive, a second run changes nothing, and the
existing file's mode is kept (`/etc/crypttab` is root-only on some hosts).
`sysusers.d` and `tmpfiles.d` get files of their own, replaced whole.

Three things follow from `/etc` being one copy per ostree deployment and not
storage: the tree is re-installed on every run (`cmp -s` decides
`unchanged`/`installed`), a rollback restores an older `/etc` and therefore
needs the deploy run again, and nothing here writes to `/var/lib`.

## Verifying on a real host

```sh
systemctl cat var-mnt-quadronegro.mount          # the rendered unit, as systemd sees it
systemd-analyze verify /etc/systemd/system/var-mnt-quadronegro.mount
systemctl start quadronegro-pool.target
findmnt -no SOURCE,FSTYPE /var/mnt/quadronegro   # /dev/mapper/luks-... btrfs
cryptsetup status luks-3ddf2a7e-ca8a-42a7-be96-27cbdf1ca49b
systemctl stop quadronegro-pool.target && systemctl start quadronegro-parked.target
ls /dev/mapper/luks-*                            # nothing of ours survives the close
systemd-inhibit --list                           # one entry while the pool is mounted
journalctl -b -u 'systemd-cryptsetup@luks-*'     # a failed unlock says which member
```

The failure modes are meant to be loud: a missing member fails the pool target
(not a degraded mount), a failed member stops the mount (`BindsTo=`, which
`Requires=` alone does not), and a mapping that survives the close pass fails
`quadronegro-park.service` instead of being cleaned up quietly.

## Tests

```sh
sh tests/deploy-system.sh
```

The harness runs the real `deploy-system.sh` against a staged prefix with fake
`systemctl`/`podman`/`systemd-sysusers`/`systemd-tmpfiles`: fresh install,
unchanged re-run, drift correction, foreign-line survival in `/etc/crypttab`,
the renderer's rejections, and the payload-user path. Nothing runs it for you —
`./lint.sh` does not know this unit's harness — so run it by hand before
changing the renderer or the declaration, and from this unit's root, since it
resolves the repository by `$0`.
