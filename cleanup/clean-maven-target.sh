#!/bin/sh
# clean-maven-target.sh — remove Maven build output under a root.
# Maven's own clean goal knows the configured build directory, so it is used
# when a working mvn is present; a target/-beside-pom.xml heuristic covers
# hosts without one.
set -eu
DIR=$(dirname "$0")
# shellcheck source-path=SCRIPTDIR/lib source=cleanup.sh
. "$DIR/lib/cleanup.sh"

usage() {
	cat <<EOF2
usage: clean-maven-target.sh [--apply] [root]
  remove target/ directories beside a pom.xml (Maven projects).
  Runs mvn clean when a working mvn is on PATH; MVN overrides the executable.
  Default: dry-run; tracked paths are skipped.
EOF2
}

init_cleanup "Maven target dirs" "$@"

# A mise shim can answer a PATH lookup yet fail to execute, so availability is
# a probe rather than a lookup (the rule vault/environment.sh applies to its chain).
MVN_BIN=""
if command -v "${MVN:-mvn}" >/dev/null 2>&1; then
	MVN_BIN=$(command -v "${MVN:-mvn}")
	if ! "$MVN_BIN" -version >/dev/null 2>&1; then
		MVN_BIN=""
	fi
fi

maven_clean() {
	target=$1
	project=$(dirname "$target")
	# -N: each module is its own candidate, so the reactor must not clean its
	# children twice. Maven resolves its clean plugin itself on first use.
	if ! "$MVN_BIN" -B -q -N -f "$project/pom.xml" clean >/dev/null 2>&1; then
		log_warn "mvn clean failed" path="$target" reason="using-target-heuristic"
		rm -rf "$target"
		return
	fi
	# A pom may declare another build directory; removing the literal target/
	# keeps the next run's report at zero items.
	[ ! -d "$target" ] || rm -rf "$target"
}

find "$ROOT" \
	\( -name .git -o -name node_modules -o -name '.venv*' -o -name venv \
	-o -name site-packages \) -prune -o \
	-name target -type d -print -prune \
	>"$TMPF" 2>/dev/null || true

while IFS= read -r p; do
	[ -n "$p" ] || continue
	[ -f "$(dirname "$p")/pom.xml" ] || continue
	if [ -n "$MVN_BIN" ]; then
		consider "$p" maven_clean
	else
		consider "$p"
	fi
done <"$TMPF"

report
