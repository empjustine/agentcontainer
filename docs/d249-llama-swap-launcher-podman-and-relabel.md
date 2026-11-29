---
id: d249
type: module-design
status: active
title: "d249 — the llama-swap launcher emits its own relabel, and serves on podman alone"
parent: llm-local-inference
depends-on: [d170, d056]
references: [workload-api, d046, d067, d113]
tags: ["llm-local-inference", "podman", "selinux", "mounts", "regression"]
---

# d249 — the llama-swap launcher emits its own relabel, and serves on podman alone

This record settles two questions about `llm-local-inference/run.py`: who labels
its bind mounts, and which container backends the serving flow supports. It
covers the launcher, the generator's endpoint gate and the mount contract the
workload API states for every other unit. It changes no layer, no data flow and
no port. The finding is that the python port kept launching after it stopped
owning the mount contract, so a serve worked exactly as long as some earlier,
out-of-band relabel happened to still be in place. The decision is that the
launcher emits the relabel itself, and that docker leaves this flow.

## Status

Landed: `run.py` carries the mount contract as three module constants
(`PODMAN`, `USERNS_FLAGS`, `MOUNT_OPTS`), both binds render `z,U,ro`, the
docker fallback and its cross-store `rm` loop are gone, and
`lib/host-capabilities.mjs` answers `hasPodman()` for the generator and the
builder. `docs/container-tooling.md` states the mounts and the podman-only gate.

Not verified here: the control container this record was written in has no
podman, so the launch was checked by argv inspection and `py_compile`, not by a
served model. The first launch on TLALOCAYOTL is the field check.

## Problem: the mounts lost their label

The python port wrote both bind mounts itself (5cbcfec, d170):

```python
f"{hf_home}:{HF_HOME_GUEST}:ro"
f"{CONFIG_D}:/etc/llama-swap/config.d:ro"
```

The shell runner it replaced passed the same two paths through `workload_ro`,
which renders `z,U` on podman and `z` on docker
(`coding-agent/lib/workload-runtime.mjs`, and the contract in
[container-tooling.md](container-tooling.md)). The port copied the paths and
dropped the options. That is the whole defect: nothing else about the mounts
changed, so the serve kept working wherever the host paths already carried the
right label.

TLALOCAYOTL is one of those hosts. Every entry under `~/.cache/huggingface`
(505 at the time of the audit) and both files in `config.d/` carry
`system_u:object_r:container_file_t:s0`, which is what a container process
needs. `./re-selinux.sh` exists precisely to produce that state, as a manual,
one-path-at-a-time chore. A launcher that depends on a chore nobody scheduled
fails on the day the chore's subject changes: a fresh `HF_HOME`, a cache pruned
and re-created, a `config.d/` regenerated in a fresh checkout, or a tree copied
without xattrs.

## Why that failure reads as a mystery

SELinux type enforcement is not a discretionary bit. A path labelled
`user_home_t` or `default_t` is unreachable from a `container_t` process
whatever its mode says, and the failure arrives as `EACCES` beside a
`0644`/world-readable listing. llama-swap then reports "can't read" on a config
directory it was pointed at, and llama-server reports it on a GGUF whose path was
baked at generation time, one swap after the launcher's own smoke read
succeeded.

Two measurements shaped the decision. The binding constraint is the **type**, not
the MCS categories: a process labelled `container_t:s0:c208,c640` reads host files
labelled `container_file_t:s0` (no categories) without error, so a plain relabel
is sufficient and no per-container category bookkeeping is required. And the
walk a relabel pays is metadata-only, so its cost tracks file **count**: 1029
files over 1.8 TB here, against the 1.66M-file mirror that made `z,U` cost ~39 s
and put the option on trial (docs/d056). The cache is a few very large files, not
a clone farm, so the walk is not a reason to omit the option.

## Problem: nothing owned the backend pair either

`pick_backend()` preferred podman and fell back to docker. TLALOCAYOTL, the one
host in the fleet that serves local inference, runs podman for both its root and
its rootless invocation, so the fallback protected nothing that needed it. Its
shape was the reason to retire it rather than test it:

- Rootful docker has no `keep-groups` equivalent, so `/dev/dri/renderD*` and
  `/dev/kfd` reach the container only when the numeric gid happens to match — the
  GPU passthrough this workload exists for.
