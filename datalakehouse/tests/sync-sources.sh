#!/bin/sh
# Sync-side tests for atuin-warehouse-sync.sh — the per-source loop,
# first-write-wins and the union prune, asserted against a STUB duckdb on PATH:
# no token, no MotherDuck, no real duckdb. The stub records every statement it
# is handed, so what the script BUILDS is what gets checked.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"

set -u
SCRIPT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)/atuin-warehouse-sync.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { # check <label> <expected> <actual>
	if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi
}
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing [$3])"; fi }

bin="$tmp/bin"
mkdir -p "$bin" "$tmp/empty" "$tmp/nowhere"
# /bin/sh, not /bin/bash: the stub is exec'd by the script under `env -i`, and
# on Termux /bin/bash resolves only through termux-exec's LD_PRELOAD, which
# `env -i` clears — the stub then dies "bad interpreter" and every case reads
# as a missing statement (measured on Termux; the stub is POSIX as it stands).
cat >"$bin/duckdb" <<'STUB'
#!/bin/sh
# Stub duckdb: answers the four statement shapes the sync asks for, and records
# every statement with its newlines flattened, so one call is one grep-able line.
sql=${3:-}
printf '%s\n' "$(printf '%s' "$sql" | tr '\n' ' ')" >>"$STUB_LOG"
case "$sql" in
*"database_name='src'"*) printf '%s\n' "$STUB_SRC" ;;
*duckdb_columns*) printf '%s\n' "$STUB_TARGET" ;;
*"DELETE FROM"*) printf '[{"Count":0}]\n' ;;
*) printf '[{"rows_target":42}]\n' ;;
esac
STUB
chmod +x "$bin/duckdb"

# The two shapes the sync introspects: a pre-existing target with atuin's base
# eight columns, and a source that has grown `author` plus a column the
# warehouse has never seen (whose attached-sqlite type must survive).
base8='[{"name":"id","type":"BIGINT"},{"name":"timestamp","type":"BIGINT"},{"name":"duration","type":"BIGINT"},{"name":"exit","type":"BIGINT"},{"name":"command","type":"VARCHAR"},{"name":"cwd","type":"VARCHAR"},{"name":"session","type":"VARCHAR"},{"name":"hostname","type":"VARCHAR"}]'
grown='[{"name":"id","type":"BIGINT"},{"name":"timestamp","type":"BIGINT"},{"name":"duration","type":"BIGINT"},{"name":"exit","type":"BIGINT"},{"name":"command","type":"VARCHAR"},{"name":"cwd","type":"VARCHAR"},{"name":"session","type":"VARCHAR"},{"name":"hostname","type":"VARCHAR"},{"name":"author","type":"VARCHAR"},{"name":"future_col","type":"UUID"}]'

# One host with BOTH standard data dirs, which is the case the default must cover.
mkdir -p "$tmp/both/.atuin/data" "$tmp/both/.local/share/atuin"
: >"$tmp/both/.atuin/data/history.db"
: >"$tmp/both/.local/share/atuin/history.db"

TGT_COLS=$base8
SRC_COLS=$grown
sync() { # sync <home> <log> <argv>...  — statement shapes come from the globals
	# No `local`: ./test.sh runs these as sh and shellcheck gates them that way,
	# so the names are prefixed instead of scoped.
	sync_home=$1
	sync_log=$2
	shift 2
	(cd "$tmp/empty" &&
		env -i PATH="$bin:$PATH" HOME="$sync_home" motherduck_token=stub \
			STUB_LOG="$sync_log" STUB_TARGET="$TGT_COLS" STUB_SRC="$SRC_COLS" \
			bash "$SCRIPT" --direct "$@" 2>&1)
}

# 1 — empty argv on a host with both dirs: one append per source, both paths
# resolved (an earlier version escaped the ARGV variable and attached '')
log="$tmp/1.log"
: >"$log"
out=$(sync "$tmp/both" "$log")
line=$(cat "$log")
check 'both default sources are appended from' "2" "$(grep -c 'ON CONFLICT (id) DO NOTHING' "$log")"
check 'no statement overwrites a landed row' "0" "$(grep -c 'DO UPDATE' "$log")"
has 'the new-style copy is attached by its resolved path' "$line" \
	"ATTACH '$tmp/both/.atuin/data/history.db' AS src (TYPE sqlite, READ_ONLY)"
has 'the legacy copy is attached too' "$line" \
	"ATTACH '$tmp/both/.local/share/atuin/history.db' AS src (TYPE sqlite, READ_ONLY)"
check 'the run reports one object per source' "2" "$(printf '%s\n' "$out" | jq -s 'length')"
check 'the report keeps precedence order' \
	"$tmp/both/.atuin/data/history.db
