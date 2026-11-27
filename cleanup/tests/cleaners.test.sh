#!/bin/sh
# cleaners.test.sh — acceptance criteria for cleanup/DESIGN.md.
# Builds its own tree under mktemp; never touches a real work tree.
set -eu

DIR=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' 0

ROOT="$WORK/tree"
mkdir -p "$ROOT/repo-tracked/dist" "$ROOT/repo-ignored/build" "$ROOT/repo-warn/out" "$ROOT/plain/out"
printf 'source\n' >"$ROOT/repo-tracked/dist/app.js"
printf 'build/\n' >"$ROOT/repo-ignored/.gitignore"
printf 'gen\n' >"$ROOT/repo-ignored/build/app.js"
printf 'maybe-source\n' >"$ROOT/repo-warn/out/app.js"
printf 'junk\n' >"$ROOT/plain/out/app.js"
(cd "$ROOT/repo-tracked" && git init -q && git add dist/app.js)
(cd "$ROOT/repo-ignored" && git init -q && git add .gitignore)
(cd "$ROOT/repo-warn" && git init -q)
mkdir -p "${ROOT}/maven-ignored/target/classes" "${ROOT}/maven-ignored/target/nested/target" \
	"${ROOT}/maven-plain/target/classes" "${ROOT}/plain/target"
printf '<project/>\n' >"${ROOT}/maven-ignored/pom.xml"
printf 'target/\n' >"${ROOT}/maven-ignored/.gitignore"
printf 'class\n' >"${ROOT}/maven-ignored/target/classes/App.class"
printf 'nested\n' >"${ROOT}/maven-ignored/target/nested/target/App.class"
printf '<project/>\n' >"${ROOT}/maven-plain/pom.xml"
printf 'class\n' >"${ROOT}/maven-plain/target/classes/App.class"
printf 'other-tool\n' >"${ROOT}/plain/target/artifact"
(cd "${ROOT}/maven-ignored" && git init -q && git add pom.xml .gitignore)

fails=0
assert_eq() { # assert_eq <description> <expected> <actual>
	if [ "$2" = "$3" ]; then
		printf 'ok   %s\n' "$1"
	else
		printf 'FAIL %s: expected [%s], got [%s]\n' "$1" "$2" "$3"
		fails=$((fails + 1))
	fi
}
count() { # count <jsonlines> <fixed pattern> — matching lines; 0 is not an error
	printf '%s\n' "$1" | grep -c -F -- "$2" || true
}
assert_count() { # assert_count <description> <expected> <jsonlines> <pattern>
	n=$(count "$3" "$4")
	assert_eq "$1" "$2" "$n"
}
assert_dir() { # assert_dir <description> <expected 0|1> <path>
	if [ -d "$3" ]; then actual=1; else actual=0; fi
	assert_eq "$1" "$2" "$actual"
}

# Dry-run classifies every candidate and removes nothing.
dry=$(sh "$DIR/clean-js-builds.sh" "$ROOT")
assert_count "I1: tracked path is skipped" 1 "$dry" '"msg":"skipped tracked path"'
assert_count "I2: no git signal is kept and warned" 1 "$dry" '"msg":"kept path without a git signal"'
assert_count "I3/I4: ignored and outside-repo paths are candidates" 2 "$dry" '"msg":"would remove"'
assert_count "dry-run emits one summary" 1 "$dry" '"msg":"cleanup summary"'
assert_dir "R3: dry-run keeps the ignored build" 1 "$ROOT/repo-ignored/build"
assert_dir "R3: dry-run keeps the outside-repo build" 1 "$ROOT/plain/out"

# --apply removes only the ignored and outside-repo candidates.
sh "$DIR/clean-js-builds.sh" --apply "$ROOT" >/dev/null
assert_dir "I1: tracked path survives --apply" 1 "$ROOT/repo-tracked/dist"
assert_dir "I2: warned path survives --apply" 1 "$ROOT/repo-warn/out"
assert_dir "I3: ignored path is removed" 0 "$ROOT/repo-ignored/build"
assert_dir "I4: outside-repo path is removed" 0 "$ROOT/plain/out"

# Re-running immediately lists zero items.
again=$(sh "$DIR/clean-js-builds.sh" "$ROOT")
assert_count "R5: idempotent re-run has zero items" 1 "$again" '"items":"0"'

# Maven targets need a sibling pom.xml; without a working mvn the heuristic
# removes only those, once per outer target.
NO_MVN="${WORK}/no-mvn"
mvn_dry=$(MVN="${NO_MVN}" sh "${DIR}/clean-maven-target.sh" "${ROOT}")
assert_count "Maven: pom-backed targets are candidates" 2 "${mvn_dry}" '"msg":"would remove"'
assert_count "Maven: target without a pom.xml is ignored" 0 "${mvn_dry}" "${ROOT}/plain/target"
assert_count "Maven: nested target is not listed twice" 0 "${mvn_dry}" "${ROOT}/maven-ignored/target/nested/target"
MVN="${NO_MVN}" sh "${DIR}/clean-maven-target.sh" --apply "${ROOT}" >/dev/null
assert_dir "Maven: ignored target is removed" 0 "${ROOT}/maven-ignored/target"
assert_dir "Maven: outside-repo target is removed" 0 "${ROOT}/maven-plain/target"
assert_dir "Maven: target without a pom.xml survives" 1 "${ROOT}/plain/target"
mvn_again=$(MVN="${NO_MVN}" sh "${DIR}/clean-maven-target.sh" "${ROOT}")
assert_count "Maven: idempotent re-run has zero items" 1 "${mvn_again}" '"items":"0"'

