#!/bin/sh
# The OpenCode reader tests (docs/d167, d148, d221): both database lineages, the
# per-source report, the root resolution OpenCode itself applies and the skip
# gate for a file that is not one of its databases. Fixtures only — a host needs
# no OpenCode install, just node's node:sqlite — so this file builds each
# database the way its migration leaves it and asserts what the reader makes of
# it.
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"
set -e
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$UNIT/harness-warehouse-sync.sh"
READER="$UNIT/harness-read.mjs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# A mise shim resolves its tool from $HOME, and every case below hands the sync
# script a throwaway HOME: the shim answers `command -v`, then dies there, and
# `set -e` ends this file before its first assertion prints (docs/architecture.md
# records the same trap for its `go version` probe). Stage the binaries the repo
# pins — node through node-run.sh (d138), jq through dev-tools.sh's pin table
# (d139), which acquires nothing under profile `none` — and lead PATH with them,
# so the cases keep their clean environment and still reach both.
repo="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
ln -sf "$("$repo/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)" "$tmp/tools/node"
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
PATH="$tmp/tools:$PATH"
export PATH
NODE_BIN="$(command -v node)"
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -q "$3"; then ok "$1"; else bad "$1 (missing [$3] in [$2])"; fi; }
lacks() { if printf '%s' "$2" | grep -q "$3"; then bad "$1 (unexpected [$3])"; else ok "$1"; fi; }

# The v1 lineage: `session`, `message` and `part` — the canonical V1 tables the
# v1→v2 migration leaves in place (docs/d167).
build_v1() { # $1 = db file
	"$NODE_BIN" - "$1" <<'JSEOF'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec(`
CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT,
  directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER,
  summary_diffs TEXT, metadata TEXT, revert TEXT, permission TEXT, model TEXT);
CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
  time_updated INTEGER, data TEXT);
CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
  time_created INTEGER, time_updated INTEGER, data TEXT);
`);
db.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
	"ses_v1", "p1", "parent-1", "slug", "/proj", "V1 session", "1.19.6",
	1767225600000, 1767225609000, "[]", '{"origin":"fixture"}', null, "[]",
	'{"id":"m1","providerID":"openai"}');
db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run(
	"msg_1", "ses_v1", 1767225601000, 1767225601000, '{"role":"user"}');
db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run(
	"msg_2", "ses_v1", 1767225602000, 1767225603000,
	'{"role":"assistant","parentID":"msg_1","modelID":"m1"}');
db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
	"prt_a", "msg_1", "ses_v1", 1767225601000, 1767225601000,
	'{"type":"text","text":"hi"}');
db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
	"prt_b", "msg_2", "ses_v1", 1767225602000, 1767225602000,
	'{"type":"text","text":"yo"}');
db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
	"prt_c", "msg_2", "ses_v1", 1767225602500, 1767225602500, "not json");
db.close();
JSEOF
}

# The v2 lineage: `session_v2`, `session_message` with its `seq` order column
# and `session_part` keyed on (message_id, ordinal) (docs/d167, d148).
build_v2() { # $1 = db file
	"$NODE_BIN" - "$1" <<'JSEOF'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec(`
CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT,
  directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER,
  summary_diffs TEXT, metadata TEXT, revert TEXT, permission TEXT, model TEXT);
CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT,
  seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT,
  call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT,
  PRIMARY KEY(message_id, ordinal));
`);
db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
	"ses_v2", "p2", null, "slug2", "/proj2", "V2 session", "2.2.6",
	1767225700000, 1767225709000, null, '{"origin":"fixture"}', null, null,
	'{"id":"m2","providerID":"zen"}');
db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)").run(
	"msg_a", "ses_v2", "user", 0, 1767225701000, 1767225701000,
	'{"id":"msg_a","type":"user","text":"hello"}');
db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)").run(
	"msg_b", "ses_v2", "assistant", 1, 1767225702000, 1767225703000,
	'{"id":"msg_b","type":"assistant","content":[]}');
db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)").run(
	"msg_b", "ses_v2", 0, "text", null, 1767225702000, 1767225702000,
	'{"type":"text","text":"world"}');
db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)").run(
	"msg_b", "ses_v2", 1, "tool", "call_1", 1767225702500, 1767225702500,
	'{"type":"tool","tool":"bash"}');
db.close();
JSEOF
}

