#!/bin/sh
# freshness.sh — is the committed data cache still what its upstream serves?
#
# WHAT IT IS: the third repo-wide sweep, and the only one allowed to touch the
# network. ./lint.sh and ./test.sh stay offline by contract, which is exactly
# why staleness kept landing: a regenerated data file looks perfect in an
# offline gate (it parses, its tests pass, its shape is right) and only review
# could notice it had drifted from upstream (docs/d122). Freshness is a claim
# about the outside world, so it needs its own gate, run when the network is
# there, never as a review catch.
#
# The pi extension generate scripts were retired with npm-run.sh (docs/d295):
# they were stubs that carried no committed artifact. The remaining gate is the
# offline HF manifest audit for llm-local-inference:
#
#   llm-local-inference: `fetch_hf_manifests.py --offline`
#       The HF manifests are refreshed from the Hub, but their *audit* is
#       offline: every configured `--model` must still resolve inside the
#       cached manifest tree. That catches the failure a refresh hides — a
#       hand-edited entry that no longer names a real file — without a
#       network call. Needs `uv`; skipped when it is absent.
#
# Usage: ./freshness.sh [--quiet]   (from any directory)

set -eu

# shellcheck source-path=SCRIPTDIR source=log.sh
. "$(dirname "$0")/log.sh"
LOG_TOOL='freshness'
export LOG_TOOL

root="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
cd "$root"

quiet=0
case "${1:-}" in
--quiet) quiet=1 ;;
--help | -h)
	sed -n '2,/^Usage:/p' "$0" | sed 's/^# \{0,1\}//'
	exit 0
	;;
"") ;;
*)
	log_die 2 "unknown argument: $1" hint="usage: ./freshness.sh [--quiet]"
	;;
esac

failed=0
skipped=0
checked=0

# The HF audit is offline, so its absence is a *tool* absence, not a network
# one: skipping silently would hide a permanently unrun check behind an
# environment that never had uv, which is the drift this script exists to stop.
if command -v uv >/dev/null 2>&1; then
	[ "$quiet" = 1 ] || log_info "check" unit="llm-local-inference"
	if (cd llm-local-inference && uv run --quiet 10-fetch-hf-manifests.py --offline >/dev/null); then
		checked=$((checked + 1))
	else
		log_error "stale — a configured model no longer resolves in the cached manifest" \
			unit="llm-local-inference" hint="re-run: cd llm-local-inference && uv run 10-fetch-hf-manifests.py"
		failed=$((failed + 1))
	fi
else
	log_warn "skipped — uv is not installed, so the HF manifest audit did not run" \
		unit="llm-local-inference"
	skipped=$((skipped + 1))
fi

if [ "$failed" -gt 0 ]; then
	log_error "freshness gate failed" checked="$checked" stale="$failed" skipped="$skipped"
	exit 1
fi
log_info "freshness gate passed" checked="$checked" skipped="$skipped"
