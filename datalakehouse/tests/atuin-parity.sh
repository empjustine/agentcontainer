#!/bin/sh
# sweep-class: host — needs a real duckdb, so ./unit.sh leaves it to ./test.sh
# Direct-vs-managed atuin parity (docs/d291): the same source row must produce
# the same target columns and row_hash through the native md: plan and through
# the managed log's atuin plan.
#
# The engine is the host's duckdb (or DUCKDB_BIN); a stub rewrites the two
# ATTACH forms to one local database and removes the sqlite source attach, so
# no MotherDuck token or network is used.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -u
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
DIRECT="$UNIT/atuin-warehouse-sync.sh"
SENDER="$UNIT/agent-warehouse-spool-send.sh"
repo="$(dirname "$UNIT")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }

mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
PATH="$tmp/tools:$PATH"
export PATH
duckdb_bin="${DUCKDB_BIN:-$(command -v duckdb 2>/dev/null || true)}"
if [ -z "$duckdb_bin" ] || ! "$duckdb_bin" --version >/dev/null 2>&1; then
	printf 'skip the atuin-parity leg (no duckdb on PATH to run it)\n'
	exit 0
fi

real="$tmp/real"
mkdir -p "$real/bin"
cat >"$real/bin/duckdb" <<'LOCAL'
#!/bin/sh
sql=${3:-}
sql=$(printf '%s' "$sql" | sed -E \
	-e 's/INSTALL motherduck; LOAD motherduck;//g' \
	-e 's/INSTALL sqlite; LOAD sqlite;//g' \
	-e "s|ATTACH 'md:[A-Za-z0-9_]*' AS mdw;|ATTACH '$LOCALDB' AS mdw;|g" \
	-e "s|ATTACH '[^']*' AS src \(TYPE sqlite, READ_ONLY\);|ATTACH '$SRCDB' AS src;|g")
exec "$DUCKDB_BIN" -json -c "$sql"
LOCAL
chmod +x "$real/bin/duckdb"
srcfile="$tmp/history.db"
: >"$srcfile"
srcdb="$tmp/source.db"
warehouse="$tmp/warehouse.db"
"$duckdb_bin" -c "
ATTACH '$srcdb' AS src;
CREATE TABLE src.history(
  id VARCHAR, timestamp BIGINT, duration BIGINT, exit BIGINT,
  command VARCHAR, cwd VARCHAR, session VARCHAR, hostname VARCHAR,
  deleted_at BIGINT, author VARCHAR, intent VARCHAR, shell VARCHAR,
  author_kind BIGINT);
INSERT INTO src.history VALUES
  ('h1', 1712345678901000000, 5000000000, 0, 'ls', '/', 's', 'h', NULL, 'a', 'i', 'sh', 1),
  ('h2', 1712345700000000000, 0, 1, 'pwd', '/tmp', 's', 'h', NULL, 'a', 'i', 'sh', 1);
" >/dev/null || { echo 'FAIL cannot build the source fixture' >&2; exit 1; }
"$duckdb_bin" -c "ATTACH '$warehouse' AS mdw;" >/dev/null ||
	{ echo 'FAIL cannot build the target fixture' >&2; exit 1; }


# One managed record per source row, exactly as atuin-read emits it.
rows="$tmp/rows.ndjson"
printf '%s\n' \
	'{"id":"h1","timestamp":"1712345678901000000","duration":5000000000,"exit":0,"command":"ls","cwd":"/","session":"s","hostname":"h","deleted_at":null,"author":"a","intent":"i","shell":"sh","author_kind":1}' \
	'{"id":"h2","timestamp":"1712345700000000000","duration":0,"exit":1,"command":"pwd","cwd":"/tmp","session":"s","hostname":"h","deleted_at":null,"author":"a","intent":"i","shell":"sh","author_kind":1}' \
	>"$rows"
jq -c '{schema:1,source:"atuin",kind:"history",key:.id,payload:.}' "$rows" \
	>"$tmp/managed.ndjson"

direct_log="$tmp/direct.log"
managed_log="$tmp/managed.log"
rc=0
env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" DUCKDB_BIN="$duckdb_bin" \
	LOCALDB="$warehouse" SRCDB="$srcdb" motherduck_token=stub \
	bash "$DIRECT" --direct "$srcfile" >"$direct_log" 2>&1 || rc=$?
check 'the native path runs against the fixture' 0 "$rc"
rc=0
env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" DUCKDB_BIN="$duckdb_bin" \
	LOCALDB="$warehouse" motherduck_token=stub \
	bash "$SENDER" --managed --spool "$tmp/managed.ndjson" >"$managed_log" 2>&1 || rc=$?
check 'the managed path runs against the fixture' 0 "$rc"

cols='id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at, author, intent, shell, author_kind, row_hash'
query() {
	"$duckdb_bin" -json -c "ATTACH '$warehouse' AS mdw; $1"
}
check 'the native target has both rows' 2 \
	"$(query "SELECT count(*) AS n FROM mdw.main.history" | jq -r '.[0].n')"
check 'the managed target has both rows' 2 \
	"$(query "SELECT count(*) AS n FROM mdw.atuin.history" | jq -r '.[0].n')"
check 'native rows missing from managed' 0 \
	"$(query "SELECT count(*) AS n FROM (SELECT $cols FROM mdw.main.history EXCEPT SELECT $cols FROM mdw.atuin.history)" | jq -r '.[0].n')"
check 'managed rows missing from native' 0 \
	"$(query "SELECT count(*) AS n FROM (SELECT $cols FROM mdw.atuin.history EXCEPT SELECT $cols FROM mdw.main.history)" | jq -r '.[0].n')"

if [ "$fails" -gt 0 ]; then
	printf '%s atuin-parity test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all atuin-parity tests passed\n'
