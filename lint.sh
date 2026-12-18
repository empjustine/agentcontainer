#!/bin/sh
# lint.sh — the repo-wide lint gate (docs/d113: the maintainer's view ACROSS
# units; no unit imports it).
#
# The gate surface, in the order it runs — every leg gates except shfmt:
#   shell sources · jq workload-filter compile (vacuous since d170) · shfmt (advisory) · oxfmt
#   markdown · biome · oxlint (type-aware) · tsc (checkJs strict) · knip · ruff · uv sync --frozen ·
#   ty · the capability-URL, runner-copy and retired-root-lib text gates ·
#   spec-graph contract · golangci-lint · sbex's Java static analysis.
#
# Toolchain split (docs/d139): the npm packages are locked by package-lock.json
# and installed by ./npm-tools.sh (docs/d107); every other tool is pinned in
# ./dev-tools.sh, which acquires it through mise on a dev host and hands back
# the host's own binary on Termux/mise-less hosts. Both helpers are the single
# install path, so this file names a tool but never a way to obtain it.
#
# Runs shellcheck(1) as the gating linter.
# shfmt(1) -l is advisory only (exit status tolerated): it lists files whose
# formatting differs from canonical shfmt style. Adopting that style would
# collapse the deliberate column alignment in the run scripts, so format drift
# is reported, not enforced. Syntax errors are covered by shellcheck anyway.
# Usage: ./lint.sh [path]   (default: repo root)

set -eu

# shellcheck source-path=SCRIPTDIR source=log.sh
. "$(dirname "$0")/log.sh"
# shellcheck source-path=SCRIPTDIR source=npm-tools.sh
. "$(dirname "$0")/npm-tools.sh"
# shellcheck source-path=SCRIPTDIR source=dev-tools.sh
. "$(dirname "$0")/dev-tools.sh"
LOG_TOOL='lint'
export LOG_TOOL

repo_root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
root="${1:-$repo_root}"
cd "$root"

# Every non-npm tool below is provided by dev-tools.sh (docs/d139): one pin
# table, one acquisition path — mise on a dev host, the host's own binary on
# Termux/mise-less hosts. The JS gates deliberately do NOT go through it: their
# versions are locked by package-lock.json (docs/d107).

log_info "shellcheck"
# -x: follow `source` directives (the run scripts point at their
# own folder's lib copies — coding-agent's launcher is a node module,
# docs/d119).
# node_modules is pruned at ANY depth: npm's root tree and each pi extension's
# pnpm tree may carry vendor *.sh files (pi-tui's native build.sh), and this
# gate owns only this repo's sources.
# .venv is pruned alongside node_modules: the gate environment ships its
# own .sh files (tqdm's completion.sh) that are third-party, not ours. `stage`
# is pruned because it is local scratch awaiting the cold-storage move
# (docs/d246, .gitignore): a half-finished dump is not this gate's subject.
# .thinkrail is pruned for that same reason — per-worktree, gitignored scratch —
# and docs/d272 made extracting a document's fences into .thinkrail/context/_work/
# an ordinary thing to do, so its block files are source material, not sources.
dev_tool_run shellcheck find . -name node_modules -prune -o \
	-path '*/stage' -prune -o \
	-path ./.venv -prune -o \
	-path ./.thinkrail -prune -o \
	-type f -name '*.sh' -exec shellcheck -x {} +

# jq compile gate for the workload description filters. The last shell copy
# left with llm-local-inference/run.sh (d170): coding-agent ported its runtime
# to node (docs/d119), estige became a package (docs/d120) and
# llm-local-inference moved its runner to python. The glob stays
# `*/lib/workload-*.jq` so a future shell copy is gated the day it lands
# rather than the day someone remembers this line.
#
# jq resolves --arg/--argjson names at COMPILE time, so this catches a typo'd
# filter variable as well as a syntax error.  The catch: a filter that uses
# \$doc cannot be compiled with nothing bound — it would fail "\$doc is not
# defined" — so every variable the filters declare is bound to a dummy value
# below.  A legitimate name then resolves, and only a typo stands out.  Adding
# a new --arg to a filter means adding it here, or this gate fails loudly.
#
# Exit 3 is the compile-error code, tested specifically: a valid filter that
# merely fails when run against -n's null input exits 5, which is not a
# compile error.  Semantic mistakes are
# coding-agent/tests/check-workload.test.mjs's job, not this gate's.
log_info "jq compile (gating — */lib/workload-*.jq)"
# shellcheck disable=SC2016  # $f is expanded by the inner sh, not by this one
dev_tool_run jq sh -c '
set -- --argjson doc "{}" \
	--arg field f --arg mode m --arg host h --arg guest g \
	--arg tool podman --arg image i --arg name n --arg network net --arg restart r \
	--arg entrypoint e --arg workdir w --arg init 1 --arg user 1 \
	--arg uid 0 --arg gid 0 --arg userns u --arg keepgroups k --arg harden 1 \
	--args -- dummy
