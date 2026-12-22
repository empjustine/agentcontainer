#!/bin/sh
# Sender tests: row normalisation and no-side-effect reports, no token, no duckdb.
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"
set -e
SCRIPT="$(CDPATH='' cd "$(dirname "$0")" && pwd)/managed-warehouse-fold.mjs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# A mise shim resolves its tool from $HOME, and every case below hands the sender
# a throwaway HOME: the shim answers `command -v`, then dies there, and the case
# reads as a broken sender (docs/architecture.md records the same trap for its
# `go version` probe). Stage the binaries the repo pins — node through
# node-run.sh (d138), jq and duckdb through dev-tools.sh's pin table (d139),
# which acquires nothing under profile `none` — and lead PATH with them, so the
# cases keep their clean environment and still reach the sender's tools.
repo="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
ln -sf "$("$repo/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)" "$tmp/tools/node"
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
# The real-engine leg at the bottom runs only when the host carries an engine;
# staging the host's duckdb is what decides that (d287).
duckdb_path="$(command -v duckdb || true)"
[ -z "$duckdb_path" ] || ln -sf "$duckdb_path" "$tmp/tools/duckdb"
PATH="$tmp/tools:$PATH"
export PATH
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -q "$3"; then ok "$1"; else bad "$1 (missing [$3])"; fi; }

spool="$tmp/spool.ndjson"
printf '%s\n' '{"id":"a1","type":"search","timestamp":"2026-11-15T00:00:00Z","queries":["x"]}' >"$spool"

out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$spool" --print-rows 2>/dev/null)
has 'foreign row wrapped as an entry' "$out" '"id":"a1"'
has 'foreign body kept verbatim as payload' "$out" '"queries"'
has 'timestamp maps to ts' "$out" '"ts":"2026-11-15T00:00:00Z"'

out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$spool" --dry 2>&1)
has 'dry counts the spool' "$out" '1 line(s)'

check 'report leaves the spool in place' "$spool" "$(ls "$spool" 2>/dev/null)"
rotated=0
for rotated_file in "$tmp"/spool.ndjson.rm.*; do
	[ -e "$rotated_file" ] && rotated=$((rotated + 1))
done
check 'report rotates nothing' "0" "$rotated"

mkdir -p "$tmp/empty"
rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$tmp/empty/none.ndjson" --dry >/dev/null 2>&1 || rc=$?
check 'a missing spool is a no-op, not an error' 0 "$rc"

# A foreign source lands in the harness envelope, not in pi's columns (docs/d221):
# its promoted shape has no reader yet, so the row keeps its own identity and the
# object verbatim as payload.
cat >"$tmp/foreign.ndjson" <<'EOF'
{"source":"vibe_legacy","session_id":"s1","role":"user","content":"hi","message_id":"m1"}
{"source":"vibe_legacy","session_id":"s1","role":"tool","content":"out"}
{"source":"opencode_v2","kind":"session","session_id":"v2a","cwd":"/w"}
{"source":"opencode_v1","kind":"session","session_id":"v1a","cwd":"/w"}
{"source":"opencode_v2","kind":"entry","session_id":"v2a","id":"v2msg","seq":1}
{"source":"opencode_v1","kind":"entry","session_id":"v1a","id":"v1msg","seq":1}
EOF
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$tmp/foreign.ndjson" --print-rows 2>/dev/null)
has 'a foreign row keeps its source' "$out" '"source":"vibe_legacy"'
has 'message_id stands in for the entry id' "$out" '"id":"m1"'
has 'a foreign entry keeps its order' "$out" '"seq":1'
has 'an explicit kind makes a session row' "$out" '"source":"opencode_v2"'
has 'an explicit kind makes a session row' "$out" '"source":"opencode_v1"'
has 'an opencode_v2 entry row lands with its id' "$out" '"source":"opencode_v2","session_id":"v2a","id":"v2msg"'
has 'an opencode_v1 entry row lands with its id' "$out" '"source":"opencode_v1","session_id":"v1a","id":"v1msg"'
has 'an unidentified row is keyed by its content' "$out" '"id":"spool-'
id_plain=$(printf '%s\n' "$out" | sed -n 2p | jq -r .id)

