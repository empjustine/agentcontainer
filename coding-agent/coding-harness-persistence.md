---
id: coding-harness-persistence
type: module-design
status: draft
title: "Coding-harness persistence table — host-side state dirs per harness"
parent: coding-agent
references: [d216, d250]
tags: ["reference", "persistence", "workloads"]
---

# Coding-Harness Persistence Table

How `coding-agent/run.mjs` preserves each coding harness's state across
ephemeral container runs. **Every row is a HOST directory mounted RW at the
CONTAINER's own default path for that harness (docs/d216):** the host harness
and the sandboxed harness read one directory, so state written inside the
sandbox survives the container's death and the host sees it where it keeps its
own. No per-run stage directory exists. An env pin appears only for a harness
variable the host set, and always carries the container spelling (d250). For
the planned hardening of this mechanism into a data
diode (state may flow out, but can never be rewritten or deleted from inside the
container), see `docs/d026-data-diode-audit.md` — design note only, not yet
implemented. Secrets never follow this path — they are loaded host-side once
(./vault/environment.sh — the explicit chain) and forwarded through the
`workload_env` allowlist (`CLINE_API_KEY`, `MISTRAL_API_KEY`, `TLALOCAYOTL_API_KEY`,
`OPENROUTER_API_KEY`, `OPENCODE_API_KEY`, `HF_TOKEN`, `GEMINI_API_KEY`).

| Harness                         | Host dir (override honored)                                         | Container mount (RW)                | Env pin (host set only)        | What it preserves                                                                         |
| ------------------------------- | ------------------------------------------------------------------- | ----------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------- |
| pi (`pi-coding-agent`) config   | `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`)                      | `/home/$USER/.pi/agent`             | host-set only                  | settings.json, models.json, skills                                                        |
| pi (`pi-coding-agent`) sessions | `<agentDir>/sessions` (inside the agent dir)                        | same path, by the agent-dir mount   | —                              | sessions (docs/d054, d216)                                                                |
| OpenCode config                 | `$OPENCODE_CONFIG_DIR` or `$XDG_CONFIG_HOME/opencode`               | `/home/$USER/.config/opencode`      | host-set config var            | opencode.json overlay, plugins, agents, commands                                          |
| OpenCode data                   | `$XDG_DATA_HOME/opencode` (default `~/.local/share/opencode`)       | `/home/$USER/.local/share/opencode` | `XDG_DATA_HOME` when host-set  | auth.json, long-term logs (log/), sessions (project/…/storage)                            |
| OpenCode state                  | `$XDG_STATE_HOME/opencode` (default `~/.local/state/opencode`)      | `/home/$USER/.local/state/opencode` | `XDG_STATE_HOME` when host-set | locks, service registration                                                               |
| Cline (CLI)                     | `$CLINE_DIR` (default `~/.cline`)                                   | `/home/$USER/.cline`                | `CLINE_DIR` when host-set      | workflows/, rules/, hooks/, skills/, agents/, plugins/, cron/, worktrees/                 |
| Cline data                      | `$CLINE_DATA_DIR` (default `<clineDir>/data`)                       | `/home/$USER/.cline/data`           | `CLINE_DATA_DIR` when host-set | settings/providers.json, global-settings.json, sessions/, db/                             |
| ThinkRail                       | `$THINKRAIL_DATA_DIR` (default `~/.thinkrail`)                      | `/home/$USER/.thinkrail`            | host-set only                  | projects.json, workspaces.json, terminals.json, installation.json, app config             |
| Mistral Vibe                    | `$VIBE_HOME` (default `~/.vibe` when unset; a set value is literal) | `/home/$USER/.vibe`                 | host-set only                  | config.toml, .env, trusted_folders.toml, logs/session, plugins, skills, agents, worktrees |

Notes:

- **Overrides are literal and conditional.** A harness variable's presence
  chooses the HOST source; its value is neither trimmed nor expanded. `~/.vibe`
  names `$(pwd)/~/.vibe`, not `${HOME}/.vibe`. The container pin appears
  only when the host set the variable, and always carries the container path
  (docs/d216). An incorrect value is the operator's choice.
- **Workspace project state needs no mount**: project-scoped harness dirs
  (`.cline/`, `.thinkrail/` inside a repo; pi's project config) live under the
  workspace, which is already RW-mounted at its real host path. The
  home-relative _global_ state dirs are the host's own, mounted at the
  container's default path for each harness (docs/d216).
- **Extra directories are explicit mounts**: `./node-run.sh coding-agent/run.mjs
  [DIRECTORY [DIRECTORY...]]`
  mounts each argument rw — the host side canonical, the container side at
  the container's home spelling for a home-relative path (CWD is the implicit
  first directory, and the first directory is the workdir; docs/d068). The
  `~/Downloads/references` mirror is passed this way; the former
  `CODING_AGENT_REFERENCES` env toggle is retired (docs/d056).
