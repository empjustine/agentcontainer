#!/bin/bash
# atuin-warehouse-sync — atuin's history.db -> MotherDuck, conventional duckdb CLI only.
#
# WHY append-only (docs/d203): a row that already landed is left alone
# (ON CONFLICT (id) DO NOTHING), because an upsert that rewrites an unchanged
# row still stores a new version and moves the old one to MotherDuck's billed
# failsafe — the session tables reached 8.7x their live size that way. Two
# consequences are deliberate: a column added by a later atuin release is filled
# for new rows only, and the copy that carried a row first owns its values.
#
# WHY runtime introspection: atuin's `history` table grew columns over releases
# (deleted_at 2023, author/intent 2026, shell 2026, author_kind 2026...), so a
# hardcoded SELECT list breaks on older hosts and CREATE OR REPLACE breaks on
# newer ones. The source schema is read each run via duckdb_columns() over the
# attached sqlite, and the target is created/ALTERed to match before inserting.
#
# WHY every candidate, not just atuin's: atuin reads exactly ONE history.db, and
# a data-dir migration (~/.local/share/atuin -> ~/.atuin/data) leaves the older
# file behind instead of removing it. That file still holds history the
# warehouse would never otherwise see, so the sync reads every existing
# candidate — the copy atuin itself would read comes first, so first-write-wins
# settles an overlap in its favour. These are locations on ONE host; atuin's
# remote sync stays out of scope.
#
# WHY pruning is opt-in (--prune): the warehouse outlives any single host, and a
# partial or stale source copy would silently erase history that only exists
# there. Default runs are additive; --prune states "the synced sources together
# are authoritative" and only then mirrors their deletions.
#
# WHY a resolution mirror instead of asking atuin: the sync runs unattended
# (cron/systemd), where a mandatory argv is a liability, and atuin itself is
# not a dependency a shell script can link against. The candidates therefore
# follow atuin's own precedence — explicit argv > $PWD/history.db >
# config.toml db_path/data_dir > the ATUIN_HOME/XDG/legacy data-dir rules —
# reproduced from crates/atuin-common/src/dirs.rs (unconfigured_data_dir and
# config_path). It mirrors PRECEDENCE, not toml semantics: values inside
# config.toml are not shell- or env-expanded here (README's deviations).
#
# Usage: atuin-warehouse-sync.sh [--prune] [--print-source] [history.db | directory]...
# Env:   motherduck_token   MotherDuck access token (MOTHERDUCK_TOKEN accepted too)
#        ATUIN_WAREHOUSE_DB target md: database (default: atuin)
#        ATUIN_HOME / ATUIN_CONFIG_DIR / XDG_DATA_HOME / XDG_CONFIG_HOME
#                          source discovery only — the atuin precedence mirror
# Needs: duckdb (the host's binary, d287), jq.
set -euo pipefail

usage() {
	cat >&2 <<EOF
usage: $0 [--prune] [--print-source] [history.db | directory]...
  sources  every existing candidate, in atuin's precedence order: argv,
           \$PWD/history.db, config.toml db_path/data_dir, ATUIN_HOME/data,
           ~/.atuin/data, XDG_DATA_HOME/atuin, ~/.local/share/atuin
  --print-source  resolve and print one source path per line, then exit
           (no token needed)
  --prune  mirror deletions from the union of the synced sources into the
           warehouse (default: append only)
env:      motherduck_token · ATUIN_WAREHOUSE_DB (default: atuin)
EOF
}

expand_home() { # a leading ~ arrives from config.toml the way atuin's ShellExpanded paths do
	# shellcheck disable=SC2088  # the tilde here is the literal character being MATCHED, not a word to expand
	case "$1" in
	'~') printf '%s\n' "$HOME" ;;
	'~/'*) printf '%s\n' "$HOME/${1#\~/}" ;;
	*) printf '%s\n' "$1" ;;
	esac
}

