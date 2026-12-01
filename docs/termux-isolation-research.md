---
id: termux-isolation-research
type: architecture-design
status: done
title: "Termux isolation and workload-build research: what the Android device can actually isolate and build"
parent: architecture
references:
  [
    termux-build-audit,
    workload-sandboxing-prior-art,
    sandbox-helper-env-analysis,
    microvm-composition,
    d020,
    environments,
    coding-agent,
  ]
tags: ["research", "termux", "android", "isolation", "workloads", "build"]
---

# Termux isolation and workload-build research

This is a measurement record from the one Android device this fleet's Termux
host runs on: what isolates a workload there, what it takes to build and install
a single-workload application, what a shim can and cannot change, and what
proot, emulation and a full-system VM cost. Every claim was executed on the
device rather than inferred, which is the only reason it is worth a document —
the conclusions are mostly negative and a negative that was measured is the one
argument that stops the idea coming back. It is **not** a decision and it is
**not** this tree's runner contract: the workload API on a Linux host is
`docs/container-tooling.md`'s, and the manifest field section 12 argues for
belongs to the allocator that stayed in `~/dotfiles` (DR-061 kept that engine
whole). A reader deciding whether to add an isolation tier, a VM backend or an
APK-shaped deployment reads this before re-deriving it on a phone.

## How it landed here

Sections 12–17 are lifted verbatim from `docs/research/termux-orchestration.md`
in `~/dotfiles` (commit `f64cf75` plus that tree's December 2026 documentation
sweep). That note stayed because its subject — the upkeep allocator — stayed;
these six sections are workload and isolation research, which DR-061 assigns to
this repository, so they were extracted rather than rewritten. **The section
numbers are the dotfiles ones on purpose**: the dotfiles note's replacement
summaries and any historical `§12`–`§17` citation resolve unchanged.

They travel as one document because they are one measurement session on one
host; splitting them at a unit boundary would give six pages a reader has to
assemble back into "what the device can do".

## What each section settles here

- **§12 (isolation and privilege)** is the evidence behind every "a phone gives
  you no isolation tier" statement in `docs/workload-sandboxing-prior-art.md`
  and `docs/archive/sandbox-helper-env-analysis.md`: the app sandbox is the only
  kernel-enforced boundary, and Shizuku widens the perimeter rather than
  narrowing it.
- **§13–§14 (single-workload apps, shim and payload)** measure a deployment this
  tree does not build — no unit ships an APK — and the reason to keep the
  measurement is its verdict: only the payload needs building, and the shim is
  identity, not a boundary. `androidfied-bazzite/` solves the same question the
  other way (a Linux user profile per workload class), so a future device-side
  deployment starts by comparing it against §12's ladder rather than against an
  empty page.
- **§15 (conventional builds)** is the throughput answer to "can a real project
  be built on the device", with the number attached.
- **§16–§17 (proot, emulation, full-system VM)** are the price of the two escape
  hatches the tree rejected: proot was removed as a backend
  (`docs/archive/sandbox-helper-env-analysis.md`), and the VM backend is
  `docs/d020-libvirt-qemu-sandbox.md`'s assessment — section 17 measures it on the
  device instead of on a host, and `androidfied-bazzite/microvm-composition.md`
  owns the host-side VM design.

## 12. Isolation and privilege: Shizuku, a VM, and a second app

This section answers whether the gaps in §3.1, §4.5 and §11.3 can be bought back
without root — with ADB-graded access (Shizuku), with an emulated guest, or with
more apps. The short answer is that they can be bought back _partially and only
at the edges_: none of the three restores namespaces, cgroups or a fine-grained
jail, and two of them trade away safety rather than add it.

### 12.1 The privilege ladder, as measured

| what              | measured                                                                                                                                                     | consequence                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| capabilities      | `CapEff: 0000000000000000`                                                                                                                                   | **no capabilities at all** — no `mount`, no `chroot`, no `setuid`    |
| seccomp           | `Seccomp: 2` (zygote filter)                                                                                                                                 | a job can only _add_ a stricter filter, never remove one             |
| user namespaces   | `unshare -U` → **EINVAL**, `unshare -m`/`-p` → **EPERM**                                                                                                     | no `bwrap`, no `nsjail`, no unprivileged mount/pid namespace         |
| cgroup v1 control | `/dev/cpuset` and `/dev/stune` are `system:system 555`, `/sys/fs/cgroup` is `root:root 555`                                                                  | cpu/memory cgroup tuning is closed to apps **and** to the shell uid  |
| KVM               | `/dev/kvm` absent                                                                                                                                            | any VM is TCG (interpreted) only                                     |
| app-private data  | `/data/data` → EACCES                                                                                                                                        | other apps' private state is unreachable by any of the three options |
| external data     | `/sdcard/Android/media` readable, `/sdcard/Android/data` EACCES                                                                                              | as in §11.3                                                          |
| `cmd` surface     | `cmd deviceidle whitelist` answered, `cmd activity get-current-user` and `cmd appops get` threw SecurityException, and one probe **hung** without a deadline | a leak, not a door — and every `cmd` call needs a `timeout` wrapper  |

### 12.2 Shizuku: shell is not root, and it widens the perimeter

Shizuku (installed here as `moe.shizuku.privileged.api`, currently idle — no
`app_process` server running) starts a **uid 2000** service under the `shell`
identity over ADB, and an authorized app can ask that service to run
shell-level operations; the app itself gains nothing it did not declare.
Self-pairing is possible on this device (Android 11 has `adb pair`, and
`android-tools` 37.0.0 is packaged), but the session dies on every reboot and the
pairing port and code change each time.

What it would actually buy, and what it would not:

- **Buys (real):** the denied `/proc` files — `stat`, `uptime`, `vmstat`,
  `diskstats` — so load and I/O _could_ be sampled again, though per-job CPU
  attribution still would not exist; `cmd deviceidle whitelist +com.termux` and
  `am set-standby-bucket com.termux active`, which is the Doze risk from §1
  made manageable; `appops set com.termux MANAGE_EXTERNAL_STORAGE allow`, which
  is the §11.3 legacy-storage regression made recoverable; `cmd jobscheduler run`
  to trigger our own scheduled job early; and _reads_ of other apps'
  `/sdcard/Android/data` — performed inside the shell process and streamed back,
  so a copy rather than a path, and still not a manifest field.