- **The cache base stays the image's own (docs/d066)**: the host HF cache is
  not bound. `~/.cache` is the image's home tree, ephemeral with the rootfs —
  the tmpfs it wore under the read-only-home shape lost its reason with that
  shape. A launch that wants the warm host cache names it as a DIRECTORY
  (docs/d068). `llm-local-inference/run.py` still ro-mounts the cache — that
  workload serves models straight out of it.
- **pi↔ThinkRail share `~/.pi/agent`**: ThinkRail runs pi in-process and
  resolves the same agent dir (`getAgentDir()` → `~/.pi/agent`), so the single
  pi mount covers ThinkRail's pi config and its sessions (`sessions/` inside
  that dir).
- **Nothing but named harness dirs crosses the home.** HOME and the XDG bases
  (`~/.config`, `~/.local/*`) are never bound — they carry other apps' state
  and credentials, the same surface a whole-HOME bind would — and any mount
  source equal to HOME is refused (exit 90), like a DIRECTORY of $HOME; an
  `XDG_*` override naming HOME gets the same refusal. The mount targets are
  created by the runtime inside the image's own writable home (docs/d250's
  amendment). Unset harness vars leave the container env untouched; the
  command is the image's default bash (docs/d216, docs/d067).
- **Init seeding**: the launcher seeds nothing per run for pi or OpenCode anymore —
  the generator installs pi's config into `$HOME/.pi/agent` (docs/d054) and
  opencode's `opencode.json` into the host config dir (`$OPENCODE_CONFIG_DIR`) —
  the committed `coding-agent/opencode.jsonc` it used to refresh alongside is
  retired (docs/d278; d065's mount contract stands). Launch
  tolerates partial config from both: a missing opencode overlay is warned
  about, and a missing or hand-edited pi artifact is not even read — the
  artifact gate and its exit 94 retired (docs/d227). A populated
  `auth.json` in the pi agent dir or the opencode data dir is host state the
  mount exposes, not a refusal: it carries the keys the forwarded env already
  does (d227's amendment). Cline's `data/settings/providers.json`, ThinkRail's
  `environment.json` and Vibe's `.env` carry keys and are reported at launch,
  not gated. ThinkRail's `installation.json` holds an installation UUID and an
  `appInstalled` flag, so it is not reported. Cline and ThinkRail have no
  committed fallback config — they self-initialize on first in-container use
  (`cline auth`, first ThinkRail launch), and the RW mount persists the result.
- **VS Code Cline extension state is intentionally out of scope**: the IDE
  extension's globalStorage (`~/.config/Code/User/globalStorage/saoudrizwan.claude-dev`)
  is irrelevant in this headless container; the CLI's `~/.cline` root is the
  shared store per Cline's docs.
- There is no launch chain: the container command is the image's own
  `/usr/bin/bash`, and no repo file is mounted (docs/d067, docs/d216).

Sources verified against upstream repos (canonical: github.com/cline/cline,
github.com/JetBrains/thinkrail), read from local reference clones under
`~/Downloads/references/github/` — a convenience cache, not the canonical
source: Cline
(`docs/getting-started/config.mdx` — `~/.cline` layout,
`CLINE_DATA_DIR` replaces only `~/.cline/data`) and ThinkRail
(`packages/server/src/persistence/persistence.ts` —
`dataDir()` = `THINKRAIL_DATA_DIR` ?? `~/.thinkrail`; pi agent dir reuse via
`packages/server/src/agent/piRuntime.ts`).

---

## Appendix: bwrap (bubblewrap) usage audit — cross-reference (2026-09-10)

A mirror-tree search for `bwrap`/`bubblewrap` found exactly one real code
consumer: **mini-swe-agent**
(`SWE-agent/mini-swe-agent/src/minisweagent/environments/extra/bubblewrap.py`,
an experimental, Windows-unsupported sandbox environment). All its flags
(`--unshare-user-try`, `--ro-bind`, `--bind`, `--chdir`, `--tmpfs`, `--proc`,
`--dev`, `--new-session`, `--setenv`) were verified flag-by-flag against
upstream bubblewrap (github.com/containers/bubblewrap — `bwrap.xml` man page +
`bubblewrap.c`, read from the local reference clone) and are all real,
documented options
used in a semantically correct minimal-sandbox layout — **verdict:
plausible**. Full audit (flag table, semantic checks against upstream
`README.md`, and adoption caveats for a possible `bwrap` workload runtime
tier — missing `--die-with-parent`, no `--unshare-net`, no device binds):
see [archive/bwrap-runtime-audit.md](../docs/archive/bwrap-runtime-audit.md).

Relevance to persistence: a bwrap runtime, if added as a workload runtime
alternative to podman in the workload runner (the one remaining copy —
`coding-agent/lib/workload-runtime.mjs`; the shell copies retired with the
runner moves, docs/d113, d170), would replace
`workload_rw`/`workload_ro` bind mounts with equivalent `--bind`/`--ro-bind`
flags — the harness persistence table above is the mount manifest that such
a bwrap runtime must reproduce 1:1 (note bwrap has no named-volume or
`--relabel` equivalent for SELinux; host-side staging dirs like
`$workload_stage/*` remain the right persistence mechanism under either
runtime).