# A producer that already named the source object in payload keeps it (docs/d221):
# the reader knows where the object begins, so the normaliser must not bury it one
# level deeper by wrapping the whole envelope.
cat >"$tmp/produced.ndjson" <<'EOF'
{"source":"vibe_unified","session_id":"u1","id":"e1","seq":3,"rev":1767225604000,"store":"unified","payload":{"id":"e1","role":"user","index":3}}
EOF
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$tmp/produced.ndjson" --print-rows 2>/dev/null)
has 'a producer-supplied payload is kept' "$out" '"payload":{"id":"e1","role":"user","index":3}'
if printf '%s' "$out" | grep -q '"payload":{"source"'; then
	bad 'a producer-supplied payload must not be wrapped again'
else
	ok 'a producer-supplied payload is not wrapped twice'
fi
has 'an unknown row key is ignored, not refused' "$out" '"id":"e1"'

# The identity is content-addressed, not the file and line: a rotated tail (the
# sender renames the live spool to .rm.<pid>) and a direct fold that concatenates
# rows into a differently named temp file must reproduce the same key, or every
# re-run appends a new copy under ON CONFLICT DO NOTHING.
cp "$tmp/foreign.ndjson" "$tmp/foreign.ndjson.rm.77"
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$tmp/foreign.ndjson.rm.77" --print-rows 2>/dev/null)
has 'a rotated tail keeps the content id' "$out" '"id":"spool-'
id_rotated=$(printf '%s\n' "$out" | sed -n 2p | jq -r .id)
check 'a re-read row keeps one id across the rotation' "$id_plain" "$id_rotated"

# pi's canonical session row is a session, not an entry: the sweep hands these to
# the sender over --direct, and reading them as entries would bury every header.
printf '%s
' '{"session_id":"sess-1","store":"session","cwd":"/w","version":3}' >"$tmp/canon.ndjson"
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$tmp/canon.ndjson" --print-rows 2>/dev/null)
has 'a canonical session row stays a session' "$out" '"session_file":"spool"'
if printf '%s' "$out" | grep -q '"line_no"'; then
	bad 'a canonical session row must not become an entry'
else
	ok 'a canonical session row carries no entry line'
fi

# A stub duckdb exercises the write path without a network or the real binary.
# It also records its argv, which is how the token-in-argv regression stays
# caught: the credential belongs in the environment, not in /proc. An answer
# under DUCKDB_SUMMARY stands in for the batch accounting, so the gain check and
# the changed-row quarantine are exercisable without an engine.
stubdir="$tmp/bin"
mkdir -p "$stubdir"
cat >"$stubdir/duckdb" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >>"$DUCKDB_ARGS"
case "$1" in
-json) if [ -n "$DUCKDB_SLEEP" ]; then sleep 2; fi ;;
esac
if [ -n "$DUCKDB_SUMMARY" ]; then
	printf '%s\n' "$DUCKDB_SUMMARY"
	exit 0
fi
# The default answer is a valid zeroed per-target summary: the batch accounting
# must see a well-formed array, and an empty or object answer is a failed
# batch, not an ack (the sender fails closed on those).
echo '[{"target":"harness.entry","staged":0,"keys":0,"before":0,"same":0,"changed":0,"after":0,"changed_rows":null}]'
STUB
chmod +x "$stubdir/duckdb"

good="$tmp/good.ndjson"
printf '%s\n' '{"source":"vibe_legacy","session_id":"s1","id":"e1","payload":{"x":1}}' >"$good"
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb.args" \
	motherduck_token=supersecret node "$SCRIPT" --spool "$good" >/dev/null 2>&1 || rc=$?
check 'a good spool is consumed' 0 "$rc"
if [ -e "$good" ]; then
	bad 'a consumed spool must be deleted after the ack'
else
	ok 'a consumed spool is deleted after the ack'