for f in */lib/workload-*.jq; do
	[ -f "$f" ] || continue
	jq -n --from-file "$f" "$@" >/dev/null 2>&1
	if [ $? -eq 3 ]; then
		echo "jq compile error: $f" >&2
		jq -n --from-file "$f" "$@" >&2
		exit 1
	fi
done'

log_info "shfmt (advisory)"
dev_tool_run shfmt find . -path ./node_modules -prune -o \
	-path '*/stage' -prune -o \
	-path ./.venv -prune -o \
	-path ./.thinkrail -prune -o \
	-type f -name '*.sh' -exec shfmt -l {} + || true

# oxfmt (gating, markdown only): the ox toolchain's prose formatter — the one
# that can reflow a table a JS linter cannot see. Gating, and it started that
# way only after a one-shot reformat of the whole tree (docs/docs included): an
# advisory that is permanently non-empty is not a signal, it is wallpaper, and
# it was covering 1000+ files nobody could act on. Now a non-empty list means
# somebody wrote markdown oxfmt disagrees with, which is a one-command fix.
# The glob excludes non-md output — code-format policy belongs to biome, whose
# lint line below is deliberately lint-only. The glob is quoted so bash hands
# oxfmt the pattern itself (its own glob walker), not a shell expansion.
#
# PINNED, not @latest (d137's rule for a gate whose output IS its meaning): a
# formatter default change upstream would otherwise turn the sweep red across
# the tree without a single edit here. The pin lives in dev-tools.sh's one
# table (docs/d139; the repo commits no mise.toml — docs/d051/d082); Termux has
# no mise and takes the host package's oxfmt, so a bump there re-runs the
# one-shot reformat — check, do not assume: 0.75.0 → 0.79.0 reformatted nothing
# (every tracked file already correct, measured 2026-11-26).
OXFMT_GLOB='**/*.md'
log_info "oxfmt markdown (gating — canonical markdown, pinned)"
dev_tool_run oxfmt oxfmt --check "$OXFMT_GLOB" ||
	log_die 96 "markdown is not oxfmt-canonical" \
		hint="fix: oxfmt --write '**/*.md' (pinned: mise exec oxfmt@$(dev_tool_pin oxfmt) -- oxfmt --write '**/*.md')"

npm_tools_ensure "$repo_root"
[ -x "$repo_root/node_modules/.bin/biome" ] ||
	log_die 96 "biome missing from the npm dev toolchain" path="$repo_root/node_modules"
[ -x "$repo_root/node_modules/.bin/knip" ] ||
	log_die 96 "knip missing from the npm dev toolchain" path="$repo_root/node_modules"

# biome — the JS/TS lint gate. RULES ONLY on purpose (plain `biome lint`, not
# `check`): the formatter and the import organizer stay host-side manual
# until the markdown-formatting policy is decided (the pinned 2.6.9 can
# format markdown; this tree never has), so this stage never fights that
# open decision. The pin is AGED, not @latest, matching every other gate
# pin: a deliberate cooldown, because a lint pin that moves between runs
# is a gate whose meaning moves with it. The rule set itself
# is the explicit list in biome.jsonc — new upstream rules do not
# auto-arrive. --error-on-warnings keeps soft findings from accumulating
# back to a baseline nobody reviews.
log_info "biome lint (gating — rule set in biome.jsonc; pinned by package-lock.json)"
"$repo_root/node_modules/.bin/biome" lint . --error-on-warnings

