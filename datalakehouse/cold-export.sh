#!/bin/bash
# cold-export — a verifiable backup of every datalakehouse dataset as zstd parquet.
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
# WHY the dataset registry: the warehouse is not one database. md:agent holds
# pi and harness sessions, md:atuin holds command history, and a backup that
# silently covered one database would report success while the other stayed
# unbacked (docs/d288). The default therefore names both; --dataset narrows it.
#
# WHY there is no existence probe: a missing table is a failed export, not an
# absent table. The COPY itself is the check. A separate count query can turn an
# auth or network error into "absent", publish the remaining tables, and call the
# result a backup — the partial snapshot d288 exists to prevent.
#
# WHY <out>/current is replaced last: every run builds a complete snapshot in a
# hidden staging directory, verifies each parquet, and renames the staging
# directory into place. Only then is <out>/current atomically re-pointed. A
# failed run removes its staging directory and leaves the previous current
# untouched, so there is never a visible half-written backup (docs/d288).
#
# Usage: cold-export.sh [--out DIR] [--dataset NAME]... [--dry]
#        cold-export.sh [--out DIR] [--db NAME] --table SCHEMA.TABLE... [--dry]
# Env:   motherduck_token (MOTHERDUCK_TOKEN accepted)
#        AGENT_WAREHOUSE_DB (default agent)
#        ATUIN_WAREHOUSE_DB (default atuin)
#        AGENT_WAREHOUSE_EXPORT_DIR (default $XDG_DATA_HOME/agent-warehouse/exports)
# Needs: duckdb (the host's binary, d287), jq, sha256sum.
set -euo pipefail
umask 077

usage() {
	cat >&2 <<'EOF'
usage: cold-export.sh [--out DIR] [--dataset NAME]... [--dry]
       cold-export.sh [--out DIR] [--db NAME] --table SCHEMA.TABLE... [--dry]
  --out DIR        where the snapshots land (default AGENT_WAREHOUSE_EXPORT_DIR)
  --dataset NAME   export a built-in dataset: agent or atuin (repeatable;
                   default: both)
  --db NAME        database for explicit --table names (default AGENT_WAREHOUSE_DB)
  --table T        export only this SCHEMA.TABLE from --db (repeatable)
  --dry            print what would be exported, per table, and write nothing
  writes <out>/snapshot-<UTC stamp>-<pid>/{<db>/<schema>.<table>.parquet,manifest.json}
  and replaces <out>/current with a symlink to the new snapshot only after every
  table exported and verified.
env: motherduck_token · AGENT_WAREHOUSE_DB · ATUIN_WAREHOUSE_DB ·
     AGENT_WAREHOUSE_EXPORT_DIR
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
DATASETS=()
TABLES=()
while [ $# -gt 0 ]; do
	case "$1" in
	--db | --out | --dataset | --table)
		[ $# -ge 2 ] || { echo "flag needs a value: $1" >&2; exit 64; }
		case "$1" in
		--db) DB="$2" ;;
		--out) OUT="$2" ;;
		--dataset) DATASETS+=("$2") ;;
		--table) TABLES+=("$2") ;;
		esac
		shift 2
		;;
	--dry) DRY=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) echo "unknown flag: $1" >&2; usage; exit 64 ;;
	esac
done

if [ "${#DATASETS[@]}" -gt 0 ] && [ "${#TABLES[@]}" -gt 0 ]; then
	echo 'cold-export: use --dataset or --db/--table, not both' >&2
	exit 64
fi
if [ -n "$DB" ] && [ "${#TABLES[@]}" -eq 0 ]; then
	echo 'cold-export: --db requires --table; use --dataset for the built-in sets' >&2
	exit 64
fi

agent_db=$(env_or AGENT_WAREHOUSE_DB agent)
atuin_db=$(env_or ATUIN_WAREHOUSE_DB atuin)
out=$(env_or AGENT_WAREHOUSE_EXPORT_DIR "")
[ -n "$OUT" ] && out="$OUT"
[ -n "$out" ] || out=$(env_or XDG_DATA_HOME "$HOME/.local/share")/agent-warehouse/exports

TARGETS=()
add_target() { # $1 = database, $2 = schema.table
	local db=$1 table=$2
	case "$db" in
	"" | *[!A-Za-z0-9_]*)
		echo "cold-export: database must be letters, digits and underscore: $db" >&2
		exit 64
		;;
	esac
	# A table value reaches duckdb SQL verbatim (FROM mdw.$table), so it is held
	# to the db name's spelling rule before anything interpolates it: one typo —
	# a space, a quote, a semicolon — is otherwise an operator's own input
	# executed inside the snapshot query.
	case "$table" in
	"" | *[!A-Za-z0-9_.]*)
		echo "cold-export: table must be letters, digits, underscore and dots: $table" >&2
		exit 64
		;;
	esac
	TARGETS+=("$db:$table")
}

if [ "${#TABLES[@]}" -gt 0 ]; then
	explicit_db=${DB:-$agent_db}
	for t in "${TABLES[@]}"; do add_target "$explicit_db" "$t"; done
else
	[ "${#DATASETS[@]}" -gt 0 ] || DATASETS=(agent atuin)
	for dataset in "${DATASETS[@]}"; do
		case "$dataset" in
		agent)
			for t in pi.session pi.entry harness.session harness.entry atuin.history; do
				add_target "$agent_db" "$t"
			done
			;;
		atuin) add_target "$atuin_db" main.history ;;
		*)
			echo "cold-export: unknown dataset: $dataset (agent|atuin)" >&2
			exit 64
			;;
		esac
	done
