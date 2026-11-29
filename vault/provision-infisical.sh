#!/bin/sh
# provision-infisical.sh — how this host gets the CLI its env chain runs.
#
# WHY it belongs to the vault unit (docs/d255): obtaining a secret and obtaining
# the binary that fetches it are one subject, and the second is platform work
# no other unit should carry. A unit that needs secrets runs
# ./vault/environment.sh, which resolves whatever this script produced; nothing
# here is about estige, llm-local-inference or any other consumer.
#
# Two things live here:
#
#   1. the two tools the rest of the tree needs that Termux can only get from
#      "pkg" (nodejs, jq) — device prerequisites, not the CLI's;
#   2. the Infisical CLI itself, built from source on hosts with no official
#      release binary.
#
# THE CLI — one path: clone/pull the checkout, then "go build" it with the
# Android link flags below (VERIFIED on this Termux/Android host; the
# measurement record is docs/termux-build-audit.md):
#
#   clone https://github.com/Infisical/cli.git ->  ~/Infisical/cli
#   go build -ldflags="-checklinkname=0 …" .    ->  ~/Infisical/cli/infisical
#
# "go install github.com/Infisical/cli@main" used to stand in front of that
# path as an opportunistic primary, and is retired: it FAILS ON EVERY
# PLATFORM, not just Android. Upstream's go.mod carries "replace" directives
# (github.com/zalando/go-keyring and github.com/pion/turn/v4 -> Infisical
# forks) and "go install pkg@version" hard-rejects a module whose go.mod has
# them, before any compilation:
#
#   go: github.com/Infisical/cli@main (in github.com/Infisical/cli@v0.43.132):
#       The go.mod file for the module providing named packages contains one
#       or more replace directives. It must not contain directives that would
#       cause it to be interpreted differently than if it were the main module.
#
# Keeping the attempt reserved a future that has not arrived and cost a
# network round-trip plus a warning on every run, so the checkout build is the
# only code here. An earlier revision of this header also claimed the install
# path had REPLACED the clone maintenance ("no clone, no checkout refresh, no
# local build state"); that claim was wrong and is retracted — the clone +
# pull + build path is the real maintenance surface.
#
# --- ANDROID LINK FLAGS (the checkout build is needed on ALL platforms; the
# --- flags below are the Android-only part) --------------------------------
# A prebuilt install FAILS at LINK time on Android/arm64 with Go >= 1.23:
#
#   link: github.com/wlynxg/anet: invalid reference to net.zoneCache
#
# Dependency chain (confirmed with "go mod why -m github.com/wlynxg/anet"):
#
#   Infisical/infisical-merge/packages/gateway
#     -> pion/turn/v4
#     -> pion/transport/v3/stdnet
#     -> wlynxg/anet v0.0.5     (indirect dep in go.mod)
#
# anet is a fork of Go's net package that works around Android's NETLINK
# restrictions (Go issue #40569): on Android, net.Interfaces() /
# net.InterfaceAddrs() panic with "route ip+net: netlinkrib: permission
# denied", so anet drops the netlink Bind() and enumerates via ioctl instead.
# To reuse the stdlib internals it aliases an unexported symbol:
#
#   //go:linkname zoneCache net.zoneCache
#   var zoneCache ipv6ZoneCache
#
# That line lives ONLY in anet's interface_android.go — the sole anet file
# using //go:linkname — which is why the failure is ANDROID-SPECIFIC and
# upstream's Linux CI never hits it.  Since Go 1.23 the linker rejects
# //go:linkname references to symbols that have not declared themselves
# linkable (the -checklinkname check).  Upgrading is not an option: anet's
# latest release is still v0.0.5 and no pion/transport/v3 version drops it —
# so a LINKER FLAG is the fix (the anet README documents the same flag).
#
# Verified on Termux/Android (aarch64, bionic libc, no root), Go 1.27.0
# android/arm64, ~1 GB RAM: "go build -p=1 -mod=mod -ldflags=..." of a
# checkout produces the working binary.
#
# The checkout is kept aligned with upstream (git pull --ff-only on every
# run; a failed pull is a warning — the existing checkout is still used).
#
# CONSUMPTION: ./vault/environment.sh (the explicit chain every secret consumer
# is exec'd through) resolves the binary in this order: $INFISICAL_BIN >
# ~/Infisical/cli/infisical (the checkout build below) > PATH > mise.  The
# chain is deliberately passive: it only consumes whatever binary this script
# produced, never builds anything itself, and dies with instructions pointing
# back at this script when no binary is found.
#
# Idempotent by construction (docs/d041): the checkout is the input, the pull
# keeps it aligned with upstream, and go's content-addressed build cache makes
# an unchanged rebuild near-instant. Nothing tests for a binary in front of
# the build and there is no FORCE to get past such a test — a re-run applies
# an upstream change instead of reporting that a binary already exists.
#
# Env overrides:
#   INFISICAL_SRC   checkout dir     (default $HOME/Infisical/cli)
#   INFISICAL_BIN   output binary    (default $src/infisical)
#   INFISICAL_URL   clone source     (default https://github.com/Infisical/cli.git)
#   INFISICAL_BRANCH upstream branch (default main)

set -eu