config_value() { # value of `key = value` in file $2, surrounding quotes stripped.
	# A PRECEDENCE read, not a toml parser: interpolation inside the value is
	# atuin's job and is a recorded deviation (README), not a silent guess.
	local line
	line=$(grep -E "^[[:space:]]*$1[[:space:]]*=" "$2" | head -n1 || true)
	line=${line#*=}
	line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
	line=${line#\"}
	line=${line%\"}
	line=${line#\'}
	line=${line%\'}
	printf '%s\n' "$line"
}

atuin_config_file() { # first existing config.toml in atuin's own precedence
	local candidate
	for candidate in \
		${ATUIN_CONFIG_DIR:+"$ATUIN_CONFIG_DIR/config.toml"} \
		${ATUIN_HOME:+"$ATUIN_HOME/config.toml"} \
		"$HOME/.atuin/config.toml" \
		${XDG_CONFIG_HOME:+"$XDG_CONFIG_HOME/atuin/config.toml"} \
		"$HOME/.config/atuin/config.toml"; do
		[ -f "$candidate" ] && {
			printf '%s\n' "$candidate"
			return 0
		}
	done
	return 0
}

atuin_history_files() { # <data dir>/history.db for EVERY dir atuin could be using
	# dirs.rs unconfigured_data_dir stops at the first EXISTING candidate because
	# atuin needs one file; the sync wants them all (header), so that order becomes
	# a list and the existence test moves to resolve_sources.
	local candidate
	for candidate in \
		${ATUIN_HOME:+"$ATUIN_HOME/data"} \
		"$HOME/.atuin/data" \
		${XDG_DATA_HOME:+"$XDG_DATA_HOME/atuin"} \
		"$HOME/.local/share/atuin"; do
		printf '%s/history.db\n' "$candidate"
	done
}

source_candidates() { # every path the sync reads, most specific first
	local cfg value
	printf '%s\n' "$PWD/history.db"
	cfg=$(atuin_config_file)
	if [ -n "$cfg" ]; then
		value=$(config_value db_path "$cfg")
		if [ -n "$value" ]; then
			printf '%s\n' "$(expand_home "$value")"
		else
			value=$(config_value data_dir "$cfg")
			[ -z "$value" ] || printf '%s\n' "$(expand_home "$value")/history.db"
		fi
	fi
	atuin_history_files
}

physical_path() { # the path with its DIRECTORY resolved, so one file spelled two
	# ways collapses — $PWD/history.db run from inside the atuin data dir, or the
	# same directory reached through a symlinked $HOME.
	local dir
	dir=$(cd -- "$(dirname -- "$1")" && pwd -P) || dir=$(dirname -- "$1")
	printf '%s/%s\n' "$dir" "$(basename -- "$1")"
}

resolve_sources() { # the existing candidates, precedence order, deduplicated; 66 when none exist
	local path key found=0 seen=" " tried=""
	while IFS= read -r path; do
		tried="${tried}  tried: ${path}"$'\n'
		[ -f "$path" ] || continue
		key=$(physical_path "$path")
		case "$seen" in
		*" $key "*) continue ;;
		esac
		seen="$seen$key "
		found=$((found + 1))
		printf '%s\n' "$path"
	done < <(source_candidates)
	if [ "$found" -gt 0 ]; then
		return 0
	fi
	printf 'atuin-warehouse-sync: no history.db found\n%s' "$tried" >&2
	return 66
}

PRUNE=0
PRINT_SOURCE=0
sources=()
for arg in "$@"; do
	case "$arg" in
	--prune) PRUNE=1 ;;
	--print-source) PRINT_SOURCE=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	-*)
		echo "unknown flag: $arg" >&2
		usage
		exit 64
		;;
	*) sources+=("$arg") ;;
	esac
done

# Resolution precedes the token check so --print-source (and the tests) need no
# credentials, and a path problem is reported before any vault round-trip.
if [ "${#sources[@]}" -gt 0 ]; then
	for i in "${!sources[@]}"; do
		resolved=${sources[i]}
		[ -d "$resolved" ] && resolved="$resolved/history.db"
		# An explicit argv never falls back: naming a path that is not a file must
		# fail loudly, or the sync would silently mirror a DIFFERENT host's history.
		[ -f "$resolved" ] || {
			printf 'atuin-warehouse-sync: not a file: %s\n' "$resolved" >&2
			exit 66
		}
		sources[i]=$resolved
	done
