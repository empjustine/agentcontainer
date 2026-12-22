#!/bin/sh
# Managed-log sender tests (docs/d291): an atuin record reaches the atuin
# staging/insert SQL, and the managed log is consumed. The engine is a stub, so
# this needs no duckdb, token or network.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -e
SCRIPT="$(CDPATH='' cd "$(dirname "$0")" && pwd)/managed-warehouse-fold.mjs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
ln -sf "$("$repo/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)" "$tmp/tools/node"
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
PATH="$tmp/tools:$PATH"
export PATH
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing [$3] in [$2])"; fi; }

managed="$tmp/managed.ndjson"
printf '%s\n' '{"schema":1,"source":"atuin","kind":"history","key":"a","payload":{"id":"a","timestamp":"1712345678901000000","duration":"5000000000","exit":"0","command":"ls","cwd":"/","session":"s","hostname":"h"},"append":{"id":"x"}}' >"$managed"

out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --managed --spool "$managed" --print-rows 2>/dev/null)
has 'a managed atuin row normalises' "$out" '"id":"a"'
has 'the source object stays in payload' "$out" '"payload":{"id":"a"'
check 'a print run leaves the managed log' 1 "$(wc -l <"$managed")"

out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --managed --spool "$managed" --dry 2>&1)
has 'a dry run counts the managed log' "$out" '1 line(s)'

stubdir="$tmp/bin"
mkdir -p "$stubdir"
cat >"$stubdir/duckdb" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >>"$DUCKDB_ARGS"
# A -json batch query answers with a valid zeroed per-target summary; the
# sender fails closed on an empty or malformed batch answer.
case " $* " in
  *" -json "*) printf '%s\n' '[{"target":"atuin.history","staged":0,"keys":0,"before":0,"same":0,"changed":0,"after":0,"changed_rows":null}]' ;;
esac
exit 0
STUB
chmod +x "$stubdir/duckdb"
write="$tmp/write.ndjson"
cp "$managed" "$write"
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb.args" \
	motherduck_token=supersecret node "$SCRIPT" --managed --spool "$write" >/dev/null 2>&1 || rc=$?
check 'a managed atuin spool folds' 0 "$rc"
if [ -e "$write" ]; then
	bad 'a consumed managed log must be deleted after the ack'
else
	ok 'a consumed managed log is deleted after the ack'
fi
args=$(cat "$tmp/duckdb.args" 2>/dev/null || true)
has 'the fold creates the atuin table' "$args" 'mdw.atuin.history'
has 'the insert is first-write-wins' "$args" 'ON CONFLICT (id) DO NOTHING'
has 'the timestamp is converted from nanoseconds' "$args" 'to_timestamp(try_cast(timestamp AS DOUBLE)/1e9)'
if grep -q 'supersecret' "$tmp/duckdb.args" 2>/dev/null; then
	bad 'the token must not reach duckdb argv'
else
	ok 'the token stays out of duckdb argv'
fi


# A session record from the /ingest/v1 adapter keeps the row shape: the
# envelope's payload is spread back out, not nested under a second payload.
session_managed="$tmp/session.ndjson"
printf '%s\n' '{"schema":1,"source":"pi","kind":"session","payload":{"session_file":"f","store":"s","session_id":"sid"}}' \
	'{"schema":1,"source":"pi","kind":"entry","payload":{"session_id":"sid","id":"e1","payload":{"x":1}}}' \
	>"$session_managed"
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --managed --spool "$session_managed" --print-rows 2>/dev/null)
has 'a managed pi session keeps its row shape' "$out" '"session_id":"sid"'
has 'a managed pi entry keeps its payload' "$out" '"payload":{"x":1}'
if printf '%s' "$out" | grep -q '"payload":{"schema"'; then
	bad 'a managed session row must not be wrapped twice'
else
	ok 'a managed session row is not wrapped twice'
fi

if [ "$fails" -gt 0 ]; then
	printf '%s managed-fold test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all managed-fold tests passed\n'