- **Does not buy:** namespaces (the shell uid has no `CAP_SYS_ADMIN` either), any
  cgroup write (555 plus SELinux), mounts, an SELinux domain change, or other
  apps' private `/data/data`.
- **Costs:** the trust boundary moves outward. Today a compromise of Termux is a
  compromise of one app's sandbox; with Shizuku it is a compromise of shell-level
  capability — appops, installs, logcat, other apps' external data. For a
  question about _isolation_ that is the wrong direction, so it must be an
  opt-in for specific jobs, gated by a condition (a `rish` probe call), never on
  the critical path, and never silent.

Note the honesty boundary: the "buys" list follows from the Android permission
model, not from a live session on this device — Shizuku was installed but not
started during this probe. Everything in §12.1 is measured.

### 12.3 A TCG VM: containment of intent, not a security boundary

`qemu-system-aarch64` (11.1.3) and `qemu-utils` are packaged, so an Alpine
or Debian aarch64 guest is buildable. Without `/dev/kvm` it runs under TCG, and
on this SoC that means roughly 3–10× slower CPU, a 1–3 minute boot, guest RAM
carved out of the same ~1 GB the app has, and sustained load that a midrange
phone answers with thermal throttling. A 12 ms upkeep job inside such a guest
takes minutes; the VM is therefore _never_ an executor for the DAG.

Its boundary is better than proot's and worse than it looks: the guest sees only
its virtual disk and a SLIRP network, so a careless command cannot delete the
host's files — genuine protection against **intent**. But the enforcing entity is
the QEMU userspace process, running with the app's UID, no capabilities, no
namespaces and the same seccomp level; the device model is a large C surface with
a long CVE history. A guest that _tries_ to escape is attacking QEMU, from inside
the same sandbox as everything else. So: right for "run an untrusted toolchain or
an unknown binary with no shared folder", wrong to describe as a jail, and
useless against an attacker already inside Termux.

### 12.4 Several apps (or a second user): the only kernel-enforced boundary

Per-app UID separation plus a per-app SELinux domain, a private data directory and
a declared permission set is exactly the mechanism §12.1 shows is unavailable
inside one UID. Three ways to get more of it, in increasing strength:

- a **second terminal app** (a separate package, typically proot-based) — new UID,
  new `$HOME`, new prefix;
- a **self-built, renamed Termux APK** — you sign it yourself, no root involved,
  and get an independent sandbox with the same tooling;
- a **work profile or a second user** — a genuinely separate app sandbox that
  exists as a distinct identity, at the cost of profile-admin setup and switching.

The price is the same in all three: the shared `$HOME`, the shared `$PREFIX` and
therefore the whole dotfiles premise; several gigabytes of duplicated toolchain (the cost belongs to second
_terminals_; a purpose-built single-workload app is a few megabytes, §13);
and no `rsync` from one to the other except through shared storage, which is a
canal everyone can read anyway. It is the correct answer if the threat is "an
untrusted workload needs a different identity"; it is the wrong answer for "my
own jobs should not interfere", because the jobs are trusted code and what they
need is resource isolation, not identity isolation.

### 12.5 What actually substitutes for cgroups here

All measured, all unprivileged, all inherited across `fork`/`exec`:

- **`RLIMIT_AS` is enforced** — a 64 MB limit produced a `MemoryError` on a
  200 MB allocation, and `prlimit` can apply it to a child. That is the `mem`
  token made real: coarse (allocation failure rather than graceful throttling)
  but honest. `RLIMIT_FSIZE` caps a runaway write, `RLIMIT_CORE` is already 0,
  `RLIMIT_NOFILE` is 32768.
- **`chrt --idle 0` and `chrt --batch 0` work** — `SCHED_IDLE` is the closest
  thing to `cpu.weight` available here: upkeep never competes with the UI.
- **`taskset -c 0-3` works** — pin upkeep to the little cores and leave the big
  ones to whatever the user is doing.
- **`ionice -c 3` works** — idle I/O class, which matters precisely because the
  SD card is a FUSE view with no per-device throttling we can configure.
- **`setsid` + `killpg` (§3.3)** — the lifecycle half.
- **`PR_SET_NO_NEW_PRIVS` then a hand-written seccomp BPF filter** — the only
  syscall confinement available, since there is no `libseccomp` package and the
  zygote filter cannot be relaxed. Worth it only for a job running foreign code.
- **`proot` / `proot-distro` are not in this list** — ptrace path
  translation with no credential change is compatibility, not containment.

### 12.6 Verdict, and what it changes in the design

| option                                  | restores                                                                             | is it a security boundary?       | verdict                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shizuku (shell uid)                     | `/proc` stats, appops/deviceidle/standby grants, other apps' external data as a copy | no — it _widens_ the perimeter   | adopt narrowly and optionally: measurement, the storage-class guard, the Doze whitelist, early job trigger; condition-gated, never on the critical path |
| TCG QEMU guest                          | a foreign distro, and a filesystem/network boundary around _intent_                  | weak — QEMU's own bugs, same UID | only for untrusted toolchains; never a job executor                                                                                                     |
| second app / work profile / second user | a real UID+SELinux boundary, the platform's own                                      | **yes**                          | only if the workload is untrusted; costs the shared `$HOME` and gigabytes                                                                               |

Design consequence: an `isolation` field with three honest values — `shared`
(default), `hardened` (rlimits, `SCHED_IDLE`, affinity, idle I/O,
`no_new_privs`, optionally a seccomp filter), and `foreign` (a VM or a second app,
human-staged and condition-gated, never in the critical path). No value named
`sandbox` or `jail`: on this host those words would be false. And the framing
worth writing down is that Android has already provided the only real boundary —
the app sandbox — and every job in the DAG lives _inside_ it; what is left to
engineer is exhaustion and accident, not adversary containment.

## 13. Building single-workload apps on the device

Whether the `foreign` level from §12.6 can be produced on the phone itself, with
no PC and no root: yes, with one missing input and one honest cost. The measured
state of the toolchain is better than expected, because a JDK is already here.

### 13.1 The toolchain, measured