# oxlint (gating): the type-aware JS/TS lint half biome does not run here.
# Biome 2.6.9 does build a semantic model, but its typed rules sit in the
# NURSERY group (noFloatingPromises, noMisusedPromises, …), and this tree
# enables no nursery rule by policy (biome.jsonc is an explicit stable list),
# so no-floating-promises / no-base-to-string / require-array-sort-compare
# live here, powered by oxlint-tsgolint.
# npm-pinned pair under node_modules/.bin so linter and type provider move
# in one lockstep (the biome posture). Config = .oxlintrc.json: typeAware
# on; the tests override turns off no-floating-promises for **/tests/**
# because node:test treats every handler as fire-and-forget by design, not
# a bug to flag 219 times.
#
# The pinned pair cannot run on every host: @oxlint-tsgolint publishes no
# android-arm64 build (a typeAware run dies MODULE_NOT_FOUND) and
# @oxlint/binding-android-arm64 kills the process with SIGILL at dlopen. So the
# pinned binary is asked first, and a host that cannot run it runs the HOST's
# oxlint with typeAware off — every rule that needs no type checker — while
# saying what that leaves unproven.
#
# --deny-warnings is what carries the exit status, in BOTH branches. `-D warning`
# reads as a severity floor and is not one: -D/--deny names a RULE, so
# `-D warning` asked for a rule called "warning" and gated nothing (measured on
# the 1.95.0 pin, d243: a warning-level finding exits 0 under it and 1 under
# --deny-warnings). The earlier flag is gone rather than kept beside the real
# one, so no reader has to work out which of the two is live.
#
# The type-aware rules resolve each `pi-*` package's imports through THAT
# folder's node_modules (d107: one lock per folder, one pnpm store), so the leg
# acquires them first. Without the install those imports are `any` and the
# checker reports typescript/no-redundant-type-constituents on every type that
# reaches them — measured on a fresh checkout, absent once installed — which
# would make this gate's verdict a fact about whether `./check-types.sh` had run
# before, not about the code.
unit_npm_tools_ensure "$repo_root"
pnpm_tools_ensure "$repo_root"
log_info "oxlint (gating — type-aware JS/TS lint)"
_oxlint_pinned="$repo_root/node_modules/.bin/oxlint"
if [ -x "$_oxlint_pinned" ] && "$_oxlint_pinned" --version >/dev/null 2>&1; then
	( cd "$repo_root" && "$_oxlint_pinned" . --deny-warnings )
else
	_oxlint_host=$(command -v oxlint || true)
	[ -n "$_oxlint_host" ] ||
		log_die 96 "oxlint is not runnable on this host" \
			hint="./npm-tools.sh for the pinned pair, or the host package manager"
	_oxlint_cfg=$(mktemp)
	trap 'rm -f "$_oxlint_cfg"' EXIT
	sed 's/"typeAware": *true/"typeAware": false/' "$repo_root/.oxlintrc.json" >"$_oxlint_cfg"
	log_warn "the pinned oxlint cannot load here — the host's oxlint takes the leg with typeAware off" \
		pinned="$_oxlint_pinned" host="$_oxlint_host" \
		unproven="typescript/no-floating-promises, typescript/no-misused-promises, typescript/require-array-sort-compare"
	( cd "$repo_root" && "$_oxlint_host" . --deny-warnings --config "$_oxlint_cfg" )
fi

# check-types (gating): the tsconfig strictness program — tsc over every .mjs
# with checkJs and the flag set in tsconfig.json. None of the gates above can
# stand in for it: biome reports only the nursery typed rules this tree does
# not enable, and oxlint's typeAware enables its typed RULE subset
# (no-floating-promises, …) rather than the compiler's diagnostics —
# `--type-check` is the experimental flag that reports those, and the tsconfig
# program is the supported one. The leg was
# missing while tsconfig.json's own comment claimed the program complete, so
# findings accumulated unchecked (pi-neuralwatt-provider landed clean; the benchmark
# units did not). check-types.sh installs what it reads, so it costs a stamp
# check on a host that already has both toolchains.
log_info "check-types (gating — tsc, checkJs, strict; tsconfig.json)"
"${repo_root}/check-types.sh" ||
	log_die 96 "type check failed" \
		hint="run ./check-types.sh to see the findings; the types live in the JSDoc beside the code"

