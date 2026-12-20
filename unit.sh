#!/bin/sh
# unit.sh — the cheap half of the sweep: the tests that need nothing but the
# host's own `sh`, `bash`, `uv`/Python and node (docs/d279).
#
# WHAT IT IS FOR: the loop while working. It runs the node sweep and the local
# shell tests and STOPS at the first failure, because the first failure is the
# one to read — the point of this runner is a fast yes/no, not a census. When a
# red test is not the one you just touched, `./test.sh` is the runner that keeps
# going and lists everything broken.
#
# WHAT IT LEAVES OUT, and why the omission is not a hole: a test that needs a
# capability this host may not have (a JDK, a real duckdb, a live daemon on the
# network) belongs to the full sweep, and each such test says so in its own
# header with `# sweep-class: host`. The marker lives in the test rather than in
# a list here so that adding a host-dependent test needs no edit to this file,
# and so the reason sits next to the test that owns it. Every one of them skips
# loudly when its capability is missing, so the full sweep still reports them
# honestly on a host that cannot run them.
#
# The naming is the contract, as in test.sh: tests sit beside their subject
# (docs/d297), as `*_test.py`, `*.test.mjs` or `*.test.sh`, so a new test is
# picked up without editing this file.
#
# Usage: ./unit.sh   (from any directory)

set -eu

# shellcheck source-path=SCRIPTDIR source=log.sh
. "$(dirname "$0")/log.sh"

LOG_TOOL='unit'
export LOG_TOOL

root="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
cd "$root"

# Tests sit beside their subject (docs/d297): one level under a unit, or two
# under a nested copy unit (datalakehouse/firefox-extension, docs/d204).
log_info "node tests (colocated *.test.mjs)"
node_suite() {
	set --
	for t in ./*/*.test.mjs ./*/*/*.test.mjs; do
		[ -e "$t" ] || continue
		set -- "$@" "$t"
	done
	[ "$#" -gt 0 ] || return 0
	"$root/node-run.sh" --test "$@"
}
node_suite

log_info "python tests (colocated *_test.py)"
python_test() {
	if [ -x "$root/.venv/bin/python" ]; then
		"$root/.venv/bin/python" "$1"
	elif command -v uv >/dev/null 2>&1; then
		uv run --quiet --no-project python "$1"
	elif command -v python3 >/dev/null 2>&1; then
		python3 "$1"
	else
		echo "skip - no python interpreter or uv (python tests are stdlib-only)" >&2
	fi
}
for t in ./*/*_test.py ./*/*/*_test.py; do
	[ -e "$t" ] || continue
	log_debug "run" script="$t"
	python_test "$t"
done

log_info "local shell tests (every *.test.sh without '# sweep-class: host')"
for t in ./*/*.test.sh ./*/*/*.test.sh; do
	[ -e "$t" ] || continue
	if grep -q '^# sweep-class: host' "$t"; then
		log_debug "skipped (host capability)" script="$t"
		continue
	fi
	log_debug "run" script="$t"
	sh "$t"
done

log_info "unit sweep passed"