mkdir -p "$tmp/oc"
build_v1 "$tmp/oc/v1.db"
build_v2 "$tmp/oc/v2.db"

# 1 - the v1 lineage: tagged opencode_v1, session columns promoted, one entry
# per message row (store=message, seq from the harness's own order) and one per
# part row (store=part, parent_id naming its message), payloads parsed.
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/v1.db" --dry 2>/dev/null)
has 'the v1 lineage is reported as opencode_v1' "$out" 'source=opencode_v1 sessions=1 entries=5'
has 'the v2 source stays zero for a v1 database' "$out" 'source=opencode_v2 sessions=0 entries=0'
rows=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/v1.db" --print-rows 2>/dev/null)
has 'the v1 session row is source-tagged' "$rows" '"source":"opencode_v1","kind":"session"'
has 'the v1 session promotes its columns' "$rows" '"session_id":"ses_v1","parent_session":"parent-1","cwd":"/proj","started_at":"2026-01-01T00:00:00.000Z"'
has 'the v1 session carries its rev' "$rows" '"rev":1767225609000'
has 'the v1 session payload parses its json columns' "$rows" '"metadata":{"origin":"fixture"}'
has 'a v1 message row lands with its data payload' "$rows" '"id":"msg_1","seq":0,"type":"user"'
has 'a v1 message keeps its role as type' "$rows" '"id":"msg_2","seq":1,"type":"assistant"'
has 'a v1 part row points at its message' "$rows" '"id":"prt_a","parent_id":"msg_1","seq":0,"type":"text"'
has 'a v1 part keeps its data payload' "$rows" '"payload":{"type":"text","text":"hi"}'
has 'unparseable part data stays raw text' "$rows" '"id":"prt_c","parent_id":"msg_2","seq":1,"type":null'
lacks 'a v1 database is never tagged opencode_v2' "$rows" '"source":"opencode_v2"'

# 2 - the v2 lineage: tagged opencode_v2, seq from session_message, parts keyed
# by message id and ordinal.
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/v2.db" --dry 2>/dev/null)
has 'the v2 lineage is reported as opencode_v2' "$out" 'source=opencode_v2 sessions=1 entries=4'
has 'the v1 source stays zero for a v2 database' "$out" 'source=opencode_v1 sessions=0 entries=0'
rows=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/v2.db" --print-rows 2>/dev/null)
has 'the v2 session row is source-tagged' "$rows" '"source":"opencode_v2","kind":"session"'
has 'the v2 session promotes its columns' "$rows" '"session_id":"ses_v2","parent_session":null,"cwd":"/proj2","started_at":"2026-01-01T00:01:40.000Z"'
has 'a v2 message lands with its seq and type' "$rows" '"id":"msg_a","seq":0,"type":"user"'
has 'a v2 message payload is its data column' "$rows" '"payload":{"id":"msg_a","type":"user","text":"hello"}'
has 'a v2 part is keyed message#ordinal' "$rows" '"id":"msg_b#0","parent_id":"msg_b","seq":0,"type":"text"'
has 'a v2 part carries its store family' "$rows" '"store":"part"'
has 'the second v2 part keeps its ordinal' "$rows" '"id":"msg_b#1","parent_id":"msg_b","seq":1,"type":"tool"'
lacks 'a v2 database is never tagged opencode_v1' "$rows" '"source":"opencode_v1"'

# 3 - a re-read produces the same rows: no loss, no doubling.
again=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/v2.db" --print-rows 2>/dev/null)
check 'a re-read of the v2 database is byte-identical' "$rows" "$again"

# 4 - OpenCode is report-only: the reader's removable list never names it (the
# database is the harness's own authoritative state, like the unified vibe store).
rm -rf "$tmp/out" "$tmp/oc/v1.db-wal" "$tmp/oc/v1.db-shm" "$tmp/oc/v2.db-wal" "$tmp/oc/v2.db-shm"
env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	"$NODE_BIN" "$READER" --opencode-db "$tmp/oc/v2.db" --out "$tmp/out" >/dev/null 2>&1
check 'the opencode database is never a --rm candidate' "" "$(cat "$tmp/out/removable")"

