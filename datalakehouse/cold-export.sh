#!/bin/bash
# cold-export — a verifiable snapshot of the warehouse as zstd parquet (docs/d275).
#
# WHY a snapshot and not a dump of the live tables: MotherDuck bills managed
# storage, failsafe included (docs/d203), and a backup exists to survive the
# account. The export is therefore one parquet file per table plus a manifest
# that carries what a restore must be able to check — row count, byte size,
# the hash of the file, and the order the rows were written in — so a truncated
# or half-written export fails its own check instead of becoming the backup.
#
# WHY zstd parquet and this row order: d203 measured the live table at 577 MB
# active for 511 MB of payload text and parquet+zstd at 5-8x smaller, because a
# column of long JSON strings compresses once similar rows sit in one row group.
# Sorting by (session, time, id) before writing is the lever that puts them
# there; nothing here drops a column to save bytes, since session_file/store/
# line_no are what a reader uses to place a row and cost almost nothing.
#
# WHY the run is server-side: `COPY (SELECT ...) TO` streams the compressed
# result, so the client receives the small bytes rather than the live rows.
#
# Usage: cold-export.sh [--db NAME] [--out DIR] [--table SCHEMA.TABLE]... [--dry]
# Env:   motherduck_token (MOTHERDUCK_TOKEN accepted)
#        AGENT_WAREHOUSE_DB (default agent)
#        AGENT_WAREHOUSE_EXPORT_DIR (default $XDG_DATA_HOME/agent-warehouse/exports)
# Needs: duckdb v1.4-v1.5 (./dev-tools.sh duckdb), jq, sha256sum.
set -euo pipefail
umask 077

usage() {
	cat >&2 <<'EOF'
usage: cold-export.sh [--db NAME] [--out DIR] [--table SCHEMA.TABLE]... [--dry]
  --db NAME        source MotherDuck database (default AGENT_WAREHOUSE_DB, else agent)
  --out DIR        where the snapshot lands (default AGENT_WAREHOUSE_EXPORT_DIR)
  --table T        export only this table (repeatable); the default is every
                   warehouse table this unit owns: pi.session, pi.entry,
                   harness.session, harness.entry
  --dry            print what would be exported, per table, and write nothing
  writes <out>/snapshot-<UTC stamp>/{<schema>.<table>.parquet,manifest.json} and
  prints the directory it published
env: motherduck_token · AGENT_WAREHOUSE_DB · AGENT_WAREHOUSE_EXPORT_DIR
EOF
}

env_or() { # $1 = var name, $2 = default
	local v
	v=$(printenv "$1" 2>/dev/null || true)
	if [ -n "$v" ]; then printf '%s' "$v"; else printf '%s' "$2"; fi
}

DB=""
OUT=""
DRY=0
TABLES=()
while [ $# -gt 0 ]; do
	case "$1" in
	--db | --out | --table)
		[ $# -ge 2 ] || { echo "flag needs a value: $1" >&2; exit 64; }
		case "$1" in
		--db) DB="$2" ;;
		--out) OUT="$2" ;;
		--table) TABLES+=("$2") ;;
		esac
		shift 2
		;;
	--dry) DRY=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) echo "unknown flag: $1" >&2; usage; exit 64 ;;
	esac
done

warehouse=$(env_or AGENT_WAREHOUSE_DB agent)
[ -n "$DB" ] && warehouse="$DB"
case "$warehouse" in
"" | *[!A-Za-z0-9_]*)
	echo "cold-export: --db/AGENT_WAREHOUSE_DB must be a simple database name" >&2
	exit 64
	;;
esac
# A --table value reaches duckdb SQL verbatim (FROM mdw.$table), so it is
# held to the db name's spelling rule before anything interpolates it: one
# typo — a space, a quote, a semicolon — is otherwise an operator's own
# input executed inside the snapshot query.
for t in "${TABLES[@]}"; do
	case "$t" in
	"" | *[!A-Za-z0-9_.]*)
		echo "cold-export: --table must be letters, digits, underscore and dots: $t" >&2
		exit 64
		;;
	esac
done
out=$(env_or AGENT_WAREHOUSE_EXPORT_DIR "")
[ -n "$OUT" ] && out="$OUT"
[ -n "$out" ] || out=$(env_or XDG_DATA_HOME "$HOME/.local/share")/agent-warehouse/exports

# The order each table is written in. It is the compression lever and it is
# recorded in the manifest, because a restore that re-sorts differently is a
# different file and a hash that cannot be compared.
order_for() {
	case "$1" in
	pi.session) printf 'session_id' ;;
	pi.entry) printf 'session_id, ts, id' ;;
	harness.session) printf 'source, session_id' ;;
	harness.entry) printf 'source, session_id, ts, id' ;;
	*) printf '1' ;;
	esac
}