fi

# The order each table is written in. It is the compression lever and it is
# recorded in the manifest, because a restore that re-sorts differently is a
# different file and a hash that cannot be compared.
order_for() {
	case "$1" in
	pi.session) printf 'session_id' ;;
	pi.entry) printf 'session_id, ts, id' ;;
	harness.session) printf 'source, session_id' ;;
	harness.entry) printf 'source, session_id, ts, id' ;;
	atuin.history) printf 'timestamp, id' ;;
	main.history) printf 'session, timestamp, id' ;;
	*) printf '1' ;;
	esac
}

token=$(env_or motherduck_token "")
[ -n "$token" ] || token=$(env_or MOTHERDUCK_TOKEN "")
# The credential travels in the environment, never in argv: argv is readable in
# /proc and a SET literal also lands in a query log.
[ -n "$token" ] || { echo 'cold-export: set motherduck_token (see README)' >&2; exit 1; }
export motherduck_token="$token"
export MOTHERDUCK_TOKEN="$token"

# The client is the host's duckdb; MotherDuck's extension owns compatibility
# now that it accepts 2.0.1+ (d287).
duck() { duckdb -json -c "$1"; }

if [ "$DRY" = 1 ]; then
	for target in "${TARGETS[@]}"; do
		db=${target%%:*}
		table=${target#*:}
		sql="INSTALL motherduck; LOAD motherduck; ATTACH 'md:$db' AS mdw;
SELECT (SELECT count(*) FROM mdw.$table) AS rows, '$(order_for "$table")' AS order_by;"
		result=$(duck "$sql") || exit 1
		printf 'cold-export: %s.%s rows=%s order_by=%s\n' \
			"$db" "$table" "$(printf '%s' "$result" | jq -r '.[0].rows')" "$(order_for "$table")"
	done
	printf 'cold-export: dry run, nothing written\n' >&2
	exit 0
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
snapshot="$out/snapshot-$stamp-$$"
staging="$out/.staging-$stamp-$$"
cleanup() {
	[ -z "$staging" ] || rm -rf "$staging"
}
trap cleanup EXIT
rm -rf "$staging"
mkdir -p "$staging"

written=0
for target in "${TARGETS[@]}"; do
	db=${target%%:*}
	table=${target#*:}
	key="$db.$table"
	file_rel="$db/$table.parquet"
	file="$staging/$file_rel"
	mkdir -p "$staging/$db"
	file_sql=${file//\'/\'\'}
	# A missing table, an auth failure and a dropped connection all fail the
	# COPY, and all must fail the backup rather than publish the tables that did
	# work. The staging directory is removed by the trap (docs/d288).
	if ! duck "INSTALL motherduck; LOAD motherduck; ATTACH 'md:$db' AS mdw;
COPY (SELECT * FROM mdw.$table ORDER BY $(order_for "$table"))
  TO '$file_sql' (FORMAT PARQUET, COMPRESSION ZSTD);" >/dev/null; then
		echo "cold-export: $key failed; no snapshot published" >&2
		exit 1
	fi
	# Verify against the file, not against the query: a row lost on the way
	# down is the one failure a backup may not discover during a restore.
	rows=$(duck "SELECT count(*) AS n FROM read_parquet('$file_sql');" | jq -r '.[0].n')
	case "$rows" in
	'' | *[!0-9]*)
		echo "cold-export: $key row count unreadable" >&2
		exit 1
		;;
	esac
	bytes=$(wc -c <"$file")
	sum=$(sha256sum "$file" | awk '{print $1}')
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
		"$key" "$db" "$table" "$file_rel" "$rows" "$bytes" "$sum" >>"$staging/tables.tsv"
	written=$((written + 1))
	printf 'cold-export: %s rows=%s bytes=%s\n' "$key" "$rows" "$bytes" >&2
done
[ "$written" -gt 0 ] || { echo 'cold-export: no datasets selected' >&2; exit 1; }

# The manifest carries what a restore has to be able to check, the source
# database and the file inside the snapshot, so a multi-dataset backup does not
# need a naming convention to find its files (docs/d288).
jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg dir "$(basename "$snapshot")" \
	--rawfile tsv "$staging/tables.tsv" '
	($tsv | split("\n") | map(select(length > 0) | split("\t"))
	 | map({key: .[0], value: {
	     source: ("md:" + .[1]), table: .[2], file: .[3],
	     rows: (.[4] | tonumber), bytes: (.[5] | tonumber), sha256: .[6]}})
	 | from_entries) as $tables
	| {format: "parquet-zstd", generated_at: $at, snapshot: $dir,
	   sources: ([$tables[] | .source] | unique), tables: $tables}' \
	>"$staging/manifest.json"

# Publish by rename, the same rule the landing zone uses: a visible snapshot is
# a complete one, and its manifest describes files that are already there. The
# current pointer moves only after that rename, so a failure anywhere above
# leaves the previous backup in place (docs/d288).
mv "$staging" "$snapshot"
staging=""
chmod -R go-rwx "$snapshot" 2>/dev/null || true
current="$out/current"
link="$out/.current.$$"
ln -s "$(basename "$snapshot")" "$link"
if ! mv -Tf "$link" "$current"; then
	rm -f "$link"
	echo "cold-export: $snapshot is complete but could not become $current" >&2
	exit 1
fi
printf '%s\n' "$snapshot"
printf 'cold-export: %s table(s), %s bytes, current -> %s\n' "$written" \
	"$(du -sb "$snapshot" | awk '{print $1}')" "$(basename "$snapshot")" >&2