else
	# Captured rather than read from a process substitution, so exit 66 survives.
	resolved_list=$(resolve_sources) || exit $?
	mapfile -t sources <<<"$resolved_list"
fi
if [ "$PRINT_SOURCE" = 1 ]; then
	printf '%s\n' "${sources[@]}"
	exit 0
fi

TOKEN=${motherduck_token:-${MOTHERDUCK_TOKEN:-}}
: "${TOKEN:?set motherduck_token (MotherDuck access token; see README)}"
# The token belongs in the environment: argv is readable in /proc, and a SET
# literal also lands in a query log. The MotherDuck extension reads it itself.
export motherduck_token="$TOKEN"
export MOTHERDUCK_TOKEN="$TOKEN"

# The client is the host's duckdb: MotherDuck's extension owns compatibility
# now that it accepts 2.0.1+ (d287), and a version gate here refused a working
# Termux/bioniclibc binary before the extension ever saw it.

WAREHOUSE_DB=${ATUIN_WAREHOUSE_DB:-atuin}
case "$WAREHOUSE_DB" in
"" | *[!A-Za-z0-9_]*)
	echo "ATUIN_WAREHOUSE_DB must be a simple database name" >&2
	exit 64
	;;
esac
TGT_DB=mdw
TGT_SCHEMA=main
TGT_TABLE=history
TGT="$TGT_DB.$TGT_SCHEMA.$TGT_TABLE"

sql_literal() { # a path standing inside a SQL string literal: a quote would end
	# it early, so it is doubled here, once, at the boundary.
	printf '%s' "$1" | sed "s/'/''/g"
}

duck() { duckdb -json -c "$1"; }