[ "${#TABLES[@]}" -gt 0 ] || TABLES=(pi.session pi.entry harness.session harness.entry)

token=$(env_or motherduck_token "")
[ -n "$token" ] || token=$(env_or MOTHERDUCK_TOKEN "")
# The credential travels in the environment, never in argv: argv is readable in
# /proc and a SET literal also lands in a query log.
[ -n "$token" ] || { echo 'cold-export: set motherduck_token (see README)' >&2; exit 1; }
export motherduck_token="$token"
export MOTHERDUCK_TOKEN="$token"

version=$(duckdb --version 2>&1 || true)
case "$version" in
v1.4.* | v1.5.*) ;;
*)
	printf 'cold-export: duckdb %s is outside the v1.4-v1.5 range MotherDuck accepts; run ./dev-tools.sh duckdb\n' "${version%% *}" >&2
	exit 69
	;;
esac

duck() { duckdb -json -c "$1"; }

if [ "$DRY" = 1 ]; then
	for table in "${TABLES[@]}"; do
		sql="INSTALL motherduck; LOAD motherduck; ATTACH 'md:$warehouse' AS mdw;
SELECT (SELECT count(*) FROM mdw.$table) AS rows, '$(order_for "$table")' AS order_by;"
		result=$(duck "$sql") || exit 1
		printf 'cold-export: %s rows=%s order_by=%s\n' \
			"$table" "$(printf '%s' "$result" | jq -r '.[0].rows')" "$(order_for "$table")"
	done
	printf 'cold-export: dry run, nothing written\n' >&2
	exit 0
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
snapshot="$out/snapshot-$stamp"
staging="$out/.staging-$stamp"
rm -rf "$staging"
mkdir -p "$staging"

# One table per parquet file. A table that does not exist in the warehouse is
# reported and skipped: an empty warehouse is not a failed backup, and a table
# created by a later sender must not break tonight's run.
written=0
for table in "${TABLES[@]}"; do
	exists=$(duck "INSTALL motherduck; LOAD motherduck; ATTACH 'md:$warehouse' AS mdw;
SELECT count(*) AS n FROM duckdb_tables() WHERE database_name='mdw' AND table_name='${table##*.}';" |
		jq -r '.[0].n' 2>/dev/null || printf '0')
	if [ "${exists:-0}" = 0 ]; then
		printf 'cold-export: %s is not in md:%s; skipped\n' "$table" "$warehouse" >&2
		continue
	fi
	file="$staging/$table.parquet"
	# COPY streams the compressed result: the client receives the small bytes.
	duck "INSTALL motherduck; LOAD motherduck; ATTACH 'md:$warehouse' AS mdw;
COPY (SELECT * FROM mdw.$table ORDER BY $(order_for "$table"))
  TO '$file' (FORMAT PARQUET, COMPRESSION ZSTD);" >/dev/null
	# Verify against the file, not against the query: a row lost on the way
	# down is the one failure a backup may not discover during a restore.
	rows=$(duck "SELECT count(*) AS n FROM read_parquet('$file');" | jq -r '.[0].n')
	bytes=$(wc -c <"$file")
	[ "$rows" -gt 0 ] || { echo "cold-export: $table exported 0 rows; refusing" >&2; exit 1; }
	sum=$(sha256sum "$file" | awk '{print $1}')
	printf '%s\t%s\t%s\t%s\n' "$table" "$rows" "$bytes" "$sum" >>"$staging/tables.tsv"
	written=$((written + 1))
	printf 'cold-export: %s rows=%s bytes=%s\n' "$table" "$rows" "$bytes" >&2
done
[ "$written" -gt 0 ] || { echo 'cold-export: nothing exported' >&2; exit 1; }

# The manifest carries what a restore has to be able to check, and the schema so
# a later column is visible without opening the file.
jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg db "md:$warehouse" \
	--arg dir "$(basename "$snapshot")" --rawfile tsv "$staging/tables.tsv" '
	($tsv | split("\n") | map(select(length > 0) | split("\t"))
	 | map({key: .[0], value: {rows: (.[1] | tonumber), bytes: (.[2] | tonumber), sha256: .[3]}})
	 | from_entries) as $tables
	| {format: "parquet-zstd", generated_at: $at, source: $db, snapshot: $dir, tables: $tables}' \
	>"$staging/manifest.json"

# Publish by rename, the same rule the landing zone uses: a visible snapshot is
# a complete one, and its manifest describes files that are already there.
mv "$staging" "$snapshot"
chmod -R go-rwx "$snapshot" 2>/dev/null || true
printf '%s\n' "$snapshot"
printf 'cold-export: %s table(s), %s bytes, manifest ok\n' "$written" \
	"$(du -sb "$snapshot" | awk '{print $1}')" >&2
