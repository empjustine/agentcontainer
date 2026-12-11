#!/bin/sh
# sweep-class: host — reaches MotherDuck's Postgres endpoint (network + token).
#
# The Postgres transport (docs/d290): a scratch table in a caller-named database,
# driven through the same commands the sync uses. WHY a real endpoint: the
# statements this transport sends are DuckDB SQL executed *inside* MotherDuck, so
# a local Postgres would answer a different dialect question and pass while the
# endpoint refused the statement (measured: an untyped parameter made the
# endpoint reject the INSERT with "ambiguous result column types").
#
# Skips loudly without MOTHERDUCK_PG_TEST_DB and a token, because the endpoint is
# the subject under test. Point it at a throwaway database: every table this
# suite creates is dropped, but the schema it touches is real.
[ -n "$MOTHERDUCK_PG_TEST_DB" ] || { echo "skip: set MOTHERDUCK_PG_TEST_DB to a throwaway database"; exit 0; }
[ -n "${motherduck_token:-${MOTHERDUCK_TOKEN:-}}" ] || { echo "skip: no motherduck_token"; exit 0; }
export motherduck_token="${motherduck_token:-$MOTHERDUCK_TOKEN}"

set -u
unit=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
tool="$unit/warehouse-pg.py"
pg() { uv run "$tool" "$@"; }
tmp=$(mktemp -d)
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$3], got [$2])"; fi; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing [$3] in [$2])"; fi; }
drop_table() {
	uv run --no-project --with pg8000 python - "$MOTHERDUCK_PG_TEST_DB" <<'PY' >/dev/null 2>&1
import os, ssl, sys
import pg8000.dbapi as db
c = db.connect(host=os.environ.get("MOTHERDUCK_PG_HOST", "pg.us-east-1-aws.motherduck.com"),
               port=5432, database=f"md:{sys.argv[1]}", user="postgres",
               password=os.environ["motherduck_token"],
               ssl_context=ssl.create_default_context(), timeout=60)
cur = c.cursor()
cur.execute("DROP TABLE IF EXISTS termux_pg_transport")
c.commit()
PY
}
trap 'drop_table; rm -rf "$tmp"' EXIT

uv run --no-project python - "$tmp" "$MOTHERDUCK_PG_TEST_DB" <<'PY'
import json, os, sqlite3, sys

tmp, db = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(os.path.join(tmp, "history.db"))
conn.execute(
    "create table history(id text primary key, timestamp integer, command text, "
    "note text)"
)
conn.executemany(
    "insert into history values (?,?,?,?)",
    [("p1", 1712345678901000000, "ls", None),
     ("p2", 1712345699000000000, "cd /", "kept"),
     ("p3", 1712345710000000000, "echo", None)],
)
conn.commit()
plan = {
    "db": db,
    "target": "main.termux_pg_transport",
    "key": "id",
    "columns": [
        {"name": "id", "type": "VARCHAR", "source_type": "VARCHAR"},
        {"name": "timestamp", "type": "TIMESTAMP", "source_type": "BIGINT",
         "expr": 'to_timestamp(CAST(r."timestamp" AS DOUBLE)/1e9)'},
        {"name": "command", "type": "VARCHAR", "source_type": "VARCHAR"},
        {"name": "note", "type": "VARCHAR", "source_type": "VARCHAR"},
    ],
    "row_hash": {"column": "row_hash", "type": "VARCHAR",
                 "expr": 'md5(CAST(to_json({"id": CAST(r."id" AS VARCHAR)}) AS VARCHAR))'},
    "backfill": 'md5(CAST(to_json({"id": CAST(t."id" AS VARCHAR)}) AS VARCHAR))',
}
open(os.path.join(tmp, "plan.json"), "w").write(json.dumps(plan))
PY

cols=$(pg sqlite-columns "$tmp/history.db")
is 'sqlite INTEGER maps to the scanner type' \
	"BIGINT" "$(printf '%s' "$cols" | jq -r '.[] | select(.name == "timestamp") | .type')"
is 'sqlite TEXT maps to the scanner type' \
	"VARCHAR" "$(printf '%s' "$cols" | jq -r '.[] | select(.name == "command") | .type')"

out=$(pg sync --plan "$tmp/plan.json" --source-sqlite "$tmp/history.db") ||
	{ bad "first sync ($out)"; exit 1; }
is 'a first sync creates the table' 3 "$(printf '%s' "$out" | jq -r .added)"
is 'the plan decides the created columns' \
	'id,timestamp,command,note,row_hash' \
	"$(pg describe "$MOTHERDUCK_PG_TEST_DB" main.termux_pg_transport | jq -r 'map(.name) | join(",")')"
is 'the converted timestamp lands as TIMESTAMP' \
	'TIMESTAMP' \
	"$(pg describe "$MOTHERDUCK_PG_TEST_DB" main.termux_pg_transport | jq -r '.[] | select(.name == "timestamp") | .type')"

out=$(pg sync --plan "$tmp/plan.json" --source-sqlite "$tmp/history.db")
is 'a replay adds nothing' 0 "$(printf '%s' "$out" | jq -r .added)"
is 'a replay is accounted as already there' 3 "$(printf '%s' "$out" | jq -r .same)"

# The union of the sources is the authority: an id the caller no longer lists
# is erased, and the ones it still lists are kept.
printf 'p1\np2\n' >"$tmp/keep"
out=$(pg prune --plan "$tmp/plan.json" --ids "$tmp/keep")
is 'prune erases the id no source carries' 1 "$(printf '%s' "$out" | jq -r .pruned)"
is 'prune reports the surviving count' 2 "$(printf '%s' "$out" | jq -r .rows_target)"

# A dry run reports the work and writes nothing.
out=$(pg sync --plan "$tmp/plan.json" --source-sqlite "$tmp/history.db" --dry)
is 'a dry run stages the source' 3 "$(printf '%s' "$out" | jq -r .staged)"
is 'a dry run leaves the target alone' 2 "$(printf '%s' "$out" | jq -r .rows_target)"

if [ "$fails" -gt 0 ]; then
	printf '%s pg-transport test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all pg-transport tests passed\n'
