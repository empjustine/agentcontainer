#!/bin/sh
# vault/environment.sh — the chain's contract, tested WITHOUT a vault.
#
# What is pinned here:
#   - the target is resolved before any infisical call, so a bad target costs
#     nothing and exits 91 (docs/d059: resolution happens here, not in the CLI);
#   - the call the wrapper makes is the one d046 pins: one "run", --env, --path,
#     --projectId, --expand=false (values stay literal), --silent, then the
#     target and its argv;
#   - the target's exit status is the chain's.
#
# WHY a stub binary: the subject is the wrapper's argv and resolution order, not
# infisical. The stub records what it was handed and then execs the target,
# which is what "infisical run" does with the same words.
#
# Run: ./test.sh (or sh vault/tests/environment.test.sh)
set -eu

UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

check() {
	if [ "$2" = "$3" ]; then
		printf 'ok   %s\n' "$1"
	else
		printf 'FAIL %s (want %s, got %s)\n' "$1" "$3" "$2"
		fails=$((fails + 1))
	fi
}

# The stub: record argv, then exec whatever follows "--".
cat >"$tmp/infisical" <<'STUB'
#!/bin/sh
printf '%s' "$*" >"$STUB_ARGV"
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--" ]; then
		shift
		exec "$@"
	fi
	shift
done
exit 99
STUB
chmod +x "$tmp/infisical"

cat >"$tmp/target.sh" <<'TARGET'
#!/bin/sh
printf 'ran:%s\n' "$*"
exit 0
TARGET
chmod +x "$tmp/target.sh"

cat >"$tmp/failing.sh" <<'TARGET'
#!/bin/sh
exit 7
TARGET
chmod +x "$tmp/failing.sh"

# --- 1. no arguments ------------------------------------------------------
set +e
out=$(INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv1" sh "$UNIT/environment.sh" 2>&1)
code=$?
set -e
check "no arguments is a usage error (91)" "$code" 91
if [ -e "$tmp/argv1" ]; then argv1_state=called; else argv1_state=untouched; fi
check "no arguments never reaches the CLI" "$argv1_state" "untouched"
case "$out" in
	*"usage: ./vault/environment.sh"*) check "the usage names the new path" yes yes ;;
	*) check "the usage names the new path" no yes ;;
esac

# --- 2. a target that is neither a file nor on PATH -----------------------
set +e
out=$(INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv2" sh "$UNIT/environment.sh" ./no-such-target-here 2>&1)
code=$?
set -e
check "a missing target is exit 91" "$code" 91
if [ -e "$tmp/argv2" ]; then argv2_state=called; else argv2_state=untouched; fi
check "a missing target never reaches the CLI" "$argv2_state" "untouched"

# --- 3. the happy path: argv and the target's output ----------------------
set +e
out=$(INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv3" \
	sh "$UNIT/environment.sh" "$tmp/target.sh" one two 2>&1)
code=$?
set -e
argv=$(cat "$tmp/argv3" 2>/dev/null || echo "(no CLI call recorded)")
check "a real target runs" "$code" 0
case "$out" in
	*"ran:one two"*) check "the target receives its argv" yes yes ;;
	*) check "the target receives its argv" no yes ;;
esac
case "$argv" in
	"run --env=prod --path=/inference --projectId=628c46b6-a5d5-4671-9435-c205847397ce --expand=false --silent -- "*) check "the CLI call is the pinned one" yes yes ;;
	*) check "the CLI call is the pinned one" "no ($argv)" yes ;;
esac

# --- 4. INFISICAL_ENVIRONMENT selects the vault environment ----------------
INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv4" INFISICAL_ENVIRONMENT=staging \
	sh "$UNIT/environment.sh" "$tmp/target.sh" >/dev/null 2>&1 || true
case "$(cat "$tmp/argv4" 2>/dev/null || echo)" in
	*"--env=staging"*) check "INFISICAL_ENVIRONMENT picks the vault env" yes yes ;;
	*) check "INFISICAL_ENVIRONMENT picks the vault env" no yes ;;
esac

# --- 4b. INFISICAL_SECRET_PATH moves the fetch folder ---------------------
INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv6" INFISICAL_SECRET_PATH=/custom \
	sh "$UNIT/environment.sh" "$tmp/target.sh" >/dev/null 2>&1 || true
case "$(cat "$tmp/argv6" 2>/dev/null || echo)" in
	*"--path=/custom"*) check "INFISICAL_SECRET_PATH moves the fetch folder" yes yes ;;
	*) check "INFISICAL_SECRET_PATH moves the fetch folder" no yes ;;
esac

# --- 4c. an empty INFISICAL_SECRET_PATH counts as unset -------------------
INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv7" INFISICAL_SECRET_PATH='' \
	sh "$UNIT/environment.sh" "$tmp/target.sh" >/dev/null 2>&1 || true
case "$(cat "$tmp/argv7" 2>/dev/null || echo)" in
	*"--path=/inference"*) check "an empty INFISICAL_SECRET_PATH is unset" yes yes ;;
	*) check "an empty INFISICAL_SECRET_PATH is unset" no yes ;;
esac

# --- 5. the target's status is the chain's --------------------------------
set +e
INFISICAL_BIN="$tmp/infisical" STUB_ARGV="$tmp/argv5" \
	sh "$UNIT/environment.sh" "$tmp/failing.sh" >/dev/null 2>&1
code=$?
set -e
check "the target's exit status comes back" "$code" 7

printf '\n%s check(s) failed\n' "$fails"
[ "$fails" -eq 0 ]
