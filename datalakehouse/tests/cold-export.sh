#!/bin/sh
# sweep-class: host — needs a real duckdb, so ./unit.sh leaves it to ./test.sh
# Cold-export tests (docs/d275, d288): the backup covers both datasets by
# default, every parquet is read back to the manifest, empty tables are allowed,
# a failure publishes nothing, and <out>/current only moves after a success.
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
# the pinned jq and the host's duckdb, and lead PATH with them.
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
duckdb_path="$(command -v duckdb || true)"
[ -z "$duckdb_path" ] || ln -sf "$duckdb_path" "$tmp/tools/duckdb"
PATH="$tmp/tools:$PATH"
export PATH

duckdb_bin="${DUCKDB_BIN:-$(command -v duckdb 2>/dev/null || true)}"
if [ -z "$duckdb_bin" ] || ! "$duckdb_bin" --version >/dev/null 2>&1; then
	printf 'skip the cold-export leg (no duckdb on PATH to run it)\n'
	exit 0
fi

real="$tmp/real"
mkdir -p "$real/bin"
cat >"$real/bin/duckdb" <<'LOCAL'
#!/bin/sh
sql=${3:-}
sql=$(printf '%s' "$sql" | sed -e 's/INSTALL motherduck; LOAD motherduck;//g' \
	-e "s|ATTACH 'md:[A-Za-z0-9_]*' AS mdw;|ATTACH '$LOCALDB' AS mdw;|g")
exec "$DUCKDB_BIN" -json -c "$sql"
LOCAL
chmod +x "$real/bin/duckdb"

# One local file stands in for both MotherDuck databases, because the stub
# rewrites every md: attach to it. pi/harness are deliberately empty: an empty
# table is a complete export, not a missing one.
"$duckdb_bin" -c "
ATTACH '$real/wh.db' AS mdw;
CREATE SCHEMA mdw.pi;
CREATE SCHEMA mdw.harness;
CREATE SCHEMA mdw.atuin;
CREATE TABLE mdw.pi.session(session_id VARCHAR);
CREATE TABLE mdw.pi.entry(session_id VARCHAR, id VARCHAR, ts TIMESTAMP, payload JSON, row_hash VARCHAR);
CREATE TABLE mdw.harness.session(source VARCHAR, session_id VARCHAR);
CREATE TABLE mdw.harness.entry(source VARCHAR, session_id VARCHAR, ts TIMESTAMP, id VARCHAR);
CREATE TABLE mdw.main.history(session VARCHAR, timestamp BIGINT, id VARCHAR, command VARCHAR);
CREATE TABLE mdw.atuin.history(id VARCHAR, timestamp TIMESTAMP, command VARCHAR, payload JSON, row_hash VARCHAR);
INSERT INTO mdw.pi.entry
SELECT 'sess-' || (i/50), 'e' || i, TIMESTAMP '2026-01-01 00:00:00' + INTERVAL (i) SECOND,
       json_object('id','e'||i,'message',json_object('text',repeat('sample ', 40))), md5(i::VARCHAR)
FROM range(0, 500) t(i);
INSERT INTO mdw.main.history VALUES
  ('atuin-s1', 1000, 'h1', 'ls'),
  ('atuin-s1', 1001, 'h2', 'pwd'),
  ('atuin-s2', 1002, 'h3', 'cd /tmp');
INSERT INTO mdw.atuin.history VALUES
  ('h1', TIMESTAMP '2026-01-01 00:00:00', 'ls', json_object('id','h1'), md5('h1')),
  ('h2', TIMESTAMP '2026-01-01 00:00:01', 'pwd', json_object('id','h2'), md5('h2'));" >/dev/null

export_it() { # $@ = args
	env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
		DUCKDB_BIN="$duckdb_bin" motherduck_token=stub \
		bash "$SCRIPT" --out "$real/out" "$@" 2>&1
}

# The default run covers md:agent's four tables and md:atuin's history. The empty
# agent session tables still export as valid parquet files with zero rows.
out=$(export_it)
snapshot=$(printf '%s\n' "$out" | grep -v 'cold-export:' | head -n1)
if [ -d "$snapshot" ]; then ok 'a snapshot directory is published'; else bad 'no snapshot directory'; fi
if [ -f "$snapshot/manifest.json" ]; then ok 'the manifest is inside the snapshot'; else bad 'no manifest'; fi
check 'the default covers both sources' 'md:agent,md:atuin' \
	"$(jq -r '.sources | join(",")' "$snapshot/manifest.json")"
check 'the agent entry file is present' "$snapshot/agent/pi.entry.parquet" \
	"$([ -f "$snapshot/agent/pi.entry.parquet" ] && printf '%s' "$snapshot/agent/pi.entry.parquet")"
check 'the atuin history file is present' "$snapshot/atuin/main.history.parquet" \
	"$([ -f "$snapshot/atuin/main.history.parquet" ] && printf '%s' "$snapshot/atuin/main.history.parquet")"
check 'the managed atuin file is present' "$snapshot/agent/atuin.history.parquet" \
	"$([ -f "$snapshot/agent/atuin.history.parquet" ] && printf '%s' "$snapshot/agent/atuin.history.parquet")"