fi
if grep -q 'supersecret' "$tmp/duckdb.args" 2>/dev/null; then
	bad 'the token must not reach duckdb argv'
else
	ok 'the token stays out of duckdb argv'
fi

# A malformed line is a dead letter: the bad line, its last session header and
# the surrounding lines are preserved, and the tail is consumed so one poison
# line cannot block the archive forever.
badspool="$tmp/badspool.ndjson"
deadlog="$tmp/bad.dead.ndjson"
cat >"$badspool" <<'JSON'
{"type":"session","id":"sess-bad","timestamp":"2026-11-15T00:00:00Z","cwd":"/w"}
{"type":"message","id":"e1","parentId":null,"timestamp":"2026-11-15T00:00:01Z","message":{"role":"user","content":"a"}}
{not json
{"type":"message","id":"e2","parentId":"e1","timestamp":"2026-11-15T00:00:02Z","message":{"role":"assistant","content":"b"}}
JSON
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb2.args" \
	motherduck_token=supersecret node "$SCRIPT" --spool "$badspool" --deadlog "$deadlog" >/dev/null 2>&1 || rc=$?
check 'a malformed line is quarantined, not fatal' 0 "$rc"
if [ -e "$badspool" ] || ls "$badspool".rm.* >/dev/null 2>&1; then
	bad 'a quarantined tail must be consumed'
else
	ok 'a quarantined tail is consumed'
fi
if [ -s "$deadlog" ]; then ok 'a dead letter is written'; else bad 'no dead letter'; fi
check 'one dead letter' 1 "$(jq -s 'length' "$deadlog")"
check 'the raw bad line is preserved' '{not json' "$(jq -s -r '.[0].line_raw' "$deadlog")"
check 'the session header is preserved' 'sess-bad' \
	"$(jq -s -r '.[0].session_line_raw' "$deadlog" | jq -r '.id')"
check 'the dead letter carries two before lines' 2 \
	"$(jq -s '.[0].context_before | length' "$deadlog")"
check 'the dead letter carries one after line' 1 \
	"$(jq -s '.[0].context_after | length' "$deadlog")"
check 'the dead letter names the source line' 3 "$(jq -s -r '.[0].line_no' "$deadlog")"

# The dead letter is content-idempotent: re-reading the same bad line under a
# different tail must not append a second copy.
dup="$tmp/dup.ndjson"
printf '%s\n' '{not json' >"$dup"
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb3.args" \
	motherduck_token=supersecret node "$SCRIPT" --spool "$dup" --deadlog "$deadlog" >/dev/null 2>&1 || rc=$?
check 'a repeated dead letter is a no-op' 0 "$rc"
check 'the dead letter is not duplicated' 1 "$(jq -s 'length' "$deadlog")"

# --- the batch accounting (the append audit) ------------------------------
# ON CONFLICT DO NOTHING is silent, so a declined row is only visible by
# comparing what the batch offered with what the target's row count gained.
# Every answer below is a canned engine summary; the assertions are about what
# the sender concludes from it.
gain_spool="$tmp/gain.ndjson"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e1","rev":100,"payload":{"t":"a"}}' \
	'{"source":"vibe_unified","session_id":"s1","id":"e2","rev":100,"payload":{"t":"b"}}' >"$gain_spool"
out=$(env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-gain.args" \
	DUCKDB_SUMMARY='[{"target":"harness.entry","staged":2,"before":0,"after":2,"same":0,"changed":0,"keys":2,"changed_rows":null}]' \
	motherduck_token=supersecret node "$SCRIPT" --spool "$gain_spool" --changedlog "$tmp/gain.changed" 2>&1)
has 'a full gain is reported' "$out" 'harness.entry staged=2 added=2 same=0 changed=0 dropped=0'
if [ -e "$tmp/gain.changed" ]; then bad 'a clean batch quarantines nothing'; else ok 'a clean batch quarantines nothing'; fi

# An unchanged replay: a dropped row the key explains is not a loss.
replay_spool="$tmp/replay.ndjson"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e1","rev":100,"payload":{"t":"a"}}' >"$replay_spool"
out=$(env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-replay.args" \
	DUCKDB_SUMMARY='[{"target":"harness.entry","staged":1,"before":1,"after":1,"same":1,"changed":0,"keys":1,"changed_rows":null}]' \
	motherduck_token=supersecret node "$SCRIPT" --spool "$replay_spool" --changedlog "$tmp/replay.changed" 2>&1)
has 'an unchanged replay is accounted as same, not lost' "$out" 'added=0 same=1 changed=0 dropped=1'
if printf '%s' "$out" | grep -q 'declined with no key'; then
	bad 'an accounted duplicate must not be reported as lost'
else
	ok 'an accounted duplicate is not reported as lost'
fi

# A row declined because the key holds DIFFERENT content: the archive cannot
# keep it (first-write-wins), so the row is written beside the spool instead.
changed_spool="$tmp/changed.ndjson"
changedlog="$tmp/changed.changed"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e1","rev":200,"payload":{"t":"CHANGED"}}' >"$changed_spool"
summary='[{"target":"harness.entry","staged":1,"before":1,"after":1,"same":1,"changed":1,"keys":1,"changed_rows":[{"source":"vibe_unified","session_id":"s1","id":"e1","rev":200,"payload":{"t":"CHANGED"},"row_hash":"deadbeef"}]}]'
run_changed() {
	env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-changed.args" \
		DUCKDB_SUMMARY="$summary" motherduck_token=supersecret \
		node "$SCRIPT" --spool "$changed_spool" --changedlog "$changedlog" 2>&1
}
out=$(run_changed)
has 'a changed row is quarantined, not dropped' "$out" "$changedlog"
if [ -s "$changedlog" ]; then ok 'the changed row is written beside the spool'; else bad 'no changed row record'; fi
check 'one changed record' 1 "$(jq -s 'length' "$changedlog")"
check 'the record names the reason' 'changed-row-declined' "$(jq -s -r '.[0].reason' "$changedlog")"
check 'the record names the target' 'harness.entry' "$(jq -s -r '.[0].target' "$changedlog")"
check 'the record keeps the row itself' 'CHANGED' "$(jq -s -r '.[0].row.payload.t' "$changedlog")"
check 'the record keeps the revision' 200 "$(jq -s -r '.[0].row.rev' "$changedlog")"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e1","rev":200,"payload":{"t":"CHANGED"}}' >"$changed_spool"
run_changed >/dev/null 2>&1
check 'a re-folded changed row is not recorded twice' 1 "$(jq -s 'length' "$changedlog")"

# A decline with no key to explain it cannot be quarantined, so the tail is kept:
# deleting it would destroy the only copy of rows the warehouse did not take.
unexplained_spool="$tmp/unexplained.ndjson"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e9","payload":{}}' >"$unexplained_spool"
rc=0
out=$(env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-unexplained.args" \
	DUCKDB_SUMMARY='[{"target":"harness.entry","staged":2,"before":0,"after":0,"same":0,"changed":0,"keys":2,"changed_rows":null}]' \
	motherduck_token=supersecret node "$SCRIPT" --spool "$unexplained_spool" --changedlog "$tmp/unexplained.changed" 2>&1) || rc=$?
check 'an unexplainable decline fails the batch' 1 "$rc"
has 'an unexplainable decline says so' "$out" 'declined with no key to explain it'
# The sender freezes the tail by renaming it, so "kept" means a rotated tail is
# still there — the folded path is gone either way.
kept=0
for tail in "$unexplained_spool".rm.*; do [ -e "$tail" ] && kept=$((kept + 1)); done
check 'an unexplainable decline keeps the tail' 1 "$kept"

# The revision reaches the warehouse row: a normaliser that dropped it would make
# every revision of an entry indistinguishable to the insert.
rev_spool="$tmp/rev.ndjson"
printf '%s\n' '{"source":"vibe_unified","session_id":"s1","id":"e1","rev":200,"payload":{"t":"x"}}' >"$rev_spool"
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$rev_spool" --print-rows 2>/dev/null)
has 'a harness row carries its revision' "$out" '"rev":200'

# Report mode has no side effects: a bad line exits 1, writes no dead letter and
# leaves the tail in place.
report="$tmp/report.ndjson"
printf '%s\n' '{not json' >"$report"
rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --spool "$report" --dry \
	--deadlog "$tmp/report.dead.ndjson" >/dev/null 2>&1 || rc=$?
check 'a report run fails on a bad line' 1 "$rc"
if [ -e "$report" ]; then ok 'a report run keeps the tail'; else bad 'a report run deleted the tail'; fi
if [ -e "$tmp/report.dead.ndjson" ]; then bad 'a report run wrote a dead letter'; else ok 'a report run writes no dead letter'; fi

# The shared lock: a second sender of the same spool exits 75 while the first
# holds it, rather than racing the rotation or the delete.
lockspool="$tmp/lock.ndjson"
printf '%s\n' '{"source":"vibe_legacy","session_id":"s3","id":"e3","payload":{}}' >"$lockspool"
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb4.args" \
	DUCKDB_SLEEP=1 motherduck_token=supersecret node "$SCRIPT" --spool "$lockspool" >/dev/null 2>&1 &
lockpid=$!
i=0
while [ "$i" -lt 40 ]; do
	if [ -e "$lockspool.lock" ] || [ -d "$lockspool.lock.d" ]; then break; fi
	i=$((i + 1))
	sleep 0.05
done
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb5.args" \
	motherduck_token=supersecret node "$SCRIPT" --spool "$lockspool" >/dev/null 2>&1 || rc=$?
check 'a second sender is refused by the shared lock' 75 "$rc"
if wait "$lockpid"; then ok 'the first sender still finishes'; else bad 'the first sender failed'; fi

rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" node "$SCRIPT" --db 'bad-name; DROP TABLE x' --dry >/dev/null 2>&1 || rc=$?
check 'a non-identifier database name is refused' 64 "$rc"

# A batch answer that does not account for the staged rows is not an ack: the
# sender must fail and keep the tail, never clear the spool on a zero exit
# (the rows were never confirmed inserted).
emptybin="$tmp/emptybin"
mkdir -p "$emptybin"
cat >"$emptybin/duckdb" <<'STUB'
#!/bin/sh
exit 0
STUB
chmod +x "$emptybin/duckdb"
badsum=0
for bad_summary in '__empty__' 'not json' '{}' '[]'; do
	badsum=$((badsum + 1))
	badsum_spool="$tmp/badsum-$badsum.ndjson"
	printf '%s\n' '{"source":"vibe_legacy","session_id":"s9","id":"e9","payload":{}}' >"$badsum_spool"
	rc=0
	if [ "$bad_summary" = '__empty__' ]; then
		env -i PATH="$emptybin:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-badsum-$badsum.args" \
			motherduck_token=supersecret node "$SCRIPT" --spool "$badsum_spool" >/dev/null 2>&1 || rc=$?
	else
		env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-badsum-$badsum.args" \
			DUCKDB_SUMMARY="$bad_summary" motherduck_token=supersecret \
			node "$SCRIPT" --spool "$badsum_spool" >/dev/null 2>&1 || rc=$?
	fi
	check "a batch answer [$bad_summary] fails the batch" 1 "$rc"
	kept=0
	for tail in "$badsum_spool".rm.*; do [ -e "$tail" ] && kept=$((kept + 1)); done
	check "a batch answer [$bad_summary] keeps the tail" 1 "$kept"
done

# An unreadable spool is kept and fails the run: a read error must not turn
# into empty content that the tail deletion then consumes.
unread="$tmp/unread.ndjson"
printf '%s\n' '{"source":"vibe_legacy","session_id":"s8","id":"e8","payload":{}}' >"$unread"
chmod 000 "$unread"
rc=0
env -i PATH="$stubdir:$PATH" HOME="$tmp/nohome" DUCKDB_ARGS="$tmp/duckdb-unread.args" \
	motherduck_token=supersecret node "$SCRIPT" --spool "$unread" >/dev/null 2>&1 || rc=$?
# The sender rotates the spool aside before reading, so the tail now lives at
# "$unread".rm.<pid>; the trap's rm -rf removes it (the directory is writable).
check 'an unreadable spool fails the run' 1 "$rc"
if [ -e "$unread" ] || ls "$unread".rm.* >/dev/null 2>&1; then
	ok 'an unreadable spool keeps its tail'
else
	bad 'an unreadable spool lost its tail'
fi

if [ "$fails" -gt 0 ]; then
	printf '%s fold-send test(s) FAILED\n' "$fails" >&2
	exit 1
fi

# --- the batch SQL, against a real engine when this host has one --------------
# Everything above is about what the sender CONCLUDES from a summary. The
# accounting itself (the pre-insert snapshot, keep_*/, chg_*, the row_hash rule)
# is SQL, so it needs a real engine: the suite drives the sender with a stub that
# rewrites its md: attach to a local file, and skips loudly when no duckdb is
# installed. MotherDuck is never contacted, so no token and no network are used.
duckdb_bin="${DUCKDB_BIN:-$(command -v duckdb 2>/dev/null || true)}"
if [ -n "$duckdb_bin" ] && "$duckdb_bin" --version >/dev/null 2>&1; then
	real="$tmp/real"
	mkdir -p "$real/bin"
	cat >"$real/bin/duckdb" <<'LOCAL'
#!/bin/sh
sql=${3:-}
case "$sql" in "SELECT 1;"*) echo '[{"1":1}]'; exit 0 ;; esac
# MotherDuck is replaced by the local file: the DDL, the snapshot, the audit and
# the inserts are all exercised as written.
sql=$(printf '%s' "$sql" | sed -e 's/INSTALL motherduck; LOAD motherduck;//g' \
	-e "s|ATTACH 'md:[A-Za-z0-9_]*' AS mdw;|ATTACH '$LOCALDB' AS mdw;|g")
exec "$DUCKDB_BIN" -json -c "$sql"
LOCAL
	chmod +x "$real/bin/duckdb"
	send_local() { # $1 = spool content, $2 = changedlog
		printf '%s\n' "$1" >"$real/in.ndjson"
		env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
			DUCKDB_BIN="$duckdb_bin" motherduck_token=stub \
			node "$SCRIPT" --spool "$real/in.ndjson" --changedlog "$2" 2>&1
	}
	records() { if [ -s "$1" ]; then jq -s 'length' "$1"; else echo 0; fi; }
	warehouse_revs() { "$duckdb_bin" -json -c "ATTACH '$real/wh.db' AS mdw (READ_ONLY); SELECT list(rev ORDER BY rev) AS r FROM mdw.harness.entry;" | jq -c '.[0].r'; }
	row1='{"source":"vibe_unified","session_id":"s1","id":"e1","rev":100,"payload":{"t":"a"}}'
	row2='{"source":"vibe_unified","session_id":"s1","id":"e1","rev":200,"payload":{"t":"b"}}'
	out=$(send_local "$row1" "$real/c0.ndjson")
	has 'a real engine reports the gain' "$out" 'harness.entry staged=1 added=1 same=0 changed=0 dropped=0'
	# Two revisions of one key in ONE batch, on a fresh archive: the newest lands
	# and the older state is kept beside the spool. Booked as an in-batch
	# duplicate it would vanish, which is the case the accounting must not call
	# "accounted".
	rm -f "$real/wh.db" "$real/wh.db.wal"
	out=$(send_local "$row1
$row2" "$real/c1.ndjson")
	has 'a second revision is offered in the same batch' "$out" 'harness.entry staged=2 added=1'
	# rev is the producer's own token, so it comes back as text.
	check 'the newest revision is the one archived' '["200"]' "$(warehouse_revs)"
	check 'one declined revision is quarantined' 1 "$(records "$real/c1.ndjson")"
	check 'the quarantined state is the older revision' 100 "$(jq -s -r '.[0].row.rev' "$real/c1.ndjson")"
	# A revision this sender cannot number still folds: read as text and kept
	# verbatim, where a strict BIGINT cast failed the whole batch at SQL level —
	# a failure no dead letter can reach, i.e. a permanently wedged spool.
	out=$(send_local '{"source":"vibe_unified","session_id":"s9","id":"e1","rev":"v3","payload":{"t":"x"}}' "$real/c3.ndjson")
	has 'an unparsable revision does not fail the batch' "$out" 'staged=1 added=1'
	check 'an unparsable revision is kept verbatim' 'v3' \
		"$("$duckdb_bin" -json -c "ATTACH '$real/wh.db' AS mdw (READ_ONLY); SELECT rev FROM mdw.harness.entry WHERE session_id='s9';" | jq -r '.[0].rev')"
	# A re-read at another line is the same row, not changed content: the fields
	# that move with the file (line_no, session_file, store) are out of the hash.
	row3='{"source":"vibe_unified","session_id":"s3","id":"e3","rev":1,"payload":{"t":"c"}}'
	out=$(send_local "$row3
$row3" "$real/c2.ndjson")
	has 'an identical repeat inside one batch lands once' "$out" 'harness.entry staged=2 added=1 same=0'
	check 'an identical repeat is not quarantined' 0 "$(records "$real/c2.ndjson")"

	# A row landed before the row_hash column existed carries NULL, which the
	# change check reads as unknown — so a revision of it could never be noticed.
	# --backfill-hash fills those once, and the agreement that matters is that the
	# identical batch afterwards reports NO change: it proves the insert's hash and
	# the backfill's hash are the same value.
	row5='{"source":"vibe_unified","session_id":"s5","id":"e5","rev":"7","payload":{"t":"legacy"}}'
	out=$(send_local "$row5" "$real/c5.ndjson")
	has 'a row lands with a hash' "$out" 'harness.entry staged=1 added=1'
	backfill_local() {
		env -i PATH="$real/bin:$PATH" HOME="$tmp/nohome" LOCALDB="$real/wh.db" \
			MANAGED_FOLD_SPOOL="$real/no-such-spool.ndjson" \
			DUCKDB_BIN="$duckdb_bin" motherduck_token=stub \
			node "$SCRIPT" --backfill-hash "$@" 2>&1
	}
	unknown_s5() {
		"$duckdb_bin" -json -c "ATTACH '$real/wh.db' AS mdw (READ_ONLY); SELECT count(*) AS n FROM mdw.harness.entry WHERE session_id = 's5' AND row_hash IS NULL;" | jq -r '.[0].n'
	}
	# Make it look like a pre-column row: the column exists, the value does not.
	"$duckdb_bin" -c "ATTACH '$real/wh.db' AS mdw; UPDATE mdw.harness.entry SET row_hash = NULL WHERE session_id = 's5';" >/dev/null
	check 'a legacy row reads as unknown' 1 "$(unknown_s5)"
	out=$(backfill_local --dry)
	has 'a dry backfill counts the unknown rows' "$out" 'harness_entry null=1 remaining=1'
	has 'a dry backfill says it wrote nothing' "$out" 'dry run, nothing written'
	check 'a dry backfill leaves the row alone' 1 "$(unknown_s5)"
	out=$(backfill_local)
	has 'the backfill fills the unknown row' "$out" 'harness_entry null=1 remaining=0'
	check 'no row is left unknown' 0 "$(unknown_s5)"
	out=$(backfill_local)
	has 'a second backfill finds nothing to do' "$out" 'harness_entry null=0 remaining=0'
	out=$(send_local "$row5" "$real/c6.ndjson")
	has 'a backfilled row is not changed content' "$out" 'same=1 changed=0'
else
	printf 'skip the real-engine leg (no duckdb on PATH to run it)\n'
fi

if [ "$fails" -gt 0 ]; then
	printf '%s fold-send test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all fold-send tests passed\n'