$tmp/both/.local/share/atuin/history.db" \
	"$(printf '%s\n' "$out" | jq -r .source)"
check 'the report names the target' "md:atuin" "$(printf '%s\n' "$out" | jq -r .target | head -n1)"

# 2 — a brand-new target carries the source's shape, primary key included
log="$tmp/2.log"
: >"$log"
TGT_COLS='[]'
sync "$tmp/nowhere" "$log" "$tmp/both/.atuin/data/history.db" >/dev/null
line=$(cat "$log")
has 'an absent target is created' "$line" 'CREATE TABLE mdw.main.history ('
has 'the primary key is atuin id' "$line" 'PRIMARY KEY (id)'
has 'a known column keeps its warehouse type' "$line" 'author VARCHAR'
has 'an unknown column keeps the sqlite type' "$line" 'future_col UUID'
has 'a fresh target carries row_hash' "$line" 'row_hash VARCHAR'
has 'the insert hashes the stored timestamp type' "$line" \
	'"timestamp": CAST(to_timestamp(CAST(s."timestamp" AS DOUBLE)/1e9) AS TIMESTAMP)'
has 'the insert hashes the stored duration type' "$line" '"duration": CAST(s."duration"/1e9 AS DOUBLE)'
has 'the insert writes row_hash' "$line" 'future_col, row_hash)'
check 'a fresh create needs no ALTER' "0" "$(grep -c 'ADD COLUMN' "$log")"
check 'a fresh create needs no backfill' "0" "$(grep -c 'UPDATE ' "$log")"

# 3 — a pre-existing target gains the source-only columns instead of a rewrite
log="$tmp/3.log"
: >"$log"
TGT_COLS=$base8
sync "$tmp/nowhere" "$log" "$tmp/both/.atuin/data/history.db" >/dev/null
line=$(cat "$log")
has 'a source-only known column is added' "$line" \
	'ALTER TABLE mdw.main.history ADD COLUMN author VARCHAR;'
has 'an unknown column is added with its sqlite type' "$line" 'ADD COLUMN future_col UUID;'
has 'a pre-existing target gains row_hash' "$line" \
	'ALTER TABLE mdw.main.history ADD COLUMN row_hash VARCHAR;'
has 'the insert computes a row hash' "$line" 'md5(CAST(to_json({'
has 'the backfill recomputes from stored columns' "$line" \
	'UPDATE mdw.main.history AS t SET row_hash = md5(CAST(to_json({"id": CAST(t."id" AS VARCHAR)'
has 'the backfill only touches null hashes' "$line" 'WHERE t.row_hash IS NULL;'
check 'an existing target is backfilled once' "1" "$(grep -c 'UPDATE ' "$log")"
check 'an existing target is never recreated' "0" "$(grep -c 'CREATE TABLE' "$log")"

# 4 — --prune mirrors deletions over the UNION, so source B cannot erase what
# only source A carries
log="$tmp/4.log"
: >"$log"
sync "$tmp/both" "$log" --prune >/dev/null
check 'prune is one statement, not one per source' "1" "$(grep -c 'DELETE FROM' "$log")"
has 'a row survives while any source still carries it' "$(grep 'DELETE FROM' "$log")" \
	'DELETE FROM mdw.main.history t WHERE NOT EXISTS (SELECT 1 FROM src0.history s WHERE s.id = t.id) AND NOT EXISTS (SELECT 1 FROM src1.history s WHERE s.id = t.id)'
has 'the prune session attaches the second source' "$(grep 'DELETE FROM' "$log")" \
	"ATTACH '$tmp/both/.local/share/atuin/history.db' AS src1 (TYPE sqlite, READ_ONLY)"

# 5 — a candidate that is not an atuin database stops the run loudly
log="$tmp/5.log"
: >"$log"
SRC_COLS='[]'
out=$(sync "$tmp/both" "$log")
rc=$?
check 'a source without the history table exits 3' "3" "$rc"
has 'and names the file it read' "$out" 'no history table in'

# 6 — a path holding a quote stays one SQL literal (the ATTACH would otherwise
# end at the apostrophe and read a different file)
mkdir -p "$tmp/od'd"
: >"$tmp/od'd/history.db"
log="$tmp/6.log"
: >"$log"
TGT_COLS=$base8
sync "$tmp/nowhere" "$log" "$tmp/od'd/history.db" >/dev/null
has 'a quote in the path is doubled for SQL' "$(cat "$log")" \
	"ATTACH '$tmp/od''d/history.db' AS src (TYPE sqlite, READ_ONLY)"

if [ "$fails" -gt 0 ]; then
	printf '%s sync test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all sync tests passed\n'
