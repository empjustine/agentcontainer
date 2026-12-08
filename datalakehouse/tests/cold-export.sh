#!/bin/sh
# sweep-class: host — needs a real duckdb, so ./unit.sh leaves it to ./test.sh
# Cold-export tests (docs/d275): the snapshot is published, its manifest matches
# the files it names, every parquet reads back to the manifest's row count, --dry
# writes nothing, and an absent table is skipped instead of failing the run.
#
# Needs a real duckdb (the export IS SQL); a stub that rewrites the md: attach to
# a local file stands in for MotherDuck, so no token and no network are used. The
# leg skips loudly when the host has no duckdb, like the sender's real-engine leg.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -u
SCRIPT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)/cold-export.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing [$3])"; fi; }

repo="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
# Every case hands the export script a throwaway HOME, and a mise shim resolves its
# tool from $HOME: it answers `command -v`, then dies there, so the script's jq
# reads as a failed existence probe and reports every table absent
# (docs/architecture.md records the same trap for its `go version` probe). Stage
# the pinned jq and duckdb — 1.5.6 is what MotherDuck's extension accepts (d139) —
# and lead PATH with them.
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
duckdb_path="$(dev_tool_bin duckdb 2>/dev/null || command -v duckdb || true)"
[ -z "$duckdb_path" ] || ln -sf "$duckdb_path" "$tmp/tools/duckdb"
PATH="$tmp/tools:$PATH"
export PATH

duckdb_bin="${DUCKDB_BIN:-$(command -v duckdb 2>/dev/null || true)}"
if [ -z "$duckdb_bin" ] || ! "$duckdb_bin" --version >/dev/null 2>&1; then
	printf 'skip the cold-export leg (no duckdb; ./dev-tools.sh duckdb to run it)\n'
	exit 0
fi

real="$tmp/real"
mkdir -p "$real/bin"
cat >"$real/bin/duckdb" <<'LOCAL'
#!/bin/sh
case "${1:-}" in --version) echo 'v1.5.6 (local attach)'; exit 0 ;; esac
sql=${3:-}
sql=$(printf '%s' "$sql" | sed -e 's/INSTALL motherduck; LOAD motherduck;//g' \
	-e "s|ATTACH 'md:[A-Za-z0-9_]*' AS mdw;|ATTACH '$LOCALDB' AS mdw;|g")
exec "$DUCKDB_BIN" -json -c "$sql"
LOCAL
chmod +x "$real/bin/duckdb"

# A warehouse with one populated table and one that is absent from this run's list.
"$duckdb_bin" -c "
ATTACH '$real/wh.db' AS mdw;
CREATE SCHEMA mdw.pi;
CREATE TABLE mdw.pi.entry(session_id VARCHAR, id VARCHAR, ts TIMESTAMP, payload JSON, row_hash VARCHAR);
INSERT INTO mdw.pi.entry
SELECT 'sess-' || (i/50), 'e' || i, TIMESTAMP '2026-01-01 00:00:00' + INTERVAL (i) SECOND,
       json_object('id','e'||i,'message',json_object('text',repeat('sample ', 40))), md5(i::VARCHAR)
FROM range(0, 500) t(i);" >/dev/null

export_it() { # $@ = args
	env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
		DUCKDB_BIN="$duckdb_bin" motherduck_token=stub \
		bash "$SCRIPT" --out "$real/out" "$@" 2>&1
}

out=$(export_it --table pi.entry)
snapshot=$(printf '%s\n' "$out" | grep -v 'cold-export:' | head -n1)
if [ -d "$snapshot" ]; then ok 'a snapshot directory is published'; else bad 'no snapshot directory'; fi
if [ -f "$snapshot/manifest.json" ]; then ok 'the manifest is inside the snapshot'; else bad 'no manifest'; fi
if [ -f "$snapshot/pi.entry.parquet" ]; then ok 'the table is one parquet file'; else bad 'no parquet file'; fi

check 'the manifest names the format' 'parquet-zstd' "$(jq -r .format "$snapshot/manifest.json")"
check 'the manifest records the row count' 500 "$(jq -r '.tables["pi.entry"].rows' "$snapshot/manifest.json")"
check 'the manifest bytes match the file' "$(wc -c <"$snapshot/pi.entry.parquet")" \
	"$(jq -r '.tables["pi.entry"].bytes' "$snapshot/manifest.json")"
check 'the manifest hash matches the file' "$(sha256sum "$snapshot/pi.entry.parquet" | awk '{print $1}')" \
	"$(jq -r '.tables["pi.entry"].sha256' "$snapshot/manifest.json")"

# A restore is the one thing the snapshot exists for, so it is exercised here.
check 'the parquet reads back to the manifest row count' 500 \
	"$("$duckdb_bin" -json -c "SELECT count(*) AS n FROM read_parquet('$snapshot/pi.entry.parquet');" | jq -r '.[0].n')"

# --dry writes nothing and reports what it would do.
before=$(find "$real/out" -mindepth 1 -maxdepth 1 | wc -l)
out=$(export_it --table pi.entry --dry)
has 'a dry run reports the rows it would export' "$out" 'rows=500'
check 'a dry run publishes nothing' "$before" "$(find "$real/out" -mindepth 1 -maxdepth 1 | wc -l)"

# A table the warehouse does not have is skipped, not fatal.
out=$(export_it --table pi.session --table pi.entry)
has 'an absent table is skipped' "$out" 'pi.session is not in md:'
if [ -d "$(printf '%s\n' "$out" | grep -v 'cold-export:' | head -n1)" ]; then
	ok 'the present table still exports'
else
	bad 'the present table did not export'
fi

# No token is refused before any work (the credential never comes from a file).
rc=0
env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
	bash "$SCRIPT" --out "$real/out2" >/dev/null 2>&1 || rc=$?
check 'a run without a token is refused' 1 "$rc"

if [ "$fails" -gt 0 ]; then
	printf '%s cold-export test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all cold-export tests passed\n'