# knip — the dead-code gate (unused files, unused exports). This is the
# mechanical teeth for the fold discipline (docs/d039/d072): an export no
# consumer imports is a finding, not a style opinion. The one hand-maintained
# input is the entry list in knip.jsonc — this repo has no bin/main field, so
# "which files the shims and the pi host actually execute" is operator
# knowledge a graph walk cannot derive (the WHY for every entry is in that
# file). The tool is pinned to an AGED release on purpose, not @latest: the
# pin is the cooldown (a deliberate human decision, matching the toolchain's
# minimum_release_age posture), and a moving target would change what the
# gate means between runs. `npm ci --ignore-scripts` runs no package
# lifecycle code, so the check itself carries no install-time code execution.
log_info "knip (gating — unused files/exports; entry contract in knip.jsonc)"
( cd "$repo_root" && "$repo_root/node_modules/.bin/knip" )

# ruff (gating): the python lint gate. No [tool.ruff] select exists on
# purpose — the gate runs ruff 0.17's default surface (407 enabled codes,
# measured green 2026-11-06); target-version derives from pyproject's
# requires-python. A hand-written family list would either drift from that
# default or silently drop rules the default keeps.
log_info "ruff (gating — python lint)"
dev_tool_run ruff ruff check .

# uv sync --frozen: ty's prerequisite and the python gate's npm-ci —
# installs the tracked uv.lock into .venv exactly; --frozen fails on a
# stale lock instead of silently re-resolving it.
#
# The python legs are anchored at $repo_root rather than at the sweeping
# directory: uv.lock, pyproject.toml, .venv and the per-unit libs are repo-level
# facts, and `./lint.sh <dir>` used to cd away from them and abort in ty with
# `--python .venv: does not point to a Python executable` (measured; the
# documented `[path]` mode only reached that leg after the npm-tools.sh source
# was made cd-proof, d243). `uv sync` runs in the repo root for the same reason:
# uv would otherwise walk up to find the project while ty was handed a relative
# .venv that does not exist under the swept directory.
log_info "uv sync --frozen (ty's environment)"
( cd "$repo_root" && dev_tool_run uv uv sync --frozen )

# ty (gating): python type checking — tsc's counterpart. The flags carry
# what ty 0.0.95 parses but won't apply from [tool.ty.environment]
# (pyproject's NOTE); the search-path pair is the per-unit lib/ layout
# (docs/d113) that makes bare import log / import _hf_cache resolve the
# way the scripts are written to run.
log_info "ty (gating — python types)"
dev_tool_run ty ty check . --python "$repo_root/.venv" \
	--extra-search-path "$repo_root/llm-local-inference/lib" \
	--extra-search-path "$repo_root/llm-local-inference" \
	--extra-search-path "$repo_root/datalakehouse"

# Capability-bearing URL gate (docs/d086): a funnel mount path in a tracked
# file is the mode A credential written down — it leaks the only credential
# mode A has and churns whenever the mount rotates. Any writer, any shape:
# the leak is textual, so a plain pattern is the whole detector. Fixtures
# use the canonical synthetic mount (all-zero UUID); anything else fails.
log_info "capability URL gate (gating — tracked files)"
if git grep -nE '[.]ts[.]net/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}' -- . \
	| grep -vF '00000000-0000-4000-8000-000000000000'; then
	echo "capability-bearing funnel URL in tracked files (docs/d086) — see lines above" >&2
	exit 1
fi

# Retired-root-lib gate (docs/d113): after the fold every unit owns its own
# `lib/`, so a reference that climbs out of the unit to reach one points at a
# folder that no longer exists. Nothing notices at lint time and nothing runs
# python in the sweep, which is how six llm-local-inference tools kept
# resolving `<repo-root>/lib` long after it was gone: `import log` only failed
# once an operator ran the script. Textual, like the gate above, because the
# break is a path, not a type. `*/tests/` is excluded on purpose — a test in
# `<unit>/tests/` climbing one level reaches its own unit's lib.
log_info "runner-copy gate (gating — tracked sources)"
# The interpreter runners live ONCE, at the repo root (docs/d138). A unit copy
# re-forks the pin — estige/build.sh had inlined the whole function before this
# existed — and a fork of a version pin is exactly the drift no gate would catch
# later, because the copy keeps working until the day it does not.
if _runner_copies=$(git ls-files '*/lib/node-run.sh' '*/lib/npm-run.sh'); then
	if [ -n "$_runner_copies" ]; then
		echo "per-unit runner copy — the pin is ./node-run.sh at the repo root (docs/d138):" >&2
		echo "$_runner_copies" >&2
		exit 1
	fi