| tool                                                              | state                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `java`, `javac`, `keytool`                                        | **installed** — OpenJDK 21.0.13.1, with 25.0.5.1 beside it                     |
| `aapt2`                                                           | absent from disk, **in the index** (964 KB)                                    |
| `d8`                                                              | absent, **in the index** (14.7 MB); depends on `openjdk-21`, already installed |
| `apksigner`                                                       | absent, **in the index** (1.1 MB); same dependency                             |
| `zipalign`, any `android-sdk*`/`build-tools`, `gradle`, `kotlinc` | **not in the index at all**                                                    |
| `termux-open`, `am`, `pm`, `cmd`                                  | present                                                                        |

So the missing download is roughly 17–20 MB including aapt2's C dependencies — not
another JVM. Costs measured on this device: JVM start **0.24 s**; a trivial
`javac --release 8` **2.16 s**; a 2048-bit `keytool` keystore **2.33 s**
(2.5 KB, mode 0600). Consequence: this is a five-command shell script, not a
Gradle project, and Java only. `--release 8` still works on this JDK (with
obsolete-option warnings), which matters because the Android-28-era API is a Java
8 subset.

### 13.2 The one missing input: android.jar

Measured: `/system/framework` is world-readable, but `framework.jar` is **dex
only** (34 entries, 5 `classes*.dex`, **0** `.class` files), and no
`android*.jar` exists anywhere under `$PREFIX`. A compiler needs signatures, so:

1. **hand-written stubs** for the handful of APIs used, compiled once and passed
   only as `-classpath` (only `src/` becomes dex). A broadcast receiver plus a
   foreground service is about ten classes;
2. **one `android.jar`** (~20 MB) fetched once from a mirror — bandwidth, no
   maintenance;
3. build off-device, which is exactly what the question wants to avoid.

Option 1 has a second value: the stub directory is an exact statement of the API
surface the app depends on, which is what you want for something that must survive
a platform bump.