# shellcheck source-path=SCRIPTDIR/lib source=log.sh
. "$(dirname "$0")/lib/log.sh"
LOG_TOOL='build'
export LOG_TOOL

src="${INFISICAL_SRC:-$HOME/Infisical/cli}"
bin="${INFISICAL_BIN:-$src/infisical}"
url="${INFISICAL_URL:-https://github.com/Infisical/cli.git}"
branch="${INFISICAL_BRANCH:-main}"

# --- Termux prerequisites: nodejs and jq -----------------------------------
# Termux has no mise, so the two tools the rest of the tree needs that cannot
# be provisioned any other way here come from "pkg":
#
#   nodejs -> node   the .mjs generators (llm-local-inference + coding-agent,
#                    started through the root runners) run under the SYSTEM node on
#                    Termux — there is no mise to pin one.
#   jq               the SHELL workload-runtime.sh copies are jq-backed (their
#                    lib/workload-*.jq), and llm-local-inference/generate.mjs calls
#                    sandbox_has on every run. coding-agent/ no longer needs it:
#                    its workload API is a node module (docs/d119).
#
# Probed with -x at $PREFIX/bin — the directory "pkg" installs into — so the
# test answers the question that matters here ("is the pkg-provided tool
# present?") rather than "is there one somewhere on PATH?".
#
# Non-Termux hosts are untouched: there both come from mise, and running "pkg"
# outside Termux would be wrong.
#
# Best-effort on purpose: "pkg install" is the only way to acquire these here,
# but the CLI build needs neither, so an unavailable or failed install is
# reported with the exact remedy and the run continues — an offline host with
# a checkout can still compile. (The retired SKIP_PKG=1 opted out of the
# attempt for that case and kept the missing prerequisite reported; the attempt
# itself now reports the same thing, so the flag had nothing left to say.)
case "${PREFIX:-}" in
	*/com.termux/*) _termux=1 ;;
	*) _termux=0 ;;
esac

# _ensure_pkg <binary> <pkg name> <why the tree needs it> — Termux only.
_ensure_pkg() {
	_need_bin="$1"
	_need_pkg="$2"
	_need_why="$3"
	_need_path="$PREFIX/bin/$_need_bin"
	if [ -x "$_need_path" ]; then
		log_info "prerequisite present" bin="$_need_bin" path="$_need_path"
		return 0
	fi
	log_warn "prerequisite missing" bin="$_need_bin" pkg="$_need_pkg" \
		why="$_need_why"
	if ! command -v pkg >/dev/null 2>&1; then
		log_warn "Termux pkg not found — install it by hand" bin="$_need_bin" \
			cmd="pkg install $_need_pkg"
		return 0
	fi
	log_info "installing prerequisite via pkg" bin="$_need_bin" pkg="$_need_pkg"
	if pkg install -y "$_need_pkg" && [ -x "$_need_path" ]; then
		log_info "prerequisite installed" bin="$_need_bin" path="$_need_path"
		return 0
	fi
	log_warn "pkg install produced no binary — install it by hand" \
		bin="$_need_bin" cmd="pkg install $_need_pkg"
}

if [ "$_termux" = 1 ]; then
	_ensure_pkg node nodejs 'the .mjs generators run under the system node here'
	_ensure_pkg jq jq 'shell workload-runtime.sh workload_* API (lib/workload-*.jq)'
else
	log_debug "not Termux — skipping pkg provisioning (node/jq come from mise)"
fi

# --- the CLI --------------------------------------------------------------
# "go" is checked before the clone: a host that has not provisioned the
# toolchain gets the advice below instead of a pointless network pull.
command -v go >/dev/null 2>&1 || log_die 96 \
	"go toolchain not found (on Termux: pkg install golang)"

# Idempotent clone/refresh; a diverged checkout is a warning, not a fatal
# (delete ~/Infisical/cli and re-run for a fresh one).
if [ -e "$src" ]; then
	if [ -d "$src/.git" ]; then
		log_info "refreshing checkout" src="$src" branch="$branch"
		git -C "$src" pull --ff-only origin "$branch" \
			|| log_warn "pull failed — building the existing checkout" src="$src"
	else
		log_warn "checkout dir is not a git clone — skipping pull" src="$src"
	fi
else
	mkdir -p -- "$(dirname -- "$src")"
	log_info "cloning" url="$url" src="$src"
	git clone --depth=1 --branch "$branch" "$url" "$src"
fi

# Flags — see "ANDROID LINK FLAGS" in this file's header:
#   -checklinkname=0  THE Android-only fix: re-enables anet's linkname to net.zoneCache,
#                     which Go >= 1.23 rejects on Android (the only platform
#                     this source build is needed for in this tree)
#   -s -w             strip debug info -> less linker RAM on ~1 GB devices
#   -p=1 / GOGC=50    cap parallelism / GC pressure -> avoid OOM
#   -mod=mod          tolerate go.mod drift after an upstream pull
log_info "building infisical CLI (checkout build)" src="$src" bin="$bin"
GOGC=50 go build -C "$src" -p=1 -mod=mod \
	-ldflags="-checklinkname=0 -s -w" -o "$bin" .
chmod 0755 "$bin"
log_info "built infisical CLI" bin="$bin" branch="$branch"