fi

log_info "retired-root-lib gate (gating — tracked sources)"
# HERE.parent is NOT itself a finding: llm-local-inference/run_all.py reaches the
# repo-root node-run.sh that way, which is the d138 rule (the runner lives once,
# at the root). What the gate must catch is that climb used to reach a root
# lib/: parent.parent, or HERE.parent followed by a path containing lib.
if git grep -nE 'parent[.]parent|HERE[.]parent[[:space:]]*/[[:space:]]*[^[:space:]]*lib' -- '*.py' \
	|| git grep -nE '[.][.]/lib/' -- '*.mjs' '*.sh' '*.jq' '*.ts' ':(exclude)*/tests/*'; then
	echo "reference to a lib/ outside the unit's own (docs/d113) — see lines above" >&2
	exit 1
fi

# Existence-probe gate, namespace half (docs/d228). biome's
# noRestrictedImports bans the named `existsSync` import — the mechanical teeth
# for the rule, with the legitimate classifiers allow-listed in biome.jsonc —
# but it cannot see the call reached through a namespace import (`fs.existsSync`),
# which is the same guard wearing a different import. No site uses that form; this
# grep is what keeps one from arriving unnoticed. Tests are exempt on the same
# ground as the biome override: an assertion on the state a run left behind is an
# answer, not a permission.
log_info "existence-probe gate (gating — namespace form; docs/d228)"
# No \b here: git grep's ERE has no word boundary (measured — it silently
# matches nothing), so the leading class is spelled out.
if git grep -nE '(^|[^[:alnum:]_])(fs|fsp|fsPromises)[.](existsSync|exists)[(]' -- '*.mjs' '*.ts' '*.js' ':(exclude)*/tests/*'; then
	echo "namespace existence probe (docs/d228) — ask the act for its own ENOENT; the allowed classifiers are biome.jsonc's overrides" >&2
	exit 1
fi

# Spec-graph contract gate (docs/d140): the frontmatter invariants
# docs/spec-graph-standard.md states and the ThinkRail validator does not check
# — the vocabulary, titles, id spelling, the nesting rules, and the file/edge
# agreement. Offline and textual: it walks markdown and fetches nothing.
log_info "spec graph (gating — docs/spec-graph-standard.md)"
# The script is named by ABSOLUTE path and the graph root is passed explicitly:
# spec-check reads the tree it walks from its argv (default: its cwd) and the
# `[path]` mode has already cd'd away, so a relative script path failed to load
# and an implicit root validated only the swept subtree — every record parented
# to a unit then read as dangling (docs/d243).
"$repo_root/node-run.sh" "$repo_root/docs/spec-check.mjs" "$repo_root" ||
	log_die 96 "spec graph is off-contract" \
		hint="fix the findings above (docs/spec-graph-standard.md)"

# Documentation-code gate (docs/d272): the code a document carries — the
# language its fence claims, the paths that code names, and the links between
# documents. The prose has had a contract and a gate since d142; the code inside
# the documents had neither, so a fence could claim `json` over a transcript and
# a `./build.sh` could outlive the script it named by two refactors.
#
# Placed after the python legs on purpose: the py/python blocks are parsed by
# `.venv`'s interpreter, which `uv sync --frozen` above installs. On a host
# without one the script says so and reports those blocks unparsed rather than
# failing a box that cannot run python (the skip posture of the Go and Java legs).
log_info "documentation code (gating — docs/writing-style.md, docs/d272)"
"$repo_root/node-run.sh" "$repo_root/docs/code-check.mjs" "$repo_root" ||
	log_die 96 "documentation code is off-contract" \
		hint="fix the findings above (docs/writing-style.md's 'Code in documents')"

