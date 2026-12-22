#!/bin/sh
# Plan-validation tests for warehouse-pg.py - no token, no network. A plan that
# breaks the schema is refused at load_plan (exit 64) before any connection,
# and a valid plan reaches the token check (exit 65), which proves validation
# let it through. The token is unset in every case so the outcome never depends
# on the host's environment.
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"
set -u
unit=$(CDPATH='' cd "$(dirname "$0")" && pwd)
repo=$(dirname "$unit")
tool="$unit/warehouse-pg.py"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$3], got [$2])"; fi; }
py() {
	# The token is unset in every case: a valid plan answers 65 (the token
	# check), a refused one answers 64 (the usage boundary), and neither
	# touches the network.
	( cd "$repo" && env -u motherduck_token -u MOTHERDUCK_TOKEN \
		uv run --no-project python "$@" )
}

# A valid plan - identifiers, sized types and the operator's expr/backfill
# fragments all pass - reaches the token check.
cat >"$tmp/good.json" <<'JSON'
{"db":"atuin","target":"main.history","key":"id",
 "columns":[{"name":"id","type":"VARCHAR","source_type":"TEXT","expr":"r.\"id\""},
            {"name":"amount","type":"DECIMAL(10, 2)","source_type":"REAL"}],
 "row_hash":{"column":"row_hash","type":"VARCHAR","expr":"md5('x')"},
 "backfill":"md5('x')"}
JSON
py "$tool" sync --plan "$tmp/good.json" --source-ndjson /dev/null >/dev/null 2>&1
is 'a valid plan passes validation and reaches the token check' '65' "$?"
py "$tool" prune --plan "$tmp/good.json" --ids /dev/null >/dev/null 2>&1
is 'prune accepts the same valid plan' '65' "$?"

# A crafted plan is refused at the usage boundary, before any connection.
refused() {
	name=$1
	json=$2
	printf '%s' "$json" >"$tmp/crafted.json"
	py "$tool" sync --plan "$tmp/crafted.json" --source-ndjson /dev/null >/dev/null 2>&1
	is "$name" '64' "$?"
}
refused 'a target carrying a statement is refused' \
	'{"db":"d","target":"main.history\"; DROP TABLE history; --","key":"id","columns":[{"name":"id","type":"VARCHAR"}]}'
refused 'a target without a schema is refused' \
	'{"db":"d","target":"history","key":"id","columns":[{"name":"id","type":"VARCHAR"}]}'
refused 'a target with three parts is refused' \
	'{"db":"d","target":"a.b.c","key":"id","columns":[{"name":"id","type":"VARCHAR"}]}'
refused 'a column name carrying a statement is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id\"; DROP TABLE t; --","type":"VARCHAR"}]}'
refused 'a column type carrying a statement is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id","type":"VARCHAR); DROP TABLE t; --"}]}'
refused 'a source type carrying a statement is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id","type":"VARCHAR","source_type":"INT) ; DELETE FROM t; --"}]}'
refused 'a missing key is refused' \
	'{"db":"d","target":"main.t","columns":[{"name":"id","type":"VARCHAR"}]}'
refused 'an empty columns array is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[]}'
refused 'a row_hash column carrying a statement is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id","type":"VARCHAR"}],"row_hash":{"column":"h\"; DROP","type":"VARCHAR","expr":"md5(1)"}}'
refused 'a row_hash without an expr is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id","type":"VARCHAR"}],"row_hash":{"column":"h","type":"VARCHAR"}}'
refused 'a non-string backfill is refused' \
	'{"db":"d","target":"main.t","key":"id","columns":[{"name":"id","type":"VARCHAR"}],"backfill":42}'
refused 'a non-object plan is refused' '[1,2,3]'

# The count and describe commands validate their target before connecting.
py "$tool" count d 'main.history; DROP TABLE history' >/dev/null 2>&1
is 'count refuses a crafted target before connecting' '64' "$?"
py "$tool" describe d 'main.history; DROP TABLE history' >/dev/null 2>&1
is 'describe refuses a crafted target before connecting' '64' "$?"
py "$tool" count d main.history >/dev/null 2>&1
is 'count with a plain target reaches the token check' '65' "$?"

if [ "$fails" -gt 0 ]; then
	printf '%s warehouse-pg-plan test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all warehouse-pg-plan tests passed\n'
