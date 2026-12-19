#!/bin/sh
# test.sh — the full sweep: every leg, every failure, one TAP stream (docs/d279).
#
# WHAT IT IS: the "is anything broken anywhere" view, and the one runner that
# composes. It never stops at the first red test — a sweep that aborts on failure
# can only ever show one broken test, and a tree with two sat unseen behind the
# first (the reason this file is shaped the way it is). Each test file is one TAP
# point named by its path, a failure carries that file's output as `#`
# diagnostics, and the stream ends with its plan and a list of the failures.
#
# WHAT IT IS NOT: the loop while working. `./unit.sh` runs the cheap legs and
# stops at the first failure, which is what a fast yes/no wants. This runner pays
# for the census: one node process per test file (so a failure names the file),
# the Go suite, and every shell test including the ones that need a host
# capability (`# sweep-class: host`).
#
# The globs are the contract: a new `*/tests/test_*.py`, `*/tests/*.test.mjs`
# or `*/tests/*.sh` is picked up without editing this file, so a unit cannot
# add a test the sweep silently skips. It owns no test of its own.
#
# Go units are the exception to "tests are files the globs can see": their suites
# live in-package (`*_test.go`), so each is run explicitly below. That leg used to
# be missing entirely — the egress parser's refusal cases were red on
# `go test ./...` while the sweep stayed green, which is how a broken test sat in
# the tree unnoticed.
#
# Usage: ./test.sh   (from any directory)

set -u

# shellcheck source-path=SCRIPTDIR source=log.sh
. "$(dirname "$0")/log.sh"
# shellcheck source-path=SCRIPTDIR source=dev-tools.sh
. "$(dirname "$0")/dev-tools.sh"
LOG_TOOL='test'
export LOG_TOOL
# stdout IS the TAP stream here, so the sweep's own log lines go to stderr — a
# consumer reading the points must not meet `{"msg":...}` between them (log.sh
# documents LOG_STREAM for exactly this: the run whose stdout is a payload).
LOG_STREAM='stderr'
export LOG_STREAM

root="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
cd "$root"

points=0
failed_names=$(mktemp)
trap 'rm -f "$failed_names"' 0

# One TAP point per test file: `ok`/`not ok`, its output as diagnostics when red.
# The exit status is the whole verdict, which is why a shell test can stay a
# plain script with `set -eu` — becoming TAP at this grain costs the tests
# nothing.
run_point() {
	_name=$1
	shift
	points=$((points + 1))
	_log=$(mktemp)
	# Each test runs in the environment it had before this runner existed, with
	# one exception undone: LOG_STREAM is unset so a tool that logs JSON on
	# stdout is not silently pushed to stderr by the sweep's own stream choice
	# (cleanup's tests parse exactly that output). A subshell, not `env`, because
	# a leg here may be a shell function.
	if (
		unset LOG_STREAM
		"$@"
	) >"$_log" 2>&1; then
		printf 'ok %d - %s\n' "$points" "$_name"
	else
		printf 'not ok %d - %s\n' "$points" "$_name"
		sed 's/^/# /' "$_log"
		printf 'not ok %d - %s\n' "$points" "$_name" >>"$failed_names"
	fi
	rm -f "$_log"
}

# A missing capability is a skip, not a pass and not a failure: TAP carries it,
# so a reader can tell "ran and passed" from "could not run here".
skip_point() {
	points=$((points + 1))
	printf 'ok %d - %s # SKIP %s\n' "$points" "$1" "$2"
}

go_suite() {
	(
		cd "$1"
		CGO_ENABLED=0 "$2" test ./...
	)
}

# The container commands carry //go:build ignore because each runs alone under
# `go run <file>` (d236), so `go test ./...` never compiles them — a broken image
# or launch argv would otherwise surface first for the operator. Each is compiled
# separately: they share a package and each declares main.
go_commands_compile() {
	(
		cd estige
		for cmd in build.go run.go; do
			CGO_ENABLED=0 "$1" build -o /dev/null "$cmd" || return 1
		done
	)
}

# Two depths on purpose: a unit is a top-level folder, and a nested unit is a
# folder inside one (datalakehouse/firefox-extension is a copyable unit of its
# own, docs/d204). A single-level glob would run its tests - nowhere, which is
# the failure mode this sweep exists to prevent.
log_info "node tests (one point per file)"
for t in ./*/tests/*.test.mjs ./*/*/tests/*.test.mjs; do
	[ -e "$t" ] || continue
	run_point "$t" "$root/node-run.sh" --test "$t"
done

# Python tests are the unit suites' second half: one TAP point per file, the
# same way node tests are counted. The interpreter is the repo venv when it
# exists, else uv's no-project interpreter, else the host's python3; a host
# with none of them skips loudly rather than reporting a false pass.
python_test() {
	if [ -x "$root/.venv/bin/python" ]; then
		"$root/.venv/bin/python" "$1"
	elif command -v uv >/dev/null 2>&1; then
		uv run --quiet --no-project python "$1"
	elif command -v python3 >/dev/null 2>&1; then
		python3 "$1"
	else
		echo "skip - no python interpreter or uv (python tests are stdlib-only)" >&2
		return 77
	fi
}
log_info "python tests (one point per file)"
if [ -x "$root/.venv/bin/python" ] || command -v uv >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1; then
	for t in ./*/tests/test_*.py ./*/*/tests/test_*.py; do
		[ -e "$t" ] || continue
		run_point "$t" python_test "$t"
	done
else
	for t in ./*/tests/test_*.py ./*/*/tests/test_*.py; do
		[ -e "$t" ] || continue
		skip_point "$t" "no python interpreter or uv"
	done
fi

# Go toolchain acquisition is dev-tools.sh's job now (docs/d139); the reason
# d123 gave for the probe still holds inside it — a mise SHIM on PATH is not
# proof of a toolchain (`go version` is), and on a sandbox host the shims are off
# PATH entirely. A host with no Go reports the two Go points as skipped rather
# than red: the suite is real, but a box with no go cannot be asked to run it.
log_info "Go suites (in-package tests, needs a go toolchain)"
if _go_bin=$(dev_tool_bin go) && _go_ver=$("$_go_bin" version 2>/dev/null); then
	log_info "go toolchain" path="$_go_bin" version="$_go_ver"
	run_point "estige suite" go_suite estige "$_go_bin"
	run_point "otel-flightrecorder suite" go_suite otel-flightrecorder "$_go_bin"
	run_point "estige commands compile" go_commands_compile "$_go_bin"
else
	skip_point "estige suite" "no go toolchain"
	skip_point "otel-flightrecorder suite" "no go toolchain"
	skip_point "estige commands compile" "no go toolchain"
fi

# The sweep owns no test of its own and no unit has to ship a shell one: a
# folder that moved its checks into *.test.mjs leaves this glob unmatched, and
# an unmatched glob is a literal path, not a test — skip it rather than dying.
log_info "shell tests (one point per file)"
for t in ./*/tests/*.sh; do
	[ -e "$t" ] || continue
	run_point "$t" sh "$t"
done

printf '1..%d\n' "$points"

if [ -s "$failed_names" ]; then
	log_error "sweep failed" failures="$(wc -l <"$failed_names" | tr -d ' ')"
	cat "$failed_names"
	exit 1
fi
log_info "sweep passed" points="$points"