# A working mvn cleans each project itself; the dry-run never invokes it.
CLI="${WORK}/mvn-cli"
mkdir -p "${CLI}/app/target" "${CLI}/lib/target" "${CLI}/plain/target"
printf '<project/>\n' >"${CLI}/app/pom.xml"
printf '<project/>\n' >"${CLI}/lib/pom.xml"
printf 'class\n' >"${CLI}/app/target/App.class"
printf 'class\n' >"${CLI}/lib/target/App.class"
printf 'other-tool\n' >"${CLI}/plain/target/artifact"
mkdir -p "${WORK}/bin"
cat >"${WORK}/bin/mvn" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" >>"${MVN_LOG}"
case "$*" in
	-version) exit 0 ;;
esac
for arg do
	case "$arg" in
		-f) shift; pom=$1 ;;
	esac
done
[ -n "${pom:-}" ] || exit 1
rm -rf "$(dirname "$pom")/target"
FAKE
chmod +x "${WORK}/bin/mvn"
MVN_LOG="${WORK}/mvn-calls"
export MVN_LOG
: >"${MVN_LOG}"
mvn_cli_dry=$(MVN="${WORK}/bin/mvn" sh "${DIR}/clean-maven-target.sh" "${CLI}")
assert_count "Maven CLI: dry-run lists both projects" 2 "${mvn_cli_dry}" '"msg":"would remove"'
assert_count "Maven CLI: dry-run does not invoke clean" 0 "$(cat "${MVN_LOG}")" clean
MVN="${WORK}/bin/mvn" sh "${DIR}/clean-maven-target.sh" --apply "${CLI}" >/dev/null
assert_count "Maven CLI: one clean per project" 2 "$(cat "${MVN_LOG}")" clean
assert_count "Maven CLI: clean is non-recursive" 2 "$(cat "${MVN_LOG}")" -N
assert_dir "Maven CLI: app target is removed" 0 "${CLI}/app/target"
assert_dir "Maven CLI: lib target is removed" 0 "${CLI}/lib/target"
assert_dir "Maven CLI: target without a pom.xml survives" 1 "${CLI}/plain/target"

# A clean goal that cannot run falls back to removing the target directly.
FAILROOT="${WORK}/mvn-fail"
mkdir -p "${FAILROOT}/app/target"
printf '<project/>\n' >"${FAILROOT}/app/pom.xml"
printf 'class\n' >"${FAILROOT}/app/target/App.class"
cat >"${WORK}/bin/failing-mvn" <<'FAKE'
#!/bin/sh
case "$*" in
	-version) exit 0 ;;
esac
exit 1
FAKE
chmod +x "${WORK}/bin/failing-mvn"
fail_out=$(MVN="${WORK}/bin/failing-mvn" sh "${DIR}/clean-maven-target.sh" --apply "${FAILROOT}")
assert_count "Maven CLI: failed clean warns" 1 "${fail_out}" '"msg":"mvn clean failed"'
assert_count "Maven CLI: failed clean removes the target" 1 "${fail_out}" '"msg":"removed"'
assert_dir "Maven CLI: fallback removed the target" 0 "${FAILROOT}/app/target"

# Exit statuses.
status=0
sh "$DIR/clean-js-builds.sh" "$WORK/nonexistent" >/dev/null 2>&1 || status=$?
assert_eq "R6: missing root -> exit 1" 1 "$status"
status=0
sh "$DIR/clean-js-builds.sh" --bad-option >/dev/null 2>&1 || status=$?
assert_eq "R6: unknown option -> exit 2" 2 "$status"
status=0
sh "$DIR/clean-js-builds.sh" --help >/dev/null 2>&1 || status=$?
assert_eq "R6: --help -> exit 0" 0 "$status"

# run-all.sh runs only clean-*.sh; git-gc.sh stays out.
all=$(sh "$DIR/run-all.sh" "$ROOT")
assert_count "R1: run-all includes clean-js-builds.sh" 1 "$all" '"script":"clean-js-builds.sh"'
assert_count "R1: run-all includes clean-maven-target.sh" 1 "$all" '"script":"clean-maven-target.sh"'
assert_count "R1: run-all excludes git-gc.sh" 0 "$all" '"script":"git-gc.sh"'

if [ "$fails" -gt 0 ]; then
	printf '%s test(s) failed\n' "$fails"
	exit 1
fi
printf '%s\n' "all cleanup tests passed"