check 'the manifest records the atuin source' 'md:atuin' \
	"$(jq -r '.tables["atuin.main.history"].source' "$snapshot/manifest.json")"
check 'the manifest records the atuin file path' 'atuin/main.history.parquet' \
	"$(jq -r '.tables["atuin.main.history"].file' "$snapshot/manifest.json")"
check 'the manifest records the atuin row count' 3 \
	"$(jq -r '.tables["atuin.main.history"].rows' "$snapshot/manifest.json")"
check 'the manifest records the managed atuin row count' 2 \
	"$(jq -r '.tables["agent.atuin.history"].rows' "$snapshot/manifest.json")"
check 'the manifest records the agent entry row count' 500 \
	"$(jq -r '.tables["agent.pi.entry"].rows' "$snapshot/manifest.json")"
check 'an empty agent table is exported, not refused' 0 \
	"$(jq -r '.tables["agent.pi.session"].rows' "$snapshot/manifest.json")"
check 'the manifest bytes match the entry file' "$(wc -c <"$snapshot/agent/pi.entry.parquet")" \
	"$(jq -r '.tables["agent.pi.entry"].bytes' "$snapshot/manifest.json")"
check 'the manifest hash matches the entry file' \
	"$(sha256sum "$snapshot/agent/pi.entry.parquet" | awk '{print $1}')" \
	"$(jq -r '.tables["agent.pi.entry"].sha256' "$snapshot/manifest.json")"
check 'the atuin parquet reads back to the manifest row count' 3 \
	"$("$duckdb_bin" -json -c "SELECT count(*) AS n FROM read_parquet('$snapshot/atuin/main.history.parquet');" | jq -r '.[0].n')"

# The stable entry point moves only after the whole snapshot is a success.
if [ -L "$real/out/current" ]; then ok 'current is a symlink'; else bad 'current is not a symlink'; fi
check 'current names the published snapshot' "$(basename "$snapshot")" \
	"$(readlink "$real/out/current")"
if [ -f "$real/out/current/atuin/main.history.parquet" ]; then
	ok 'current reaches the atuin parquet'
else
	bad 'current does not reach the atuin parquet'
fi

# A failure leaves the previous current and removes its own staging directory.
before_snapshots=$(find "$real/out" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' | wc -l)
before_current=$(readlink "$real/out/current")
rc=0
out=$(export_it --db agent --table pi.entry --table missing.table) || rc=$?
check 'a missing table fails the run' 1 "$rc"
check 'a failed run leaves current unchanged' "$before_current" "$(readlink "$real/out/current")"
check 'a failed run publishes no snapshot' "$before_snapshots" \
	"$(find "$real/out" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' | wc -l)"
if find "$real/out" -mindepth 1 -maxdepth 1 -type d -name '.staging-*' | grep -q .; then
	bad 'a failed run left a staging directory'
else
	ok 'a failed run removes its staging directory'
fi

# --dry writes nothing and reports every dataset.
before_snapshots=$(find "$real/out" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' | wc -l)
out=$(export_it --dry)
has 'a dry run reports the agent entry' "$out" 'agent.pi.entry rows=500'
has 'a dry run reports the atuin history' "$out" 'atuin.main.history rows=3'
has 'a dry run reports the managed atuin history' "$out" 'agent.atuin.history rows=2'
check 'a dry run publishes nothing' "$before_snapshots" \
	"$(find "$real/out" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' | wc -l)"
check 'a dry run leaves current unchanged' "$before_current" "$(readlink "$real/out/current")"

# A dataset can be narrowed, and an explicit db/table still works.
out=$(export_it --dataset atuin)
snapshot=$(printf '%s\n' "$out" | grep -v 'cold-export:' | head -n1)
check 'an atuin-only snapshot has one source' 'md:atuin' \
	"$(jq -r '.sources | join(",")' "$snapshot/manifest.json")"
check 'an atuin-only snapshot has no agent table' 'null' \
	"$(jq -r '.tables["agent.pi.entry"] // null' "$snapshot/manifest.json")"
check 'a successful narrowed run moves current' "$(basename "$snapshot")" \
	"$(readlink "$real/out/current")"

out=$(export_it --db agent --table pi.entry)
snapshot=$(printf '%s\n' "$out" | grep -v 'cold-export:' | head -n1)
check 'an explicit table exports only that table' 'md:agent' \
	"$(jq -r '.sources | join(",")' "$snapshot/manifest.json")"
check 'the explicit table is in the manifest' 500 \
	"$(jq -r '.tables["agent.pi.entry"].rows' "$snapshot/manifest.json")"

# No token is refused before any work (the credential never comes from a file).
rc=0
env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
	bash "$SCRIPT" --out "$real/out2" >/dev/null 2>&1 || rc=$?
check 'a run without a token is refused' 1 "$rc"
if [ -e "$real/out2" ]; then bad 'a token-less run created an output directory'; else ok 'a token-less run writes nothing'; fi

if [ "$fails" -gt 0 ]; then
	printf '%s cold-export test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all cold-export tests passed\n'