# golangci-lint — the Go lint gate (docs/d137). Each Go unit carries its own
# rule set (estige/.golangci.yml, otel-flightrecorder/.golangci.yml), so it
# travels with the unit on the docs/d082 split.
#
# Two things separate this leg from the mise tools above:
#   - it needs a WORKING go toolchain on PATH, not a mise shim: golangci-lint
#     shells out to `go list`. The three-step probe is test.sh's (docs/d123);
#     a host with no Go skips loudly, because a laptop with no toolchain
#     cannot be asked to lint Go.
#   - it is PINNED, not @latest: a linter's rule set IS the gate's meaning, so
#     a floating pin would change what green means between runs (the biome
#     posture, docs/d107). The pin lives here because the repo commits no
#     mise.toml (docs/d051/d082); Termux has no mise and takes whatever
#     `pkg install golangci-lint` ships, so a bump there re-runs the survey.
log_info "golangci-lint (gating — Go; per-unit .golangci.yml, docs/d137)"
# Both binaries are resolved to REAL paths and placed first on PATH: the child
# `go list` would otherwise resolve the mise SHIM, which errors "no version is
# set" because this repo pins no bare `go` (docs/d051). On a dev host
# dev_tool_bin also acquires the tool (docs/d139); on Termux/mise-less hosts a
# missing toolchain skips the leg loudly, because a box with no Go cannot be
# asked to lint Go.
if [ ! -d estige ] && [ ! -d otel-flightrecorder ]; then
	log_info "skipped — no Go units under $root"
elif ! _go_bin=$(dev_tool_bin go); then
	log_warn "skipped — no go toolchain" hint="./dev-tools.sh go (or the host package manager)"
else
	_golangci=$(dev_tool_bin golangci-lint) ||
		log_die 96 "golangci-lint is not obtainable" hint="./dev-tools.sh golangci-lint"
	PATH="$(dirname "$_go_bin"):$PATH"
	export PATH
	# config verify is the schema gate first: in v2 a typo'd key makes
	# golangci-lint silently drop the whole config, so the schema check runs
	# before the lint.
	for _go_unit in estige otel-flightrecorder; do
		[ -d "$_go_unit" ] || continue
		( cd "$_go_unit" && "$_golangci" config verify && "$_golangci" run ./... )
	done
fi

# sbex static analysis — the Java gate (docs/d219). Three Maven plugins run
# under -Pstatic (Checkstyle at validate; PMD and SpotBugs at verify) plus
# javac's -Xlint:all -Werror: no SonarQube server, no scanner upload, and the
# exit status is the quality gate. The analyzers resolve from Maven Central on
# the first run and stay in ~/.m2 (the Go leg's module cache has the same
# posture); a host without a JDK or Maven skips loudly, because a box that
# cannot build Java cannot be asked to lint it.
log_info "sbex static analysis (gating — Java; rule files in sbex/, docs/d219)"
if [ ! -d sbex ]; then
	log_info "skipped — no sbex/ under $root"
elif ! _java_bin=$(dev_tool_bin java); then
	log_warn "skipped — no JDK 21 toolchain" hint="./dev-tools.sh java (or the host package manager)"
elif ! _mvn_bin=$(dev_tool_bin maven mvn); then
	log_warn "skipped — no Maven toolchain" hint="./dev-tools.sh maven (or the host package manager)"
else
	# mvn is a shell script that reads JAVA_HOME, and dev_tool_bin hands back the
	# real JDK binary. java.home is the authoritative JDK home: a package-managed
	# java is usually a symlink through alternatives, so its parent directory is
	# not the JDK. Prepending both bins puts the real java/mvn ahead of a version
	# manager's shim (the golangci-lint leg's PATH reason).
	JAVA_HOME=$("$_java_bin" -XshowSettings:properties -version 2>&1 |
		awk -F'= ' '/java.home =/ { print $2; exit }')
	[ -n "$JAVA_HOME" ] || log_die 96 "cannot read java.home from $_java_bin"
	PATH="$(dirname "$_java_bin"):$(dirname "$_mvn_bin"):$PATH"
	# SBEX_MVN rides env because node-run.sh's mise branch rebuilds PATH; the
	# unit entry reads it before falling back to a PATH lookup (sbex/lint.mjs).
	SBEX_MVN="$_mvn_bin"
	export JAVA_HOME PATH SBEX_MVN
	"$repo_root/node-run.sh" "$repo_root/sbex/lint.mjs"
fi