# 5 - root resolution is OpenCode's own: the data dir under XDG_DATA_HOME (else
# the home default), OPENCODE_DB resolved against it, the channel filename, and
# the explicit flag winning over all of them (docs/d148, d167).
mkdir -p "$tmp/home" "$tmp/xdg/opencode"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	"$NODE_BIN" "$READER" --print-roots)
has 'the database defaults under the home data dir' "$out" "opencode_db=$tmp/home/.local/share/opencode/opencode.db"
has 'an absent database reports itself absent' "$out" "opencode_present=0"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	XDG_DATA_HOME="$tmp/xdg" OPENCODE_DB="custom.db" "$NODE_BIN" "$READER" --print-roots)
has 'OPENCODE_DB resolves against the data dir' "$out" "opencode_db=$tmp/xdg/opencode/custom.db"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	XDG_DATA_HOME="$tmp/xdg" OPENCODE_CHANNEL="1.19" "$NODE_BIN" "$READER" --print-roots)
has 'a non-release channel selects the suffixed database' "$out" "opencode_db=$tmp/xdg/opencode/opencode-1.19.db"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	XDG_DATA_HOME="$tmp/xdg" OPENCODE_CHANNEL="1.19" OPENCODE_DISABLE_CHANNEL_DB=1 \
	"$NODE_BIN" "$READER" --print-roots)
has 'disabling channel databases selects opencode.db' "$out" "opencode_db=$tmp/xdg/opencode/opencode.db"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	OPENCODE_DB="from-env.db" "$NODE_BIN" "$READER" --opencode-db "$tmp/oc/v1.db" --print-roots)
has 'the flag outranks OPENCODE_DB' "$out" "opencode_db=$tmp/oc/v1.db"
has 'an existing database reports itself present' "$out" "opencode_present=1"

# The default path is where the sweep finds a database the operator never named.
mkdir -p "$tmp/home/.local/share/opencode"
cp "$tmp/oc/v1.db" "$tmp/home/.local/share/opencode/opencode.db"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/home" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" --dry 2>/dev/null)
has 'the sweep reads the default database with no flag' "$out" 'source=opencode_v1 sessions=1 entries=5'
rm -f "$tmp/home/.local/share/opencode/opencode.db"

# 6 - a SQLite file that is neither lineage is skipped and reported, never
# guessed (docs/d221).
"$NODE_BIN" - "$tmp/oc/other.db" <<'JSEOF'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec("CREATE TABLE unrelated(id TEXT PRIMARY KEY); INSERT INTO unrelated VALUES ('x');");
db.close();
JSEOF
out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	"$NODE_BIN" "$READER" --opencode-db "$tmp/oc/other.db" --dry 2>/dev/null)
has 'a foreign sqlite file contributes no rows' "$out" '"opencode_v1":{"sessions":0,"entries":0}'
has 'a foreign sqlite file is reported as skipped' "$out" '"reason":"not an OpenCode database'
skip=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--opencode-db "$tmp/oc/other.db" --dry 2>&1 >/dev/null || true)
has 'the sweep names the skipped database on stderr' "$skip" 'not an OpenCode database'

# 7 - the database is snapshotted through SQLite's backup API, so rows still in
# the WAL (the harness may be writing, docs/d148) are seen, never missed.
wal="$tmp/oc/wal.db"
ready="$tmp/oc/wal.ready"
"$NODE_BIN" - "$wal" "$ready" <<'JSEOF' &
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);");
db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);");
db.exec("CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);");
db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("ses_wal", "/w", 1767225800000, 1767225800000);
db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("msg_w", "ses_wal", 1767225801000, 1767225801000, '{"role":"user"}');
fs.writeFileSync(process.argv[3], "ready");
setTimeout(() => {}, 60000);
JSEOF
wal_pid=$!
i=0
while [ "$i" -lt 50 ] && [ ! -f "$ready" ]; do
	i=$((i + 1))
	sleep 0.1
done
if [ -f "$ready" ]; then
	out=$(env -i PATH="$PATH" HARNESS_READ_NODE="$NODE_BIN" HOME="$tmp/nohome" \
		"$NODE_BIN" "$READER" --opencode-db "$wal" --dry 2>/dev/null)
	has 'an uncheckpointed WAL row is read' "$out" '"opencode_v1":{"sessions":1,"entries":1}'
else
	bad 'wal writer did not start'
fi
kill "$wal_pid" 2>/dev/null || true
wait "$wal_pid" 2>/dev/null || true

if [ "$fails" -ne 0 ]; then
	printf '%s test(s) failed\n' "$fails"
	exit 1
fi
printf 'all OpenCode reader tests passed\n'