- Docker mounts take `z` without `U`, because there is no user namespace to map
  into. Files a rootful run left behind come back root-owned, and `./re-chown.sh`
  is the manual repair (docs/d067's rejected alternative names the same trade).
- Two container stores meant the launcher issued `container rm -f` through every
  installed tool on every launch, to keep `--name` free.

A second backend is a second home for the mount contract, and the contract had
already drifted once in the one home it had.

## Decision: the launcher emits its own relabel

`run.py` owns the `z,U` option and the `--userns=keep-id` mapping as module
constants, not as a backend table. The launcher is the authority on its own
mounts: d170 removed the host-inspection layer, and this record does not put one
back — a label the launcher cannot set is a label the launch cannot trust.

Preferring a checked assumption over an emitted flag was considered and rejected.
Reading the label back (`stat -c %C`) and dying with a pointer at
`./re-selinux.sh` would keep the relabel off the launch path, at the cost of a
manual step that must be repeated after every cache or config change, and of a
second failure message that names a script instead of the fix.

## Decision: podman only

The serving flow requires podman, at both ends of it:

- `lib/host-capabilities.mjs` replaced `detectContainerTool()` (podman, else
  docker, else null) with `hasPodman()`, so the generator's endpoint gate and
  `build.mjs`'s target gate ask the same boolean they always meant.
  `30-generate.mjs` refuses a host without podman (94) and `run.py` refuses it
  (91).
- The launcher's flag list shrank to one backend's worth: `PODMAN`,
  `USERNS_FLAGS`, a single `container rm -f`, and the log line that no longer
  reports a backend it cannot choose.

The narrowing is scoped to this flow. `coding-agent/` keeps its podman/docker
renderer (`lib/workload-runtime.mjs`) and the `small-cloud-vm` environment keeps
running there on either backend; `docs/container-tooling.md` still describes the
shared API as backend-paired, because it is.

The fallback cost the fleet a second, unproven mount contract and bought it
nothing.

## Consequences

- **A fresh cache or config.d serves without a chore.** The first launch after
  `40-download-models.py` or `30-generate.mjs` relabels the binds itself, and
  `./re-selinux.sh` stays a repair tool for paths mounted by something else.
- **The relabel cost lands on launch, bounded by file count.** ~1000 inodes here.
  A future store that grows into millions of small files re-opens the trade
  (docs/d056), and the fix then belongs in the store's layout, not in dropping
  the option back out.
- **A docker-only host is refused, loudly, twice.** The generator says the host
  is not an inference endpoint (94, with `podman: false` in the fields); the
  launcher says podman is not installed (91).
- **The probe is a fixed path, the launch is a PATH lookup.** `hasPodman()`
  checks `/usr/bin/podman`; `run.py` asks `shutil.which("podman")`. The launcher
  is the authority, so an unusual install location costs a generation gate that
  under-reports, never a launch that runs the wrong backend.
- **One less branch in the runner.** `pick_backend` is gone rather than reduced,
  and the argv is one literal list (`run.py`'s Direct/Terse split, docs/d113).
- **The container still has no writable scratch but `/tmp`** (64 MiB tmpfs under
  `--read-only`). `HOME` and `XDG_CACHE_HOME` stay unset, so a library that
  wants a cache directory — Vulkan/Mesa's shader cache is the obvious one — meets
  `EROFS` rather than `EACCES`. That is a separate finding from this record's
  mount question and stays open.

## Alternatives rejected

- **Keep both backends and test docker.** No docker host exists in the fleet to
  test against, the GPU passthrough has no group equivalent there, and the
  fallback's own mount option differs. A path nobody runs is a path nobody
  proves.
- **Move the container under systemd (quadlet/classical unit).** The better long
  term owner of an always-up service — boot start via `WantedBy=default.target`
  plus `loginctl enable-linger`, journald logs, restart policy, and a mount
  contract visible in a reviewed unit file — and
  [workload-sandboxing-prior-art.md](workload-sandboxing-prior-art.md) already
  names quadlet the "if/when systemd owns the workloads" candidate. Rejected
  here as a bolt-on, not on merit: it means deleting `run.py`, and three
  prerequisites are unresolved. `TLALOCAYOTL_API_KEY` arrives through
  `./vault/environment.sh`'s single infisical round-trip (d046), which a unit cannot
  reproduce without putting `mise`/infisical into a runtime path or opening a
  second secret store; the docker question this record settles removed one
  blocker, and the secret sink remains; and a regenerated `config.d/` needs a
  restart, since llama-swap merges the directory at startup only.
- **Take the mount options from the host environment**
  (`LLM_LOCAL_MOUNT_OPTS`). A knob for a correctness requirement turns one
  silent failure into two, and the value has exactly one correct setting per
  backend.
- **`--security-opt label=disable` on the two binds.** Turns off the type check
  for the whole container to avoid a metadata walk, and hides the next real
  denial with the current one.

## Open items

- Field-verify the launch on TLALOCAYOTL: both binds reachable, the container
  running as the invoking uid, and the Mesa shader-cache warning (if any) logged
  rather than fatal.
- Decide whether the read-only rootfs gets a writable cache path
  (`--env XDG_CACHE_HOME=` over the `/tmp` tmpfs), or whether the warning is
  noise worth keeping.
- The quadlet move needs its own record, with the secret sink
  (`vault/environment.sh` emitting a 0600 `EnvironmentFile`) as its first decision.