### 13.3 The build, start to finish

    keytool -genkeypair -keystore ks.jks -alias a -keyalg RSA -keysize 2048 \
        -validity 10000 -dname CN=upkeep
    javac --release 8 -classpath stubs.jar -d out src/*.java
    aapt2 link -o unsigned.apk -I stubs.jar --manifest AndroidManifest.xml
    d8 --min-api 28 --lib stubs.jar --output dex out
    apksigner sign --ks ks.jks --out app.apk unsigned.apk

Estimated 6–12 s per build, of which 2.2 s is measured (`javac`) and ~0.5 s is JVM
startup; `d8` and `apksigner` are unmeasured here. N apps are N builds from one
template with a different package name and action, plus one install each.
`zipalign` is not packaged: `aapt2` output is usually installable, and if the
installer objects, the 4-byte alignment of `resources.arsc` has to be done by hand —
a small, well-understood wrinkle rather than a blocker.

### 13.4 Two platform rules that decide the shape

- **`exec` is a targetSdk decision.** Apps targeting 29+ may not `execve` files in
  their own data directory. That is why Termux pins itself low, evidenced here by
  every binary under `$PREFIX` running. So a workload app that bundles a static
  aarch64 binary (Go with `CGO_ENABLED=0`) must target 28 — which installs fine on
  Android 11 and will not forever (newer Androids refuse very low targets; Play
  wants 34+, though sideloading is what this is).
- **Android supplies the supervisor §4.3 says Termux cannot have.** A `Service`
  plus `JobScheduler` plus a `BOOT_COMPLETED` receiver buys OS-level restart,
  constraint-aware scheduling, a per-app battery exemption and crash isolation.
  That is the real payoff, and it reframes the architecture: Termux becomes the
  _planner_ (`plan`), and `foreign` jobs are executed by apps that Android
  supervises.

### 13.5 Installing without root

- `termux-open app.apk` (present) hands the APK to PackageInstaller through
  Termux's FileProvider: one tap per app, after a one-time "install unknown apps"
  grant for Termux.
- **`pm install` cannot work from the app**: installing needs
  `INSTALL_PACKAGES`, which only the shell and root identities hold. That is the
  documented requirement, not a measurement — the probe fails earlier, at "unable
  to open file".
- With Shizuku or self-adb, `adb install -r` makes installs _and updates_
  scriptable. This is the first place in §12 where shell-graded access buys
  something structural rather than diagnostic.
- Updates must come from the **same signing key**, so the keystore is the app
  fleet's identity: one per app or one per fleet, and never in the repository.

### 13.6 Talking to it, and what the channel leaks

- `am broadcast` **works from inside the app** — measured, "Broadcast
  completed" — and supports `--include-stopped-packages`, which the first trigger
  after install needs, because a never-launched app receives no broadcasts.
- Across UIDs there is no shared `$HOME`. Realistic channels are an exported
  receiver, a localhost socket with a bearer token, and shared storage. A
  `protectionLevel="signature"` permission is unavailable unless the workload app
  shares Termux's signing key, which we do not control; and `content` (the shell
  helper for provider calls) is not installed, so a `ContentProvider` cannot be
  driven from the shell at all.
- Therefore the trigger must be **safe to receive from anyone**: argument-free
  ("run your own job"), idempotent, rate-limited, with every secret kept on the
  Termux side. That also decides which jobs may be foreign — media/ZIM sync and
  cache pruning yes; anything touching `~/.ssh` or the keystore no.

### 13.7 What it buys, and what it does not

Buys: a real UID + SELinux boundary (the only kernel-enforced option in §12.4, at
a few megabytes instead of gigabytes), OS supervision and scheduling, a separate
LMK victim, its own permission set and Doze exemption.

Does not buy: cgroups or memory caps (LMK still rules), a shared filesystem,
secrets, or DAG _ordering_ across apps — Termux stays the planner, and a workload
app can only report back by writing to shared storage or posting a notification.

Cheaper 80 %: `android:process=":w"` inside one app gives a separate address space
and a separate LMK target with no build complexity — and no security boundary at
all, since the UID and the SELinux domain are unchanged.

### 13.8 If adopted, what lands here

An `apk/` directory with a five-command `build.sh` taking `PKG=`, the `stubs/`
sources (the API surface as documentation), one manifest template (target 28, no
launcher activity, exported receiver plus foreground service,
`RECEIVE_BOOT_COMPLETED`), a git-ignored keystore path, and one paragraph fixing
the trigger contract. The manifest gains a `foreign` target naming the shim package, an
action and a payload id (§14), and `plan` marks the install as a human step — the same shape as the
`staged/` convention in §11.3.

Honesty note: no APK was built or installed in this session. Every package,
version and timing above is measured; the build sequence itself is the standard
one and is unverified end to end here.

## 14. Shim and payload: only the payload has to change

The question is whether each workload app must be _compiled_ locally, or whether a
fixed launcher can carry a swappable payload — a UEFI-shim arrangement where the
shim is built once and the payload is data. Measured answer: **yes, and the split
is cleaner than the shim analogy suggests, except at one specific point** (payload
verification, §14.4).

### 14.1 The four costs, separated and measured

| what changes                           | what must run                                        | measured                                                                                             |
| -------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| the shim's Java code (once, ever)      | `javac` + `d8`                                       | 2.16 s for a trivial class; `d8` unmeasured                                                          |
| the shim's manifest/resources (rarely) | `aapt2 link` (+ `d8` only if the code changed)       | unmeasured                                                                                           |
| **a new payload inside the APK**       | repack + `apksigner` — **no javac, no d8, no aapt2** | `zip` is **absent** from the device (measured), so repack with `python3 -m zipfile` or install `zip` |
| **a new payload outside the APK**      | nothing on the APK at all                            | file copy + hash                                                                                     |

The Java half is therefore a one-time cost, and the _repeat_ cost is a payload
build. Measured on this device with `CGO_ENABLED=0 GOOS=android GOARCH=arm64
GOGC=50 -p=2 -trimpath -ldflags='-s -w'`:

| payload            | cold build | warm rebuild   | size    | NEEDED entries       |
| ------------------ | ---------- | -------------- | ------- | -------------------- |
| hello (`fmt` only) | **27.6 s** | **1.7 s**      | 1.77 MB | **0** — fully static |
| `net/http` touch   | **44.0 s** | (not measured) | 3.80 MB | 0                    |

Zero `NEEDED` is the important number: a Go static payload has no libc, no
`$PREFIX` path and no bionic version skew, so it runs from any directory that
permits execution, in any app's sandbox, forever.

### 14.2 The one hard constraint: the card is noexec

Measured mount options: the SD card, emulated storage, `Android/data` and
`Android/obb` are all `nosuid,nodev,noexec`. A payload **cannot be executed from
the card**. So the shim's load step is real work, and it is the analogue of the
ESP: read the payload from shared storage, optionally verify a hash, copy it into
the shim's own `filesDir` (executable only while the shim targets 28, §13.4),
`chmod 700`, then `execve`. `nosuid` also means no setuid trick can ever matter,
and the payload inherits the shim's UID — the shim's identity _is_ the payload's
identity, which is exactly the relationship a shim has with what it loads.

### 14.3 Three payload tiers, measured

| tier              | artifact                                                                        | needs                   | caveat                                                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **script**        | text plus `/system/bin/sh` (310 KB, present) and `/system/bin/toybox` (present) | nothing                 | only toybox's command set; no compile, no sign, no install                                                                                                                                                                                                           |
| **static native** | Go with `CGO_ENABLED=0`, 1.8–3.8 MB, 0 `NEEDED`                                 | `go` 1.27.4 (installed) | prefix-free and self-contained; the sane default                                                                                                                                                                                                                     |
| **bionic C**      | `clang` 21.1.8, target `aarch64-linux-android24`                                | nothing extra           | **dynamic only**: `clang -static` fails (no `crtbegin_static.o`, no `libc.a`), and the output carries `RUNPATH=$PREFIX/lib`, so it must need _nothing but_ system libraries (`libc`, `libdl`) — any libc++ use breaks inside a shim that cannot read Termux's prefix |

So the "clang + bionic" idea is real but constrained: a libc-only C payload works
(5.7 KB for the probe, `NEEDED` = `libdl.so`, `libc.so`, both from `/system/lib64`), and
anything above that has to be Go or a script. `/system/bin/dalvikvm` also exists,
so a _dex_ payload tier is conceivable, but it would need `d8` and probably a
permitted SELinux domain — recorded as untested, not as available.

### 14.4 The shim is not a shim where it matters

- **Identity: the analogy holds.** Package name + signing key + UID + granted
  permissions are verified by PackageManager at install; updates require the same
  key, so the shim is the stable thing and the payload is data.
- **Verification: it breaks.** Nothing in Android checks a file the shim execs.
  A UEFI shim verifies its payload against a second key; here the chain of trust
  ends at the APK, and the payload is accepted because it exists. A pinned hash —
  hardcoded in the shim, or in a manifest Termux writes — restores the _accident_
  half of that guarantee and none of the adversary half: whoever can write the
  card can write a payload and its hash.
- **Revocation and rollback: absent.** No SBAT, no anti-rollback, no measured
  boot; an uninstall/reinstall yields a **new UID**, drops every grant, and wipes
  `filesDir`. So the shim must be installed once and only ever updated in
  place — which also means the keystore is a permanent, unbackuped asset (§13.5).

### 14.5 What this changes in the plan

- The install tap disappears from the per-workload cost: **one shim per device**,
  then N payloads are file copies. §13.5's friction survives only for the first
  install and for shim revisions.
- Payload delivery becomes DAG work that Termux can do itself: build → hash →
  copy to the card → notify the shim. It is a `disk` job plus an `extdisk` job,
  not a build-and-install ritual.
- The result channel becomes mandatory, and cheap: the shim writes exit code,
  duration and its own `wait4` peak RSS as JSON into shared storage, and the
  planner reads it — the same `staged/` direction as §11.3, reversed.
- The manifest's `foreign` target names **one shim package, one action and a
  payload id** rather than a package per workload — one target type, N payloads.
- The residual cost is disk, not CPU: the shim's `filesDir` copy means 2–4 MB
  of app data per payload while it runs (the card stays the master copy).

### 14.6 Cross-compilation: exactly one ABI, and what "valid" means

Measured, because "can this host emit a valid cross-compiled payload" turns out to
be ABI-dependent rather than toolchain-dependent.

| what                                                                                  | result                                                                                            |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `clang --target=armv7a-linux-androideabi30 -c` / `--target=x86_64-linux-android30 -c` | **compile OK** — the objects are correct (`Machine: ARM`, `X86-64`)                               |
| **link** the same for armv7 / x86_64                                                  | **fails** — no `libclang_rt.builtins.a` for x86_64, no `libunwind.a` for armv7                    |
| **link** for the native ABI, any API level                                            | **OK for 21, 24, 28, 30, 33** — 5.8–5.9 KB, `NEEDED` always just `libdl.so`, `libc.so`            |
| Go pure static `GOOS=android GOARCH=arm64`                                            | **OK** — 27.6 s cold, 1.77 MB, 0 `NEEDED`                                                         |
| Go pure static `GOARCH=amd64 / 386 / arm`                                             | **refused**: "requires external (cgo) linking, but cgo is not enabled" (0.09 s)                   |
| Go **with cgo**, arm64                                                                | **OK** — 15 s, 1.60 MB, but **dynamically linked** (`libdl.so`, `libc.so`, `RUNPATH=$PREFIX/lib`) |
| Go with cgo, armv7                                                                    | **fails** — no `libunwind.a`                                                                      |

So: this host can produce runnable Android artifacts for **exactly one ABI,
arm64-v8a** — the one the device is. It can _compile_ objects for the others but
not _link_ them, because the missing pieces are per-ABI linker runtimes
(`libclang_rt.builtins.a`, `libunwind.a`) rather than headers or a sysroot, and
Termux ships them only for its own ABI. Go obeys the same limit for a different
reason: `android/arm64` links internally and is genuinely prefix-free, while every
other Android port demands cgo and external linking, which then dies on the same
absent runtimes. Adding `cgo` on arm64 works but converts a static payload into a
dynamic one, so the static Go build stays the default.

The API level is a **`--target` flag, not a sysroot**, and does not restrict
linking: 21 through 33 all link against the same header set (android24) and differ
only in size. A newer symbol is therefore a _runtime_ risk that the compiler
cannot catch — which is an argument for keeping payloads to plain POSIX calls.

One consequence worth stating plainly, because it dissolves the question: **an APK
is ABI-neutral**. `aapt2`, `d8` and `apksigner` are Java, and a shim whose payload is
a _file_ carries no `lib/<abi>/` directory at all, so there is no such thing as a
cross-compiled APK here — the shim is universal and the payloads are per-device
artifacts. That is also the escape hatch for other ABIs: a **script** payload needs
only `/system/bin/sh` and is ABI-free, so an x86_64 Android (emulator, VM) can run
the same fleet with script payloads even though this host cannot build a native
one for it.

### 14.7 As an NDK, and what "a typical app" would need

Two questions with different answers: a **partial NDK for one ABI — yes**; a
**typical Java/Kotlin app with native dependencies — no**.

**JNI libraries, measured.** `jni.h` is present (`$PREFIX/include/jni.h`, from the
JDK), so a real JNI library can be produced here:

| what                         | result                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| C JNI, `clang -shared -fPIC` | **5.4 KB**; `NEEDED`: `libdl.so`, `libc.so`                                                    |
| C++ JNI (`std::string`)      | **42.9 KB**; `NEEDED`: `libc++_shared.so`, `libdl.so`, `libm.so`, `libc.so`                    |
| `-static-libstdc++`          | **fails** — no `libc++.a` or `libc++abi.a` is shipped, and the flag resolves to `-lc++_shared` |

Both carry `RUNPATH=$PREFIX/lib`, which is a Termux artifact to strip before shipping.
The C++ case needing `libc++_shared.so` is not a defect: NDK apps bundle it in
`lib/<abi>/` anyway, and `libc++_shared.so` is present here (1.42 MB). Whether
Termux's copy is ABI-compatible with what an app expects from the NDK is untested.

**The "typical app" toolchain, sorted by where it actually stands.**

| part                                                                                                 | state                                                                                                   |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `java`, `javac`, `keytool`                                                                           | installed                                                                                               |
| `aapt2` 964 KB, `d8` 14.7 MB, `apksigner` 1.07 MB, `zip` 3.0, `cmake` 11.2 MB, `ninja` 84 KB, `make` | in the index, not installed (this corrects §14.1 on `zip`: absent _installed_, available _installable_) |
| `gradle` **132.6 MB**, `kotlin` **87.7 MB**                                                          | in the index; both depend on `openjdk-21`, which is installed                                           |
| `sdkmanager`, `android-sdk`, `build-tools`, `platform-tools`, any NDK, AGP                           | **not in the index and not obtainable from apt at all**                                                 |

The wall is therefore not the compilers. It is, in order:

1. **AGP and the SDK** live on Google's Maven and dl.google.com — the Android Gradle
   Plugin, the `compileSdk` platform jars and build-tools have no apt package. A
   Gradle build without them is a Gradle build of nothing.
2. **Memory.** Measured: the JVM's ergonomic `MaxHeapSize` on this device is
   **945 MB** (it tracks `MemAvailable`, ~1.06 GB now). Gradle plus AGP conventionally
   wants 1.5–2 GB and `kotlinc` alone wants most of a gigabyte; this is the same OOM
   wall that forced `-p=2 GOGC=50` for Go, one layer up.
3. **Host architecture.** Official NDK releases ship **x86_64-linux** host binaries
   (an inference from the NDK's layout — there is no NDK here to inspect), which
   cannot execute _natively_ on aarch64 Android — though §15.2 shows they do run
   under qemu-user at roughly twice the cost; and per §14.6 the per-ABI linker
   runtimes are missing anyway, so arm64 is the only linkable target.

Then the distinction the question actually turns on:

- **Prebuilt `.so` dependencies** — the common case, four ABIs from Maven — are
  never _built_; they are **bundled**, and `arm64-v8a` alone is enough for one device.
  No NDK required.
- **Source dependencies** (ffmpeg, openssl, libpng) must each be cross-built against
  a sysroot. Against the Termux sysroot they come out linked to `$PREFIX` — usable
  from the shell, **not** loadable in an app sandbox — so this is precisely where
  "random native dependencies" stops.
- **Kotlin** is the one JVM-side door still ajar: 88 MB, then `kotlinc` on
  `openjdk-21` against a 945 MB ceiling — tight but conceivable for a dependency-free
  file. What Kotlin is normally _for_ (coroutines, KSP, kapt) needs Gradle and is out
  of reach.

So the reachable ceiling is a **dependency-free, Java-only, arm64-only** app, which is
exactly the shim of §14 and nothing beyond it. The "typical app" needs three things
this host lacks — Maven/SDK artifacts, two gigabytes of heap, and an x86_64
toolchain — and §15 measures that all three are obtainable rather than impossible.

### 14.8 Verdict

Only the payload needs building, and even that can be a shell script: script tiers
need nothing, Go static tiers cost 1.7 s warm and 2–4 MB, and clang/bionic is
limited to libc-only C because this host has no static bionic. The shim's Java
half is compiled once for the life of the device. What the analogy gets wrong is
verification — the shim loads what it finds — and what it gets right is identity:
the APK signature is the only thing that cannot change without a reinstall and a
new UID.

## 15. Can a conventional application be built here, slowly?

"Conventional" means what Android Studio produces: Gradle + AGP + the SDK +
Maven-resolved dependencies + Kotlin, with native code optionally via the NDK.
The answer is **yes in principle, no in comfort**, and — after measuring each wall
rather than assuming it — the environment is **not architecturally too restrictive;
it is resource-restrictive**. Three things I had marked as hard stops turn out to be
soft. §14.7 is corrected accordingly.

### 15.1 The audit, artifact by artifact

| component                                                         | source        | host arch           | state here                                       |
| ----------------------------------------------------------------- | ------------- | ------------------- | ------------------------------------------------ |
| JDK 21 (`java`, `javac`, `keytool`)                               | apt           | aarch64             | **installed**                                    |
| Gradle 9.9.2 (132.6 MB)                                           | apt           | Java                | installable                                      |
| Kotlin 2.4.21 (87.7 MB)                                           | apt           | Java                | installable                                      |
| `aapt2` 16.0.0.4-4 (964 KB)                                       | apt           | **aarch64 build**   | installable                                      |
| `d8`, `apksigner` 37.0.0 (14.7 / 1.07 MB)                         | apt           | Java                | installable                                      |
| `cmake` 4.5.1, `ninja` 84 KB, `make`                              | apt           | aarch64             | installable                                      |
| `adb` (android-tools 37.0.0p1-3, 2.37 MB)                         | apt           | aarch64             | installable                                      |
| **`android.jar` / platform-30** (~60 MB)                          | dl.google.com | **pure data**       | fetchable                                        |
| **AGP, R8, kotlin-gradle-plugin, transitive Maven** (~150–400 MB) | Google Maven  | Java                | fetchable                                        |
| **build-tools natives** (`zipalign`, `aidl`, `aapt2`)             | dl.google.com | **x86_64 ELF**      | runnable under qemu (§15.2), or replaced (§15.3) |
| **NDK r26+** (2–3 GB)                                             | dl.google.com | **x86_64 ELF only** | runnable under qemu (§15.2), unverified          |
| `sdkmanager`                                                      | cmdline-tools | bash + jar          | fetchable, arch-neutral                          |

Nothing in that table is _missing_ in an unfixable way. The only genuinely native-host
dependencies are the build-tools and NDK binaries, and those are the ones §15.2 tests.

### 15.2 The three walls, each measured and each downgraded

**Wall 1 — network: reachable, fast, and merely volumous.** `curl -sI` against
`dl.google.com/android/repository/repository2-3.xml` returned **HTTP/2 200 in
0.30 s**. So the SDK and Google Maven are not blocked or slow to answer; the cost
is quantity — roughly 0.5–1 GB for a first conventional build including an NDK.
That is a bandwidth-and-expiry problem (already a known constraint on this device),
not an architectural one.

**Wall 2 — host architecture: not a wall at all.** `qemu-user-x86-64` 11.1.3 is in
the index (571 KB download, 2.26 MB installed; pulls `glib`, `libgnutls`, `libpixman`,
`libdw`, `libandroid-shmem`). Measured end to end: a static x86_64 Linux binary was
built here with Go (`GOOS=linux GOARCH=amd64`, **24.4 s**, 1.51 MB), refused by the
kernel natively (the shell tried to parse it), and executed by
`qemu-x86_64 ./hello-amd64` in **0.365 s wall including emulator startup**, printing
"running: linux/amd64". Emulation is also _correct_ and cheap on compute: an
identical integer benchmark ran **1.9× slower under TCG on one run and 4.4× on
another**, with the same result hash; core placement between the 4× A53 and 4×
A73 clusters dominates the spread, so read it as 2–5× (§16.2 has the
controlled four-way comparison). So the NDK's x86_64 clang,
`zipalign` and `aidl` are executable here. Compiler workloads will cost more than that
(process spawns, I/O, multithreading), but the plausible range is **2–5×**, not
the order of magnitude that would make it pointless. Not measured: clang itself,
because no NDK is present.

**Wall 3 — memory: tight, not prohibitive.** `-Xmx1400m` is honoured (the JVM is not
clamped by `MemAvailable`), and a JVM held **600 MiB live in 1.7 s** with 1.19 GB of
swap still free afterwards. One earlier probe OOM'd at 512 MiB inside a 900 MB heap,
which is G1 humongous-allocation fragmentation (1 MiB arrays land on region
boundaries), not a device limit — so heaps must be sized generously, not minimally.
The real ceiling is what the LMK will tolerate for the _whole_ process group, which
is why §7 keeps builds serial and `GOGC` low for Go.

### 15.3 What a conventional build would actually require

1. `pkg install gradle kotlin aapt2 zip ninja cmake` — 132.6 + 87.7 MB plus a few
   hundred kilobytes; `unzip` is already present.
2. An SDK directory assembled by hand: `platforms/android-30/android.jar` from
   dl.google.com (data only), and `build-tools/<ver>/` populated with the apt `aapt2`
   plus jars for `d8` and `apksigner`. AGP can be pointed at an external aapt2
   (the `android.aapt2FromMavenOverride` property exists for exactly this, unverified
   here). `zipalign` may not even be needed: modern AGP aligns through its own
   Java zip implementation rather than the old native tool — an inference, and the
   fallback is a 40-line Python aligner.
3. AGP + R8 + the Kotlin plugin from Google Maven, plus whatever the project's
   dependencies pull in. This is the bulk of the traffic and the bulk of the risk.
4. `gradle.properties` tuned for one slow device:
   `org.gradle.jvmargs=-Xmx1500m -XX:MaxMetaspaceSize=512m`,
   `org.gradle.workers.max=1`, `org.gradle.parallel=false`, and Kotlin's
   incremental compilation off to avoid a second daemon.
5. Kotlin specifically may need to run under emulation or be dropped: 87.7 MB plus
   a compiler that wants most of a gigabyte, inside the same heap as Gradle.

Predicted, and clearly marked as prediction: **20–60 minutes for a first build** on a
warm enough link, **2–5 minutes incremental**, **1.2–1.6 GB RSS** — which is exactly
where the LMK starts taking an interest. Painful, not impossible.

### 15.4 Verdict by class

| class                                | verdict                               | basis                                                                                                                                      |
| ------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| dependency-free Java shim            | **yes — measured**                    | §13, §14                                                                                                                                   |
| conventional app, no native code     | **probably yes, slowly — unverified** | all three walls downgraded; needs ~0.5 GB of traffic and a 1.5 GB heap                                                                     |
| conventional app with NDK-built deps | **yes in principle, painfully**       | x86_64 toolchain only under qemu (1.9× measured on compute), arm64-only linking (§14.6), per-dependency sysroot builds still the long pole |
| multi-module Kotlin with kapt/KSP    | **no practical chance**               | annotation processing + Kotlin daemon + AGP in one 1.5 GB heap on a phone that swaps at 2.6 GB                                             |

### 15.5 Is this environment too restrictive?

**Not architecturally.** Every piece a conventional build needs is either data
(`android.jar`, Maven jars), an apt package (`gradle`, `kotlin`, `aapt2`, `cmake`, `adb`),
or an x86_64 ELF that runs under a 571 KB emulator at about twice the cost.
What differs from an average mobile build environment is not capability but
**throughput and headroom**: a typical workstation has 4–8 x86_64 cores, 16–32 GB of
RAM and a warm Gradle cache; this device has 8 slow ARM cores, ~1 GB available,
2.6 GB of swap, a cold cache and a metered link. The honest delta is _hours per
build and hundreds of megabytes per attempt_, on a device whose LMK is one bad
compile away from killing the terminal that started it.

The one place the environment is genuinely restrictive is the one that started this
whole thread: there is no native toolchain for anything but arm64 (§14.6), and no
official NDK that runs unemulated. That is a real limit — it just costs 1.9×, not
impossibility.

### 15.6 What would settle it empirically

1. `pkg install gradle aapt2 zip` (≈135 MB).
2. Fetch `platforms;android-30` (~60 MB) and AGP + R8 from Google Maven.
3. A single-module "hello" project, no Kotlin, with
   `android.aapt2FromMavenOverride` pointing at the apt `aapt2`.
4. `gradle --no-daemon --max-workers=1 assembleDebug` with the §15.3 heap settings.
5. Record: wall time, peak RSS, whether the daemon survived, and whether the
   resulting APK installs via `termux-open`.

If step 5 passes, "conventional app: yes, slowly" moves from inference to
measurement, and the cost is one afternoon and about 200 MB of traffic.

## 16. Emulation, proot, and the price of a "POSIX arm64 environment"

The question — would emulating a POSIX arm64 environment beat proot, and is the
x86_64 emulation necessary — has a crisp answer once the three options are measured
side by side on this hardware. All four configurations ran the _same_ Go program:
a 300-million-iteration integer loop, then 20 000 `stat` calls.

| configuration                                  | cpu loop | 20k syscalls | vs native (cpu / syscall) |
| ---------------------------------------------- | -------- | ------------ | ------------------------- |
| **native arm64** (baseline)                    | 0.330 s  | 0.289 s      | 1.0× / 1.0×               |
| **proot** (same ISA, ptrace path rewriting)    | 0.333 s  | **12.367 s** | 1.01× / **43×**           |
| **qemu-aarch64** (arm64 on arm64, TCG, no KVM) | 2.048 s  | 1.472 s      | **6.2×** / 5.1×           |
| **qemu-x86_64** (x86_64 on arm64, TCG)         | 1.463 s  | 1.221 s      | 4.4× / 4.2×               |

### 16.1 There is no "emulating arm64" here

The CPU is arm64. Running arm64 under `qemu-aarch64` is emulating a machine on
itself: measured **5–6× slower with zero compatibility gain**, because the only thing
it adds is a CPU model nobody needs. The same is true of a full VM: with `/dev/kvm`
absent (established in §1), `qemu-system-aarch64` runs under TCG and pays the same
5–6× while adding a kernel to boot. A _native-speed_ isolated arm64 POSIX environment
requires KVM, which this device does not expose to apps, so it does not exist here
at any price.

What does exist, in increasing cost: **native Termux** (1×, shares the UID and the
filesystem), **proot** (native compute, catastrophic syscalls, no isolation), and
**a TCG VM** (5–6×, real isolation, QEMU's device model as attack surface).

### 16.2 proot is fast at arithmetic and brutal at syscalls

`proot` does not emulate instructions; it rewrites paths by intercepting syscalls.
Hence 1.01× on pure computation and **43× on `stat`** — 20 000 calls going from
0.29 s to 12.4 s. Every build, sync, or file-tree walk is syscall-bound, so this
is the worst possible place to put a compiler: a proot-distro toolchain would spend
almost all of its time in ptrace, not in code generation. For the workloads in §3
(the DAG's copy/prune/sync steps) the same arithmetic applies in miniature: proot
would make them noticeably slower than the plain Termux commands they already are.

Safety is the opposite story: **proot is not a boundary**. Same UID, same kernel,
same SELinux domain, escape by design rather than by exploit. It is a compatibility
device, which is exactly what §12 already concluded for `proot-distro`.

### 16.3 Is x86_64 emulation necessary?

**For running anything we build: no.** §13's shim is aarch64; `aapt2` from apt is an
aarch64 build; `d8` and `apksigner` are Java; §14's payloads are native arm64 or
shell scripts. Nothing in that path touches an x86 instruction.

**For building with x86-only toolchains: yes, and only there.** The official NDK and
the SDK's build-tools natives exist as x86_64 Linux ELF only (§15.1), and this host
cannot execute those natively. So the 571 KB emulator buys exactly one thing: the
ability to run somebody else's x86_64-hosted compiler. That is a real capability,
but it is a capability the architecture in §13–§14 does not need.

So the ordering is: **native aarch64 everywhere it exists** (it does, for everything
we build), **qemu-user-x86_64 only as a rescue** for an x86-only tool, and **neither
proot nor arm64 emulation at all** — the first is a syscall tax with no safety, the
second is a slowdown with no purpose.

### 16.4 What this implies for the two-state backend

The §3 measurement that `sh -c 'exit 0'` costs 24–27 ms and a Python start 72–110 ms
is unaffected by this: those are native. The rule the numbers support is simply
_never put a compatibility layer under a frequently-started command_, whether that
layer is proot, a VM, or an emulator. If a step ever needs a different userland, it
belongs in a `foreign` target (§12.6) or behind a `flock`-guarded one-shot, not under
the scheduler's normal path.

## 17. A full-system VM: how complete, how safe, and how to not OOM

Three separate questions — completeness, safety against untrusted payloads, and the
memory story — with different answers. First a correction: **no full-system emulator
is installed** here. §15 and §16 measured the _user-mode_ emulator (`qemu-x86_64`),
which translates syscalls for a binary sharing our kernel. System mode is a different
package and a different thing.

### 17.1 What it would be, and what it costs to have

`qemu-system-x86-64-headless` 11.1.3 is in the index: 2.69 MB download, 25.7 MB
installed — but it drags **20 packages even with `--no-install-recommends`**
(`qemu-common` alone is 21.1 MB download and **342 MB installed**, plus `jack2`,
`gstreamer`, `libspice-server`, `libusbredir`, `libssh`, `libnfs`, `dtc`), and 32 with
recommends (mesa, vulkan, opengl). No `seabios` or `ipxe-qemu` is packaged, so the
firmware has to come from qemu-common's blobs — unverified.

Completeness, unambiguously: **yes, it is a full computer.** System mode emulates a
whole PC — a CPU with MMU, PCI, virtio devices, IDE/SCSI, serial, VGA and slirp
NAT — and can boot an unmodified x86_64 operating system. That is precisely the
difference from §16's emulator, which runs a single process against _our_ kernel.

The price is speed: with no `/dev/kvm` (§1) everything is TCG. Measured TCG factors
here are **4.4× (x86_64) to 6.2× (arm64)** on compute and 4–5× on syscalls in
_user_ mode; system mode adds MMU/TLB emulation, device models and kernel idle
paths, so expect **an order of magnitude or worse** — a minimal Linux boot in
minutes rather than seconds. Prediction, not measurement: nothing here has booted an
OS.

### 17.2 Safety against untrusted payloads: three layers, ranked honestly

1. **The guest kernel is a real boundary.** The payload must compromise the guest
   OS before it can touch QEMU, and that is far stronger than proot (§16.2, no
   boundary at all) or than any chroot/namespace trick (unavailable here anyway:
   §1's `unshare -U` gives EINVAL and `-m`/`-p` give EPERM).
2. **QEMU is not a hardened hypervisor.** Its device models are a large C surface
   with a long CVE history, and the dependency list above is the worst of it —
   SPICE, USB redirection, slirp, gstreamer. The defence is subtraction:
   `-nodefaults -display none -net none`, no USB, no SPICE, no VGA, one
   `virtio-blk` disk and a `virtio-serial` console, and `-sandbox on` if the build has
   seccomp support (unverified). This host's own seccomp filter is already mode 2
   with `CapEff 0`, so the VM cannot gain capabilities even if it tried.
3. **The blast radius of a successful escape is our own UID.** QEMU runs as
   `u0_a277` inside `untrusted_app`; an escape lands with `~/.ssh`, the keystore
   and the dotfiles — the exact things a sandbox is supposed to protect. So a VM
   inside Termux is **containment of intent, not a security boundary** against
   adversarial code, which is what §12 concluded for TCG QEMU in the first place.
   Adversarial payloads belong in a second app or second user (§12.4, §13), where
   the UID and SELinux do the separating.

Channels that _do_ shrink under the VM: no `/dev/kvm`, no device passthrough, no
network except slirp's NAT (seen from outside as the app's own connection), and the
Android seccomp filter still applies to the emulator process.

### 17.3 "File swapping in userland": no — but file-backed RAM, yes

**Swap cannot be added.** Measured: `/system/bin/swapon` and `swapoff` exist in toybox,
and invoking them **dies with exit 159 — signal 31, SIGSYS** — because Android's
seccomp filter kills the syscall instead of returning an error; `/proc/swaps` is
EACCES, so even inspection is denied; and `swapon(2)` would need CAP_SYS_ADMIN
against a `CapEff` of zero. The 2.5 GB of zram swap the phone already has is
kernel-managed and immutable.

**The goal is still reachable**, and the mechanism is the page cache rather than the
swap subsystem — which also sidesteps seccomp, because it needs no privilege:

    qemu-system-x86-64-headless \
      -accel tcg,tb-size=32 -smp 1 -m 768 \
      -object memory-backend-file,id=mem,size=768M,mem-path=/data/.../guest.ram,share=on \
      -machine q35,memory-backend=mem \
      -nodefaults -display none -net none -serial mon:stdio \
      -drive file=/data/.../guest.qcow2,if=virtio,format=qcow2

Guest RAM then lives in a file on ext4: under pressure the kernel writes those
pages back and evicts them, so the guest gets slower instead of the LMK killing
QEMU. Measured on this device: `/data` write+fsync **186 MiB/s**, read-back
**537 MiB/s**; `MAP_SHARED` page touches **172 MiB/s** with a 0.25 s `msync` per
256 MiB — and after touching 256 MiB of a shared file, `MemAvailable` was still
~1.07 GB while RSS showed 264 MiB of _reclaimable_ cache. The pages really do stay
evictable.

Two siting rules and three knobs:

- **Put the RAM file on `/data`, never the card.** The card measured **48 MiB/s**
  write (≈4× slower) and is a `noexec,nosuid` FUSE mount — the wrong thing to mmap.
- Keep `-m` small (512–768 MB), `-smp 1`, and `-accel tcg,tb-size=32` so the
  translation buffer does not itself become the memory hog; add
  `-device virtio-balloon` if the guest can hand pages back, and `prlimit --as=`
  as a hard backstop the guest cannot talk its way out of.
- Accept the consequence: the RAM file is not crash-consistent. Treat it as
  discardable on boot and require the guest to do its own `os.replace` +
  `fsync` — the same stance §4 takes for the host.

So the honest summary of this section: **swap is refused by the platform, but "slow
rather than OOM" is achievable** — the file-backed RAM file _is_ your swap, implemented
by the page cache at 172–537 MiB/s instead of by the swap subsystem, which is a trade
this device can actually pay.
