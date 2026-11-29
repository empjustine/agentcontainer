---
id: androidfied-bazzite
type: module-design
status: draft
title: "androidfied-bazzite — workload isolation as Android-style profiles on Fedora Atomic"
parent: architecture
references:
  [
    workload-sandboxing-prior-art,
    sandbox-helper-env-analysis,
    d250,
    quadronegro-at-home-design,
    quadronegro-gap-register,
  ]
tags: ["isolation", "bazzite", "profiles", "podman", "fuse", "draft"]
---

# androidfied-bazzite

Workload isolation on the Fedora Atomic hosts (Bazzite / Silverblue) through
**dedicated non-wheel user profiles** instead of rootless-container
shenanigans. Each workload class gets its own unprivileged account — the
kernel's existing user separation does the isolation, and podman rootless
runs inside each profile for the container-shaped parts. The helpers this
folder ships create profiles, run sessions in them, and share folders across
them through explicit, revocable grants.

**Status: draft.** The design record is
[d252](../docs/d252-androidfied-bazzite.md) — the goal, the Android concepts
this borrows, the helper inventory and the host-mechanics constraints live
there. No profile helper is implemented yet; what the pool half installs, and
what it only illustrates, is stated per file in
`config/quadronegro/README.md` rather than summarized here.

## Why

The container launcher's mount manifest grew into the hardest problem the
tree owns: every harness dir is a bind to spell and relabel, and the
read-only-parent shapes crun cannot mount into (d250's amendment records the
latest failure). Android solved this same problem at the OS level years ago —
one UID per app, scoped storage, runtime permissions — on hardware far weaker
than a workstation, with a far more hostile app population. This project
copies those concepts onto the hosts the fleet already runs.

## The pool corpus

The pool that serves these workloads was copied here ahead of the move the
dotfiles tree's DR-061 decides — it splits user configuration and host maintenance
from everything whose subject is a workload, a container, or the data served to
one, and that move is listed there, not yet executed. Until it is, both trees
hold these files: the dotfiles copy is still the live one. The allocator stayed
behind: the register's opening rule names the paths that are still that tree's,
`tests/upkeep-poc/…` (the allocator's harness) included.

- **Decisions.** [d256](../docs/d256-pool-is-named-quadronegro.md) names the
  pool; [d257](../docs/d257-idmapped-views-are-root-owned.md) makes the idmap
  view root-owned; [d258](../docs/d258-every-workload-launcher-applies-a-landlock-domain.md)
  is the Landlock domain every launcher applies;
  [d259](../docs/d259-storage-core-gocryptfs-copies-degraded-domains.md) is the
  storage core. Only the first is applied; the other three are proposals.
- **Research.** `quadronegro-at-home-design.md` is the candidate, `-audit.md`
  audits what the three current scripts do — a source reading, not host state,
  which A12 still lacks — and `-availability-and-threats.md` is the failure
  model. `quadronegro-gap-register.md` is the open list; read it before acting on
  any other file here, because most of its entries stop short on purpose. The
  satellite notes each take one subject:
  `multi-uid-data-access.md`, `workload-provisioning.md`,
  `workload-isolation-and-egress.md`, `key-custody.md`, `files-and-volumes.md`,
  `sharing-and-durability.md`, `storage-overlay.md`,
  `gpu-and-display-isolation.md`, `microvm-composition.md`.
- **Machinery.** `config/quadronegro/` holds the declaration and its annotated
  reference copies, with its own `README.md` as the operational front door;
  `quadronegro-render.py` renders the systemd units from the declaration;
  `deploy-system.sh` installs the root scope. `config/quadlet/` arrived as
  reference copies of the user units and data volumes: installing those is a
  non-goal the dotfiles tree's `docs/declarative-upkeep.md` records, so they are
  there to be read, and nothing here deploys them.
  `tests/deploy-system/run.sh` is the harness, and nothing runs it for you:
  `test.sh`'s glob is `*/tests/*.sh`, while this one sits two levels deep — a gap
  the register's Y6 records. Run it by hand from this folder, with `python3` and
  `cmp` on `PATH`.