for src in "${sources[@]}"; do
	src_sql=$(sql_literal "$src")
	# Source columns as JSON [{name,type}]; fails cleanly when history.db has no history table.
	src_json=$(duck "
  INSTALL sqlite; LOAD sqlite;
  ATTACH '$src_sql' AS src (TYPE sqlite, READ_ONLY);
  SELECT column_name AS name, data_type AS type
  FROM duckdb_columns()
  WHERE database_name='src' AND table_name='history'
  ORDER BY column_index;")
	jq -e 'type == "array" and length > 0' <<<"$src_json" >/dev/null ||
		{ echo "no history table in $src" >&2; exit 3; }

	# Unsuspected errors (bad token, missing md: database) surface here rather than
	# being read as "empty target": a missing table yields [] from duckdb_columns
	# without error, so suppression would only hide real failures.
	tgt_json=$(duck "
  INSTALL motherduck; LOAD motherduck;
  ATTACH 'md:$WAREHOUSE_DB' AS $TGT_DB;
  SELECT column_name AS name, data_type AS type
  FROM duckdb_columns()
  WHERE database_name='$TGT_DB' AND schema_name='$TGT_SCHEMA' AND table_name='$TGT_TABLE'
  ORDER BY column_index;")
	[ -n "$tgt_json" ] || tgt_json='[]'

	# SQL is generated from the two introspections: create-or-ALTER the target to the
	# source's shape (unknown future atuin columns keep their attached sqlite type),
	# then append by id. An id already in the warehouse is left untouched: the row
	# landed on an earlier run, and rewriting it would cost failsafe for no new row
	# version anyone reads (docs/d203).
	sql=$(jq -r --argjson src "$src_json" --argjson tgt "$tgt_json" \
		--arg target "$TGT" -n '
  def known_type:
    if . == "timestamp" or . == "deleted_at" then "TIMESTAMP"
    elif . == "duration" then "DOUBLE"
    elif . == "exit" or . == "author_kind" then "BIGINT"
    else "VARCHAR" end;
  def known_names:
    ["id","timestamp","duration","exit","command","cwd","session","hostname",
     "deleted_at","author","intent","shell","author_kind"];
  def coltype:
    . as $c | if (known_names | index($c.name)) != null
      then ($c.name | known_type) else $c.type end;
  def qident: "\"" + (gsub("\""; "\"\"")) + "\"";
  def expr:
    if . == "timestamp" or . == "deleted_at"
      then "to_timestamp(CAST(s." + (. | qident) + " AS DOUBLE)/1e9)"
    elif . == "duration" then "s." + (. | qident) + "/1e9"
    elif . == "exit" or . == "author_kind" then "CAST(s." + (. | qident) + " AS BIGINT)"
    else "s." + (. | qident) end;

  $src as $s | $tgt as $t |
  ($t | map(.name)) as $tn |
  ($s | map(.name)) as $sn |
  # The hash covers the stored semantic columns, including the converted
  # timestamp/duration types, so a source row and its warehouse row hash the
  # same. The target expression is for the one-time backfill of rows that
  # landed before row_hash existed.
  ($s | map(. as $c | ($c.name | @json) + ": CAST(" + ($c.name | expr) + " AS " + ($c | coltype) + ")") | join(", ")) as $hash_src |
  ($s | map(. as $c | ($c.name | @json) + ": CAST(t." + ($c.name | qident) + " AS " + ($c | coltype) + ")") | join(", ")) as $hash_tgt |
  "md5(CAST(to_json({" + $hash_src + "}) AS VARCHAR))" as $row_hash_src |
  "md5(CAST(to_json({" + $hash_tgt + "}) AS VARCHAR))" as $row_hash_tgt |
  (if ($t | length) == 0 then
     ["CREATE TABLE " + $target + " (" +
      (($s | map(. as $c | $c.name + " " + ($c | coltype))) + ["row_hash VARCHAR"] | join(", ")) +
      ", PRIMARY KEY (id));"]
   else [] end) as $create |
  # after a fresh CREATE the target already mirrors the source; only a
  # pre-existing target needs ALTERs for columns the source gained.
  (if ($t | length) == 0 then [] else
     $s | map(select(.name as $n | ($tn | index($n)) == null))
         | map("ALTER TABLE " + $target + " ADD COLUMN " + .name + " " + coltype + ";")
   end) as $alter |
  (if ($t | length) > 0 and ($tn | index("row_hash")) == null
     then ["ALTER TABLE " + $target + " ADD COLUMN row_hash VARCHAR;"]
     else [] end) as $alter_hash |
  (if ($t | length) > 0
     then ["UPDATE " + $target + " AS t SET row_hash = " + $row_hash_tgt +
           " WHERE t.row_hash IS NULL;"]
     else [] end) as $backfill |
  ($create + $alter + $alter_hash +
   ["INSERT INTO " + $target + " (" + (($sn + ["row_hash"]) | join(", ")) + ")",
    "SELECT " + (($s | map(.name | expr)) + [$row_hash_src] | join(", ")) + " FROM src.history s",
    "ON CONFLICT (id) DO NOTHING;"] + $backfill)
  | join("\n")')

	result=$(duck "
  INSTALL sqlite; LOAD sqlite;
  INSTALL motherduck; LOAD motherduck;
  ATTACH '$src_sql' AS src (TYPE sqlite, READ_ONLY);
  ATTACH 'md:$WAREHOUSE_DB' AS $TGT_DB;
  CREATE SCHEMA IF NOT EXISTS $TGT_DB.$TGT_SCHEMA;
$sql
SELECT (SELECT count(*) FROM $TGT_DB.$TGT_SCHEMA.$TGT_TABLE) AS rows_target;")

	jq -n --argjson result "$result" --arg source "$src" --argjson prune "$PRUNE" \
		--arg target "md:$WAREHOUSE_DB" \
		'$result[0] + {source: $source, target: $target, prune: ($prune == 1)}'
done

# One DELETE over the UNION: a row is erased only when no synced source still
# carries it, because a per-source mirror would erase every row that only the
# other source holds.
if [ "$PRUNE" = 1 ]; then
	attaches=""
	absent=""
	for i in "${!sources[@]}"; do
		attaches+="ATTACH '$(sql_literal "${sources[i]}")' AS src$i (TYPE sqlite, READ_ONLY);"$'\n'
		absent+="${absent:+ AND }NOT EXISTS (SELECT 1 FROM src$i.history s WHERE s.id = t.id)"
	done
	duck "
  INSTALL sqlite; LOAD sqlite;
  INSTALL motherduck; LOAD motherduck;
${attaches}  ATTACH 'md:$WAREHOUSE_DB' AS $TGT_DB;
  DELETE FROM $TGT t WHERE $absent;" >/dev/null
fi
