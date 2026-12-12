#!/bin/bash
# agent-warehouse-spool-send — the spool collector: spool -> MotherDuck, streamed.
#
# WHY its own tool, not a sync flag (d180/d181): generating spool rows (a session
# sweep over the filesystem, from the daemon's route or a host walk) and folding the
# spool into the warehouse are two jobs with different inputs, triggers and failure
# modes. One script with modal flags had to hold both, and its read path fed the
# whole spool to read_json.
#
# WHY streaming: a pending spool can be hundreds of MiB, and a single read_json over
# it holds it in the engine and in a temp file. This reads a bounded batch, applies
# it, and advances, so memory is the batch, not the spool. The insert is idempotent,
# so an interrupted run re-reads from the start and no row is doubled.
#
# WHY rotate first: the daemon keeps appending. Moving the live tail aside freezes
# what this run consumes, and a concurrent append lands in a fresh file. The frozen
# file is deleted only after it is fully consumed and acked.
#
# WHY every schema lives here (docs/d221): this is the only code that writes to
# MotherDuck (docs/d217), so the sync's --direct leg hands it rows instead of
# carrying a second copy of the DDL, and a harness reader owns no uploader. A
# foreign source's row -- whose promoted shape the sender cannot know -- lands in
# the mdw.harness envelope with its object verbatim; d167's per-source tables are
# defined over those rows when the reader lands.
#
# Usage: agent-warehouse-spool-send.sh [--spool FILE] [--db NAME] [--batch-rows N]
#                                      [--keep] [--dry] [--print-rows] [--managed]
# Env: motherduck_token · AGENT_WAREHOUSE_DB (default agent)
#      AGENT_WAREHOUSE_SPOOL (default XDG data dir/agent-warehouse/spool.ndjson)
#      AGENT_WAREHOUSE_MANAGED_SPOOL (the --managed default, beside it)
#      AGENT_WAREHOUSE_BATCH_ROWS (default 5000)
#      AGENT_WAREHOUSE_BATCH_BYTES (default 32 MiB; a row cap alone is no bound
#      when one row can carry a whole message content array)
#      AGENT_WAREHOUSE_DEADLOG (default <spool>.dead.ndjson)
#      AGENT_WAREHOUSE_DLQ_CONTEXT (default 3 lines before and after a bad line)
# Needs: duckdb (the host's binary, d287), jq.
set -euo pipefail
umask 077

# One lock for every sender of a spool: the daemon's self-send, an operator's
# run and the sync's direct leg all contend on the same <spool>.lock. A second
# sender exits 75 (EX_TEMPFAIL) rather than racing the first. The Java port
# replaces this block; it is deliberately not a shared shell library.
lock_dir=""
tmp=""
# shellcheck disable=SC2329  # invoked through the EXIT trap
cleanup() {
	[ -z "$lock_dir" ] || rm -rf "$lock_dir"
	[ -z "$tmp" ] || rm -rf "$tmp"
}

trap cleanup EXIT
acquire_lock() { # $1 = spool path
	local path=$1 dir="$1.lock.d" pid=""
	# A mode that never touched this spool (--backfill-hash) may be the first to
	# need the lock, so its directory is created here rather than assumed.
	mkdir -p "$(dirname -- "$path")" || true
	if command -v flock >/dev/null 2>&1; then
		exec 9>"$path.lock"
		if ! flock -n 9; then
			echo "agent-warehouse-spool-send: another sender holds $path.lock" >&2
			exit 75
		fi
		return 0
	fi
	if mkdir "$dir" 2>/dev/null; then
		printf '%s\n' "$@" >"$dir/pid"
		lock_dir="$dir"
		return 0
	fi
	# The substitution answers absence itself (it is already tolerant), so a
	# `-f` test in front of it can only add a window (docs/d228).
	pid=$(cat "$dir/pid" 2>/dev/null || true)
	if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
		echo "agent-warehouse-spool-send: another sender (pid $pid) holds $dir" >&2
		exit 75
	fi
	# A killed fallback lock has no kernel owner; its pid is gone.
	rm -rf "$dir"
	if mkdir "$dir" 2>/dev/null; then
		printf '%s\n' "$@" >"$dir/pid"
		lock_dir="$dir"
		return 0
	fi
	echo "agent-warehouse-spool-send: another sender holds $dir" >&2
	exit 75
}

usage() {
	cat >&2 <<'EOF'
usage: agent-warehouse-spool-send.sh [--spool FILE] [--db NAME] [--batch-rows N]
                                     [--keep] [--dry] [--print-rows] [--managed]
  --spool FILE       spool to consume (default AGENT_WAREHOUSE_SPOOL)
  --db NAME          target MotherDuck database (default AGENT_WAREHOUSE_DB, else agent)
  --batch-rows N     rows per apply batch (default 5000)
  --managed          consume managed records (docs/d291): the default spool is
                     AGENT_WAREHOUSE_MANAGED_SPOOL, and atuin rows land in
                     mdw.atuin.history. Without --spool this is the managed log.
  --deadlog FILE     dead-letter queue for an unfixable line (default
                     <spool>.dead.ndjson)
  --changedlog FILE  rows the warehouse declined because the key was taken by
                     different content (default <spool>.changed.ndjson)
  --keep             do not delete a spool file after folding it
  --dry              normalise and count, write and delete nothing (no token)
  --print-rows       print the normalised rows, write and delete nothing (no token)
  --backfill-hash    fill row_hash on rows landed before the column existed (one
                     narrow upsert on NULL rows, once; use --dry to see the count)
  a row's source decides its target: absent or "pi" -> mdw.pi, atuin ->
  mdw.atuin, anything else -> mdw.harness (docs/d221/d291)
env: motherduck_token · AGENT_WAREHOUSE_DB · AGENT_WAREHOUSE_SPOOL
     AGENT_WAREHOUSE_MANAGED_SPOOL · AGENT_WAREHOUSE_BATCH_ROWS
     AGENT_WAREHOUSE_BATCH_BYTES · AGENT_WAREHOUSE_DEADLOG
     AGENT_WAREHOUSE_DLQ_CONTEXT · AGENT_WAREHOUSE_CHANGEDLOG
notes: --backfill-hash takes the shared <spool>.lock and never rotates a spool;
       run it with the daemon's self-fold off, then check `remaining=0`
EOF
}

env_or() { # $1 = var name, $2 = default
	local v
	v=$(printenv "$1" 2>/dev/null || true)
	if [ -n "$v" ]; then printf '%s' "$v"; else printf '%s' "$2"; fi
}

env_int() { # $1 = var name, $2 = default
	local v
	v=$(env_or "$1" "")
	if [ -z "$v" ]; then
		printf '%s' "$2"
		return 0
	fi
	case "$v" in
	*[!0-9]*)
		echo "agent-warehouse-spool-send: $1=$v is not an integer; using $2" >&2
		printf '%s' "$2"
		;;
	*) printf '%s' "$v" ;;
	esac
}

SPOOL=""
DB=""
BATCH_ROWS=""
DEADLOG=""
CHANGEDLOG=""
KEEP=0
DRY=0
PRINT_ROWS=0
BACKFILL_HASH=0
MANAGED=0
while [ $# -gt 0 ]; do
	case "$1" in
	--spool | --db | --batch-rows | --deadlog | --changedlog)
		[ $# -ge 2 ] || { echo "flag needs a value: $1" >&2; exit 64; }
		case "$1" in
		--spool) SPOOL="$2" ;;
		--db) DB="$2" ;;
		--batch-rows) BATCH_ROWS="$2" ;;
		--deadlog) DEADLOG="$2" ;;
		--changedlog) CHANGEDLOG="$2" ;;
		esac
		shift 2
		;;
	--keep) KEEP=1; shift ;;
	--dry) DRY=1; shift ;;
	--print-rows) PRINT_ROWS=1; shift ;;
	--backfill-hash) BACKFILL_HASH=1; shift ;;
	--managed) MANAGED=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) echo "unknown flag: $1" >&2; usage; exit 64 ;;
	esac
done

default_spool=$(env_or XDG_DATA_HOME "$HOME/.local/share")/agent-warehouse/spool.ndjson
spool=$(env_or AGENT_WAREHOUSE_SPOOL "")
[ -n "$SPOOL" ] && spool="$SPOOL"
[ -n "$spool" ] || spool="$default_spool"
if [ "$MANAGED" = 1 ] && [ -z "$SPOOL" ]; then
	spool=$(env_or AGENT_WAREHOUSE_MANAGED_SPOOL "")
	[ -n "$spool" ] || spool="$(dirname "$default_spool")/managed.ndjson"
fi
warehouse=$(env_or AGENT_WAREHOUSE_DB agent)
[ -n "$DB" ] && warehouse="$DB"
batch_rows=$(env_int AGENT_WAREHOUSE_BATCH_ROWS 5000)
[ -n "$BATCH_ROWS" ] && batch_rows="$BATCH_ROWS"
batch_bytes_max=$(env_int AGENT_WAREHOUSE_BATCH_BYTES 33554432)
dlq_context=$(env_int AGENT_WAREHOUSE_DLQ_CONTEXT 3)
deadlog="$DEADLOG"
[ -n "$deadlog" ] || deadlog=$(env_or AGENT_WAREHOUSE_DEADLOG "")
[ -n "$deadlog" ] || deadlog="$spool.dead.ndjson"
# A row the archive declined for a reason worth keeping keeps it here. The same
# rule as the dead-letter queue: beside the spool, never consumed automatically.
changedlog="$CHANGEDLOG"
[ -n "$changedlog" ] || changedlog=$(env_or AGENT_WAREHOUSE_CHANGEDLOG "")
[ -n "$changedlog" ] || changedlog="$spool.changed.ndjson"

case "$warehouse" in
"" | *[!A-Za-z0-9_]*)
	echo "agent-warehouse-spool-send: --db/AGENT_WAREHOUSE_DB must be a simple database name" >&2
	exit 64
	;;
esac

# A report or dry run must not rotate or delete anything.
side_effects=1
[ "$DRY" = 1 ] && side_effects=0
[ "$PRINT_ROWS" = 1 ] && side_effects=0

# The lock covers rotation, folding and deletion. Every sender of this spool
# takes it, so a second run cannot read a tail the first is deleting.
if [ "$side_effects" = 1 ]; then
	acquire_lock "$spool"
fi
# Freeze the live tail under the lock, so what this run consumes cannot race a
# concurrent daemon append. A backfill reads no spool, so it must not rotate one.
if [ "$side_effects" = 1 ] && [ "$BACKFILL_HASH" = 0 ]; then
	# The move's own ENOENT is the answer: the daemon may have rotated the tail
	# already, and freezing a tail that is gone is freezing nothing (docs/d228).
	mv "$spool" "$spool.rm.$$" 2>/dev/null || :
fi
# A side-effect run consumes only the frozen tails. The live path may be
# recreated by the daemon during this run; including it here used to read it and
# then rm the file, deleting rows appended between the last read and the rm. A
# report run has no deletion, so it may read the live path as well.
if [ "$side_effects" = 1 ]; then
	candidates=$(printf '%s\n' "$spool".rm.*)
else
	candidates=$(printf '%s\n' "$spool" "$spool".rm.*)
fi

tmp=$(mktemp -d)
pi_s="$tmp/pi_session.ndjson"
pi_e="$tmp/pi_entry.ndjson"
h_s="$tmp/harness_session.ndjson"
h_e="$tmp/harness_entry.ndjson"
atuin_s="$tmp/atuin_history.ndjson"
: >"$pi_s"
: >"$pi_e"
: >"$h_s"
: >"$h_e"
: >"$atuin_s"

# One spool line -> [schema, kind, canonical row]. The route is generic, so a row
# need not be in the warehouse shape: a session header stays a session row, an
# already-canonical row passes through, anything else becomes an entry with the
# original object kept verbatim as payload (docs/d167's no-shredding).
#
# A session row is explicit (kind, or pi's header type) for every source, because
# only the producer knows what it sent. pi adds one inferred shape: the canonical
# session row the sweep emits, recognised by its pi session COLUMNS rather than by
# "no entry id" -- a vibe legacy tool row carries a session_id, no message_id and
# no payload, and field absence alone would file it as a header.
#
# An unidentified row is keyed by the content hash of its line, never by the
# spool file and line. The fold renames the tail to <spool>.rm.<pid>, so the
# basename carries a new pid after every restart, and a direct fold concatenates
# rows into a differently named temp file; a file/line key therefore minted a
# new primary key and the warehouse stored a duplicate on every run. A clash
# here is a silent drop (ON CONFLICT DO NOTHING), so the hash must cover the
# whole row.
line_hash() { # $1 = line
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s' "$1" | sha256sum | awk '{print $1}'
	else
		# cksum is POSIX; its CRC and length are a weaker but still stable
		# identity for a row that carries no id of its own.
		printf '%s' "$1" | cksum | awk '{print $1 "-" $2}'
	fi
}

normalise() { # $1 = line, $2 = line number, $3 = content hash
	printf '%s' "$1" | jq -r --argjson n "$2" --arg hash "$3" '
    def said_session: (.kind == "session") or (.type == "session");
    def pi_session:
      said_session
      or ((.session_id != null) and (.id == null) and (.payload == null)
          and ((.session_file != null) or (.store != null) or (.version != null)
               or (.parent_session != null) or (.started_at != null)));
    # A producer that already named the source object in payload keeps it: the
    # reader knows where the object begins, while a normaliser that only sees the
    # row would land the whole envelope as the payload and bury the object one
    # level deeper (docs/d221).
    def body: (.payload // .);
    (.source // "pi") as $src
    | if $src == "pi" then
        if pi_session then
          ["pi", "session", {session_file:(.session_file // "spool"), store:(.store // "spool"), session_id:(.session_id // .id), cwd:(.cwd // null), version:(.version // null), parent_session:(.parent_session // null), started_at:(.started_at // .timestamp // null)}]
        elif (.id != null and .payload != null) then
          ["pi", "entry", .]
        else
          ["pi", "entry", {session_id:(.session_id // ""), session_file:(.session_file // "spool"), store:(.store // "spool"), line_no:(.line_no // $n), id:(.id // ("spool-" + $hash)), parent_id:(.parent_id // null), type:(.type // null), ts:(.ts // .timestamp // null), payload:.}]
        end
      elif $src == "atuin" and (.kind // "") == "history" then
        ["atuin", "history", (body + {payload: body})]
      elif said_session then
        ["harness", "session", {source:$src, session_id:(.session_id // .id // ("spool-" + $hash)), parent_session:(.parent_session // null), cwd:(.cwd // null), started_at:(.started_at // .ts // .timestamp // null), rev:(.rev // .revision // null), payload:body}]
      else
        ["harness", "entry", {source:$src, session_id:(.session_id // ""), id:(.id // .message_id // ("spool-" + $hash)), parent_id:(.parent_id // null), seq:(.seq // .line_no // $n), type:(.type // .kind // null), ts:(.ts // .timestamp // null), store:(.store // "spool"), rev:(.rev // .revision // null), payload:body}]
      end
    | .[0], .[1], (.[2] | tojson)'
}

token=$(env_or motherduck_token "")
[ -n "$token" ] || token=$(env_or MOTHERDUCK_TOKEN "")
# The credential travels in the environment, never in argv and never in the SQL
# text: argv is world-readable in /proc, and a SET literal also lands in a
# query log. The MotherDuck extension reads motherduck_token itself.
if [ -n "$token" ]; then
	export motherduck_token="$token"
	export MOTHERDUCK_TOKEN="$token"
fi

ensure_db() { # DuckDB has no CREATE DATABASE; connecting is the create route.
	local out
	out=$(duckdb "md:$warehouse" -c 'SELECT 1;' 2>&1) && return 0
	printf '%s\n' "$out" >&2
	return 1
}

# The client is the host's duckdb; MotherDuck's extension owns compatibility
# now that it accepts 2.0.1+ (d287). This is every uploader's only path.
ensure_done=0
prepare_warehouse() {
	if [ -z "$token" ]; then
		echo 'agent-warehouse-spool-send: set motherduck_token (MotherDuck access token; see README)' >&2
		exit 1
	fi
	ensure_db || { echo 'agent-warehouse-spool-send: cannot reach the warehouse' >&2; exit 1; }
	ensure_done=1
}

# The archive's shape: every writer starts from this, so a later column is added
# in one place. ADD COLUMN IF NOT EXISTS spares an existing archive a migration,
# and a row landed before the column existed carries a NULL row_hash, which the
# change check reads as unknown, never as differing (--backfill-hash repairs
# those once; see below).
schema_sql="INSTALL motherduck; LOAD motherduck;
ATTACH 'md:$warehouse' AS mdw;
CREATE SCHEMA IF NOT EXISTS mdw.pi;
CREATE TABLE IF NOT EXISTS mdw.pi.session(
  session_id VARCHAR PRIMARY KEY, session_file VARCHAR, cwd VARCHAR,
  version INTEGER, parent_session VARCHAR, started_at TIMESTAMP, store VARCHAR);
CREATE TABLE IF NOT EXISTS mdw.pi.entry(
  session_id VARCHAR, session_file VARCHAR, id VARCHAR, parent_id VARCHAR,
  type VARCHAR, ts TIMESTAMP, line_no BIGINT, store VARCHAR, payload JSON,
  PRIMARY KEY (session_id, id));
CREATE SCHEMA IF NOT EXISTS mdw.harness;
CREATE TABLE IF NOT EXISTS mdw.harness.session(
  source VARCHAR, session_id VARCHAR, parent_session VARCHAR, cwd VARCHAR,
  started_at TIMESTAMP, payload JSON, PRIMARY KEY (source, session_id));
CREATE TABLE IF NOT EXISTS mdw.harness.entry(
  source VARCHAR, session_id VARCHAR, id VARCHAR, parent_id VARCHAR, seq BIGINT,
  type VARCHAR, ts TIMESTAMP, store VARCHAR, payload JSON,
  PRIMARY KEY (source, session_id, id));
CREATE SCHEMA IF NOT EXISTS mdw.atuin;
CREATE TABLE IF NOT EXISTS mdw.atuin.history(
  id VARCHAR PRIMARY KEY, timestamp TIMESTAMP, duration DOUBLE, exit BIGINT,
  command VARCHAR, cwd VARCHAR, session VARCHAR, hostname VARCHAR,
  deleted_at TIMESTAMP, author VARCHAR, intent VARCHAR, shell VARCHAR,
  author_kind BIGINT, payload JSON, row_hash VARCHAR);
-- Columns a later sender adds.
ALTER TABLE mdw.pi.session ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.pi.entry ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.harness.session ADD COLUMN IF NOT EXISTS rev VARCHAR;
ALTER TABLE mdw.harness.session ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.harness.entry ADD COLUMN IF NOT EXISTS rev VARCHAR;
ALTER TABLE mdw.harness.entry ADD COLUMN IF NOT EXISTS row_hash VARCHAR;
ALTER TABLE mdw.atuin.history ADD COLUMN IF NOT EXISTS payload JSON;
ALTER TABLE mdw.atuin.history ADD COLUMN IF NOT EXISTS row_hash VARCHAR;"

# A row landed before the row_hash column existed carries NULL, which the change
# check reads as unknown rather than as differing — so a revision of it can never
# be noticed. This mode fills those hashes once, with the expression the insert
# itself uses, over the STORED columns (a spool timestamp is text and lands as a
# TIMESTAMP, so a hash over the text would never match). It touches only rows
# whose hash is NULL, so every hashed row keeps its version and the cost is one
# version per repaired row, once. It takes the same shared lock as every writer,
# because a concurrent fold's CREATE TABLE IF NOT EXISTS would otherwise race the
# update, and it never rotates the spool.
if [ "$BACKFILL_HASH" = 1 ]; then
	prepare_warehouse
	# One count per table before and one after: the difference is what this run
	# repaired, and `left` has to be zero.
	sql="$schema_sql
CREATE TEMP TABLE nulls_before AS SELECT
  (SELECT count(*) FROM mdw.pi.session WHERE row_hash IS NULL) AS pi_session,
  (SELECT count(*) FROM mdw.pi.entry WHERE row_hash IS NULL) AS pi_entry,
  (SELECT count(*) FROM mdw.harness.session WHERE row_hash IS NULL) AS harness_session,
  (SELECT count(*) FROM mdw.harness.entry WHERE row_hash IS NULL) AS harness_entry;
"
	if [ "$DRY" = 0 ]; then
		sql="$sql
UPDATE mdw.pi.session SET row_hash = md5(CAST(to_json({session_id: session_id, cwd: cwd, version: version, parent_session: parent_session, started_at: started_at}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.pi.entry SET row_hash = md5(CAST(to_json({session_id: session_id, id: id, parent_id: parent_id, type: type, ts: ts, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.harness.session SET row_hash = md5(CAST(to_json({source: source, session_id: session_id, parent_session: parent_session, cwd: cwd, started_at: started_at, rev: rev, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
UPDATE mdw.harness.entry SET row_hash = md5(CAST(to_json({source: source, session_id: session_id, id: id, parent_id: parent_id, type: type, ts: ts, rev: rev, payload: payload}) AS VARCHAR)) WHERE row_hash IS NULL;
"
	fi
	sql="$sql
SELECT
       (SELECT pi_session FROM nulls_before) AS pi_session_before,
       (SELECT pi_entry FROM nulls_before) AS pi_entry_before,
       (SELECT harness_session FROM nulls_before) AS harness_session_before,
       (SELECT harness_entry FROM nulls_before) AS harness_entry_before,
       (SELECT count(*) FROM mdw.pi.session WHERE row_hash IS NULL) AS pi_session_left,
       (SELECT count(*) FROM mdw.pi.entry WHERE row_hash IS NULL) AS pi_entry_left,
       (SELECT count(*) FROM mdw.harness.session WHERE row_hash IS NULL) AS harness_session_left,
       (SELECT count(*) FROM mdw.harness.entry WHERE row_hash IS NULL) AS harness_entry_left;"
	result=$(duckdb -json -c "$sql") || exit 1
	printf '%s' "$result" | jq -r '.[0] as $r
		| "pi_session","pi_entry","harness_session","harness_entry"
		| "agent-warehouse-spool-send: backfill \(.) null=\($r[. + "_before"]) remaining=\($r[. + "_left"])"' >&2
	if [ "$DRY" = 1 ]; then
		printf 'agent-warehouse-spool-send: dry run, nothing written\n' >&2
	fi
	exit 0
fi

# The batch apply, over whichever of the four stagings this run filled.
#
# WHY every write is accounted for (the append audit): ON CONFLICT DO NOTHING is
# silent by construction — it cannot tell "this exact row is already here" from
# "this key is taken by different content", and the second case is a lost
# update. So the batch measures what the archive GAINED from the target's own
# row count instead of trusting the staged count, and the difference between the
# two is how many rows the batch declined. A row it declined while the stored
# content differs is written beside the spool (quarantine_changed) rather than
# dropped, because that copy is then the only one.
#
# WHY the snapshot comes before the inserts: `same`, `changed` and the changed
# rows all describe the state a row collided WITH. Measured after the insert,
# every staged row's key exists by definition, so this batch's own writes would
# read as pre-existing and blind the check.
#
# WHY row_hash covers only the semantic columns: session_file, store, line_no and
# seq are locations (seq falls back to the line number when a producer sends
# none), and the same entry re-read from a sandbox path or at another
# line would otherwise look like changed content on every run — the shape d203
# already names as the reason a value-comparing update cannot work.
#
# WHY keep_* decides which row of a batch lands: two rows can share a key (two
# revisions, or a duplicated spool line) and this insert's scan order is not a
# promise. The newest revision by number wins; a non-numeric revision has no
# defined order, so its longer, then lexically greater spelling wins — a heuristic
# matching version-suffixed tokens (v10 over v9), used only to pick which of two
# states lands, because the other is quarantined rather than dropped.
#
# WHY the engine computes it: to_json() is one pass the insert already does,
# where a per-row jq would add the fork this sender exists to avoid.
send_batch() {
	local sql result stage insert counts chg summary sep
	cp "$pi_s" "$tmp/send_pi_s.ndjson"
	cp "$pi_e" "$tmp/send_pi_e.ndjson"
	cp "$h_s" "$tmp/send_h_s.ndjson"
	cp "$h_e" "$tmp/send_h_e.ndjson"
	cp "$atuin_s" "$tmp/send_atuin.ndjson"
	sql="$schema_sql"
	stage=""
	insert=""
	counts=""
	chg=""
	summary=""
	sep=""
	if [ -s "$tmp/send_pi_s.ndjson" ]; then
		stage="$stage
CREATE TEMP TABLE st_pi_s AS SELECT *, md5(CAST(to_json({session_id: session_id, cwd: cwd, version: try_cast(version AS INTEGER), parent_session: parent_session, started_at: try_cast(started_at AS TIMESTAMP)}) AS VARCHAR)) AS row_hash FROM read_json('$tmp/send_pi_s.ndjson', format='newline_delimited', columns={session_file:'VARCHAR', store:'VARCHAR', session_id:'VARCHAR', cwd:'VARCHAR', version:'BIGINT', parent_session:'VARCHAR', started_at:'VARCHAR'}) AS src;"
		insert="$insert
-- First-write-wins (docs/d203): re-writing an unchanged session is a new
-- MotherDuck version in failsafe, and the path is a location attribute, so a
-- row that is already there is never rewritten. Within one batch the row that
-- lands is chosen by keep_pi_s rather than by arrival order, because this
-- insert's scan order is not a promise: identical content is one row, and two
-- different contents under one key are reported instead of silently raced.
INSERT INTO mdw.pi.session (session_id, session_file, cwd, version, parent_session, started_at, store, row_hash)
  SELECT session_id, session_file, cwd, try_cast(version AS INTEGER), parent_session, try_cast(started_at AS TIMESTAMP), store, row_hash FROM keep_pi_s
  ON CONFLICT (session_id) DO NOTHING;"
		counts="$counts$sep
  SELECT 'pi.session' AS target, (SELECT count(*) FROM st_pi_s) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT session_id FROM st_pi_s)) AS keys,
    (SELECT count(*) FROM mdw.pi.session) AS before,
    (SELECT count(*) FROM st_pi_s k WHERE EXISTS (SELECT 1 FROM mdw.pi.session t WHERE t.session_id = k.session_id)) AS same"
		chg="$chg
CREATE TEMP TABLE keep_pi_s AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY row_hash) AS rn FROM st_pi_s) WHERE rn = 1;
CREATE TEMP TABLE chg_pi_s AS SELECT s AS row FROM st_pi_s s LEFT JOIN keep_pi_s w ON w.session_id = s.session_id LEFT JOIN mdw.pi.session t ON t.session_id = s.session_id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.session_id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.session_id IS NULL AND w.row_hash = s.row_hash);"
		summary="$summary$sep
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_pi_s) AS changed, keys,
    (SELECT count(*) FROM mdw.pi.session) AS after,
    (SELECT to_json(list(row)) FROM chg_pi_s) AS changed_rows
  FROM counts WHERE target = 'pi.session'"
		sep=" UNION ALL"
	fi
	if [ -s "$tmp/send_pi_e.ndjson" ]; then
		stage="$stage
CREATE TEMP TABLE st_pi_e AS SELECT *, md5(CAST(to_json({session_id: session_id, id: id, parent_id: parent_id, type: type, ts: try_cast(ts AS TIMESTAMP), payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('$tmp/send_pi_e.ndjson', format='newline_delimited', columns={session_id:'VARCHAR', session_file:'VARCHAR', store:'VARCHAR', line_no:'BIGINT', id:'VARCHAR', parent_id:'VARCHAR', type:'VARCHAR', ts:'VARCHAR', payload:'JSON'}) AS src;"
		insert="$insert
-- First-write-wins (docs/d203): an entry is immutable by (session_id, id) and
-- the spool is re-read after an interruption. An update leaves a copy in
-- failsafe; DO NOTHING keeps the archive and the bill flat.
INSERT INTO mdw.pi.entry (session_id, session_file, id, parent_id, type, ts, line_no, store, payload, row_hash)
  SELECT session_id, session_file, id, parent_id, type, try_cast(ts AS TIMESTAMP), line_no, store, payload, row_hash FROM keep_pi_e
  ON CONFLICT (session_id, id) DO NOTHING;"
		counts="$counts$sep
  SELECT 'pi.entry' AS target, (SELECT count(*) FROM st_pi_e) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT session_id, id FROM st_pi_e)) AS keys,
    (SELECT count(*) FROM mdw.pi.entry) AS before,
    (SELECT count(*) FROM st_pi_e k WHERE EXISTS (SELECT 1 FROM mdw.pi.entry t WHERE t.session_id = k.session_id AND t.id = k.id)) AS same"
		chg="$chg
CREATE TEMP TABLE keep_pi_e AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY session_id, id ORDER BY row_hash) AS rn FROM st_pi_e) WHERE rn = 1;
CREATE TEMP TABLE chg_pi_e AS SELECT s AS row FROM st_pi_e s LEFT JOIN keep_pi_e w ON w.session_id = s.session_id AND w.id = s.id LEFT JOIN mdw.pi.entry t ON t.session_id = s.session_id AND t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.session_id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.session_id IS NULL AND w.row_hash = s.row_hash);"
		summary="$summary$sep
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_pi_e) AS changed, keys,
    (SELECT count(*) FROM mdw.pi.entry) AS after,
    (SELECT to_json(list(row)) FROM chg_pi_e) AS changed_rows
  FROM counts WHERE target = 'pi.entry'"
		sep=" UNION ALL"
	fi
	if [ -s "$tmp/send_h_s.ndjson" ]; then
		stage="$stage
CREATE TEMP TABLE st_h_s AS SELECT *, md5(CAST(to_json({source: source, session_id: session_id, parent_session: parent_session, cwd: cwd, started_at: try_cast(started_at AS TIMESTAMP), rev: rev, payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('$tmp/send_h_s.ndjson', format='newline_delimited', columns={source:'VARCHAR', session_id:'VARCHAR', parent_session:'VARCHAR', cwd:'VARCHAR', started_at:'VARCHAR', rev:'VARCHAR', payload:'JSON'}) AS src;"
		insert="$insert
-- The envelope (docs/d221): a source whose promoted shape has no reader yet still
-- lands loss-free, keyed on its own identity, with the row verbatim in payload.
INSERT INTO mdw.harness.session (source, session_id, parent_session, cwd, started_at, payload, rev, row_hash)
  SELECT source, session_id, parent_session, cwd, try_cast(started_at AS TIMESTAMP), payload, rev, row_hash FROM keep_h_s
  ON CONFLICT (source, session_id) DO NOTHING;"
		counts="$counts$sep
  SELECT 'harness.session' AS target, (SELECT count(*) FROM st_h_s) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT source, session_id FROM st_h_s)) AS keys,
    (SELECT count(*) FROM mdw.harness.session) AS before,
    (SELECT count(*) FROM st_h_s k WHERE EXISTS (SELECT 1 FROM mdw.harness.session t WHERE t.source = k.source AND t.session_id = k.session_id)) AS same"
		chg="$chg
CREATE TEMP TABLE keep_h_s AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY source, session_id ORDER BY try_cast(rev AS BIGINT) DESC NULLS LAST, length(rev) DESC, rev DESC NULLS LAST, row_hash) AS rn FROM st_h_s) WHERE rn = 1;
CREATE TEMP TABLE chg_h_s AS SELECT s AS row FROM st_h_s s LEFT JOIN keep_h_s w ON w.source = s.source AND w.session_id = s.session_id LEFT JOIN mdw.harness.session t ON t.source = s.source AND t.session_id = s.session_id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.source IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.source IS NULL AND w.row_hash = s.row_hash);"
		summary="$summary$sep
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_h_s) AS changed, keys,
    (SELECT count(*) FROM mdw.harness.session) AS after,
    (SELECT to_json(list(row)) FROM chg_h_s) AS changed_rows
  FROM counts WHERE target = 'harness.session'"
		sep=" UNION ALL"
	fi
	if [ -s "$tmp/send_h_e.ndjson" ]; then
		stage="$stage
CREATE TEMP TABLE st_h_e AS SELECT *, md5(CAST(to_json({source: source, session_id: session_id, id: id, parent_id: parent_id, type: type, ts: try_cast(ts AS TIMESTAMP), rev: rev, payload: payload}) AS VARCHAR)) AS row_hash FROM read_json('$tmp/send_h_e.ndjson', format='newline_delimited', columns={source:'VARCHAR', session_id:'VARCHAR', id:'VARCHAR', parent_id:'VARCHAR', seq:'BIGINT', type:'VARCHAR', ts:'VARCHAR', store:'VARCHAR', rev:'VARCHAR', payload:'JSON'}) AS src;"
		insert="$insert
INSERT INTO mdw.harness.entry (source, session_id, id, parent_id, seq, type, ts, store, payload, rev, row_hash)
  SELECT source, session_id, id, parent_id, seq, type, try_cast(ts AS TIMESTAMP), store, payload, rev, row_hash FROM keep_h_e
  ON CONFLICT (source, session_id, id) DO NOTHING;"
		counts="$counts$sep
  SELECT 'harness.entry' AS target, (SELECT count(*) FROM st_h_e) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT source, session_id, id FROM st_h_e)) AS keys,
    (SELECT count(*) FROM mdw.harness.entry) AS before,
    (SELECT count(*) FROM st_h_e k WHERE EXISTS (SELECT 1 FROM mdw.harness.entry t WHERE t.source = k.source AND t.session_id = k.session_id AND t.id = k.id)) AS same"
		chg="$chg
CREATE TEMP TABLE keep_h_e AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY source, session_id, id ORDER BY try_cast(rev AS BIGINT) DESC NULLS LAST, length(rev) DESC, rev DESC NULLS LAST, row_hash) AS rn FROM st_h_e) WHERE rn = 1;
CREATE TEMP TABLE chg_h_e AS SELECT s AS row FROM st_h_e s LEFT JOIN keep_h_e w ON w.source = s.source AND w.session_id = s.session_id AND w.id = s.id LEFT JOIN mdw.harness.entry t ON t.source = s.source AND t.session_id = s.session_id AND t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.source IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.source IS NULL AND w.row_hash = s.row_hash);"
		summary="$summary$sep
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_h_e) AS changed, keys,
    (SELECT count(*) FROM mdw.harness.entry) AS after,
    (SELECT to_json(list(row)) FROM chg_h_e) AS changed_rows
  FROM counts WHERE target = 'harness.entry'"
		sep=" UNION ALL"
	fi
	if [ -s "$tmp/send_atuin.ndjson" ]; then
		stage="$stage
CREATE TEMP TABLE st_atuin AS SELECT *, md5(CAST(to_json({id: id, timestamp: CAST(to_timestamp(try_cast(timestamp AS DOUBLE)/1e9) AS TIMESTAMP), duration: try_cast(duration AS DOUBLE)/1e9, exit: try_cast(exit AS BIGINT), command: command, cwd: cwd, session: session, hostname: hostname, deleted_at: CAST(to_timestamp(try_cast(deleted_at AS DOUBLE)/1e9) AS TIMESTAMP), author: author, intent: intent, shell: shell, author_kind: try_cast(author_kind AS BIGINT)}) AS VARCHAR)) AS row_hash FROM read_json('$tmp/send_atuin.ndjson', format='newline_delimited', columns={id:'VARCHAR', timestamp:'VARCHAR', duration:'VARCHAR', exit:'VARCHAR', command:'VARCHAR', cwd:'VARCHAR', session:'VARCHAR', hostname:'VARCHAR', deleted_at:'VARCHAR', author:'VARCHAR', intent:'VARCHAR', shell:'VARCHAR', author_kind:'VARCHAR', payload:'JSON'}) AS src;"
		insert="$insert
-- Atuin history is the same first-write-wins shape as the other managed
-- sources: a repeated id is the same fact, and a different content under an
-- existing id is quarantined below rather than silently racing it.
INSERT INTO mdw.atuin.history (id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at, author, intent, shell, author_kind, payload, row_hash)
  SELECT id, to_timestamp(try_cast(timestamp AS DOUBLE)/1e9), try_cast(duration AS DOUBLE)/1e9, try_cast(exit AS BIGINT), command, cwd, session, hostname, to_timestamp(try_cast(deleted_at AS DOUBLE)/1e9), author, intent, shell, try_cast(author_kind AS BIGINT), payload, row_hash FROM keep_atuin
  ON CONFLICT (id) DO NOTHING;"
		counts="$counts$sep
  SELECT 'atuin.history' AS target, (SELECT count(*) FROM st_atuin) AS staged,
    (SELECT count(*) FROM (SELECT DISTINCT id FROM st_atuin)) AS keys,
    (SELECT count(*) FROM mdw.atuin.history) AS before,
    (SELECT count(*) FROM st_atuin k WHERE EXISTS (SELECT 1 FROM mdw.atuin.history t WHERE t.id = k.id)) AS same"
		chg="$chg
CREATE TEMP TABLE keep_atuin AS SELECT * EXCLUDE (rn) FROM (SELECT *, row_number() OVER (PARTITION BY id ORDER BY row_hash) AS rn FROM st_atuin) WHERE rn = 1;
CREATE TEMP TABLE chg_atuin AS SELECT s AS row FROM st_atuin s LEFT JOIN keep_atuin w ON w.id = s.id LEFT JOIN mdw.atuin.history t ON t.id = s.id WHERE coalesce(t.row_hash, '') <> s.row_hash AND NOT (t.id IS NOT NULL AND t.row_hash IS NULL) AND NOT (t.id IS NULL AND w.row_hash = s.row_hash);"
		summary="$summary$sep
  SELECT target, staged, before, same, (SELECT count(*) FROM chg_atuin) AS changed, keys,
    (SELECT count(*) FROM mdw.atuin.history) AS after,
    (SELECT to_json(list(row)) FROM chg_atuin) AS changed_rows
  FROM counts WHERE target = 'atuin.history'"
		sep=" UNION ALL"
	fi
	if [ -n "$counts" ]; then
		sql="$sql$stage
CREATE TEMP TABLE counts AS$counts;$chg$insert
$summary;"
	fi
	result=$(duckdb -json -c "$sql") || return 1
	# Counts only: the summary also carries changed_rows, i.e. whole payloads, and
	# a batch of rewritten entries would paste multi-mebibytes into the log the
	# operator reads. Those rows are written to the changed log, which is their
	# home (quarantine_changed).
	printf 'agent-warehouse-spool-send: batch ok %s\n' \
		"$(printf '%s' "$result" | jq -c 'if type == "array" then map(del(.changed_rows)) else . end' 2>/dev/null ||
			printf '%s' "$result")" >&2
	account_gain "$result" || return 1
	: >"$pi_s"
	: >"$pi_e"
	: >"$h_s"
	: >"$h_e"
	: >"$atuin_s"
	return 0
}
# What the batch gained, per target, and what it declined.
# A summary object that is not the array this sender builds (a stub engine, an
# older one) is reported as before and not guessed at: an accounting invented
# from a shape nobody produced would hide the very loss it exists to name.
account_gain() { # $1 = the -json result of the batch
	local target staged before after same changed keys added dropped accounted intra=0 unexplained=0
	if ! printf '%s' "$1" | jq -e 'type == "array" and (length > 0) and (.[0].target != null)' >/dev/null 2>&1; then
		return 0
	fi
	while IFS=$'\t' read -r target staged before after same changed keys; do
		[ -n "$target" ] || continue
		added=$((after - before))
		dropped=$((staged - added))
		# Two legitimate reasons a staged row adds nothing: its key was
		# already there (`same`), or an earlier row of this same batch took
		# the key (`staged - keys`, identical content by construction).
		intra=$((staged - keys))
		accounted=$((same + intra))
		printf 'agent-warehouse-spool-send: %s staged=%s added=%s same=%s changed=%s dropped=%s\n' \
			"$target" "$staged" "$added" "$same" "$changed" "$dropped" >&2
		# Anything beyond those two was declined for a reason this batch
		# cannot name, which is the one outcome the archive must never
		# report as clean.
		if [ "$dropped" -gt "$accounted" ]; then
			unexplained=$((unexplained + dropped - accounted))
		fi
	done <<<"$(printf '%s' "$1" | jq -r '.[] | [.target, .staged, .before, .after, .same, .changed, .keys] | @tsv')"
	if [ "$unexplained" -gt 0 ]; then
		# The rows cannot be identified, so nothing can be quarantined: keeping
		# the tails is the only way not to delete what the warehouse did not
		# take. This should never fire — the duplicate cases above are
		# accounted — so it is reported as the anomaly it is.
		printf 'agent-warehouse-spool-send: %s row(s) were declined with no key to explain it; keeping the tails\n' "$unexplained" >&2
		return 1
	fi
	if [ "$side_effects" = 1 ] && printf '%s' "$1" | jq -e 'any(.[]; ((.changed_rows // []) | length) > 0)' >/dev/null 2>&1; then
		quarantine_changed "$1" || return 1
	fi
	return 0
}

# A row whose key is taken by different content is kept beside the spool, in the
# dead-letter style: the record carries the row as this sender normalised it, the
# target it was offered to, and the content hash that identifies it, so a re-read
# of the same batch cannot append a second copy. One jq per batch, not per row —
# a changed row is rare, and the record is the only remaining copy of that state.
quarantine_changed() { # $1 = the batch summary
	local at known
	at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	mkdir -p "$(dirname -- "$changedlog")" || return 1
	# The record is content-idempotent like the dead letter: a re-folded tail (a
	# failed batch keeps the spool) must not append the same state twice. Reading
	# the ids back is one jq for the batch, not one per record.
	known='[]'
	if [ -s "$changedlog" ]; then
		# A tolerant read: a truncated line (a full disk, a killed append) must
		# not disable the dedupe, because the next re-fold would then re-append
		# every record. fromjson? drops the line it cannot parse and keeps the
		# rest (raw input, so a broken line is not a parse error for the reader either),
		# where a slurp of the whole file would fail and lose every id.
		known=$(jq -R -c -n '[inputs | fromjson? | select(. != null) | .target + "|" + .id]' \
			"$changedlog" 2>/dev/null || printf '[]')
		[ -n "$known" ] || known='[]'
	fi
	if ! printf '%s' "$1" | jq -c --arg at "$at" --argjson known "$known" '
		[
			.[] | select((.changed_rows // []) | length > 0) | .target as $target
			| (.changed_rows // [])[]
			| ($target + "|" + .row_hash) as $k
			| select(($known | index($k)) == null)
			| {id: .row_hash, quarantined_at: $at, reason: "changed-row-declined",
			   target: $target, row: .}
		]
		# One record per target and content: a batch can carry the same row twice
		# (a duplicated spool line), and the queue is keyed by content, not by line.
		| unique_by(.target + "|" + .id)[]' >>"$changedlog"; then
		return 1
	fi
	chmod 600 "$changedlog" 2>/dev/null || true
	printf 'agent-warehouse-spool-send: a declined-but-changed row is kept in %s\n' "$changedlog" >&2
	return 0
}

flush_batch() {
	[ "$batched" -gt 0 ] || return 0
	[ "$ensure_done" = 1 ] || prepare_warehouse
	if ! send_batch; then
		echo 'agent-warehouse-spool-send: batch failed; spool kept' >&2
		exit 1
	fi
	batched=0
	batch_bytes=0
}

json_array() {
	if [ "$#" -eq 0 ]; then
		printf '[]'
		return 0
	fi
	printf '%s\n' "$@" | jq -R . | jq -s .
}

# A dead letter is the bad line plus the facts needed to repair it: the last
# session header seen in the tail, the lines before it and the lines after it.
# The record is content-idempotent, so re-reading a rotated tail cannot append
# the same dead letter twice. This is the sender's dead-letter queue, not a
# second staging area: it is never consumed automatically.
quarantine() { # $1 line, $2 line number, $3 reason
	local line=$1 n=$2 reason=$3 qid before after at
	qid=$(line_hash "$line")
	# grep on an absent file already answers "not there" (exit 2), and it is the
	# one read that has to happen anyway (docs/d228).
	if grep -qF "\"id\":\"$qid\"" "$deadlog" 2>/dev/null; then
		printf 'agent-warehouse-spool-send: %s:%s already quarantined\n' "$f" "$n" >&2
		return 0
	fi
	mkdir -p "$(dirname -- "$deadlog")" || return 1
	before=$(json_array "${prev_lines[@]}") || return 1
	after=$(json_array "${pending_lines[@]:1}") || return 1
	at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	if ! jq -c -n \
		--arg id "$qid" --arg at "$at" --arg file "$f" \
		--argjson line_no "$n" --arg reason "$reason" \
		--arg session "$session_line" --arg line "$line" \
		--argjson before "$before" --argjson after "$after" \
		'{id:$id, quarantined_at:$at, source_file:($file|split("/")|last),
		  file:$file, line_no:$line_no, reason:$reason,
		  session_line_raw:($session|if .=="" then null else . end),
		  line_raw:$line, context_before:$before, context_after:$after}' \
		>>"$deadlog"; then
		return 1
	fi
	chmod 600 "$deadlog" 2>/dev/null || true
	printf 'agent-warehouse-spool-send: quarantined %s:%s -> %s (%s)\n' \
		"$f" "$n" "$deadlog" "$reason" >&2
	return 0
}

dead_letter() { # $1 line, $2 n, $3 reason
	if [ "$side_effects" = 1 ]; then
		if quarantine "$1" "$2" "$3"; then
			file_quarantined=$((file_quarantined + 1))
			quarantined=$((quarantined + 1))
		else
			printf 'agent-warehouse-spool-send: cannot quarantine %s:%s; keeping the tail\n' \
				"$f" "$2" >&2
			quarantine_failed=1
			failed=1
		fi
	else
		printf 'agent-warehouse-spool-send: %s:%s %s\n' "$f" "$2" "$3" >&2
		file_skipped=$((file_skipped + 1))
		skipped=$((skipped + 1))
		failed=1
	fi
}

process_line() { # $1 raw line, $2 line number
	local raw=$1 line=$1 n=$2 hash out schema kind row reason
	if [ "$MANAGED" = 1 ]; then
		if ! line=$(printf '%s' "$raw" | jq -c '
		  if .source == "atuin" then
		    {source:"atuin", kind:(.kind // "history"), payload:.payload}
		  else
		    (.payload // .) + {source:(.source // "pi"), kind:(.kind // "entry"), payload:(.payload // .)}
		  end' 2>"$tmp/jq.err"); then
			dead_letter "$raw" "$n" "malformed managed record: $(head -n 1 "$tmp/jq.err")"
			return 0
		fi
	fi
	hash=$(line_hash "$line")
	if ! out=$(normalise "$line" "$n" "$hash" 2>"$tmp/jq.err"); then
		reason="malformed: $(head -n 1 "$tmp/jq.err")"
		dead_letter "$raw" "$n" "$reason"
		return 0
	fi
	if [ -z "$out" ]; then
		dead_letter "$raw" "$n" "unreadable normalised output"
		return 0
	fi
	schema=""
	kind=""
	row=""
	{
		IFS= read -r schema || true
		IFS= read -r kind || true
		IFS= read -r row || true
	} <<<"$out"
	if [ -z "$row" ]; then
		dead_letter "$raw" "$n" "empty normalised row"
		return 0
	fi
	case "$schema/$kind" in
	pi/session) target=$pi_s ;;
	pi/entry) target=$pi_e ;;
	harness/session) target=$h_s ;;
	harness/entry) target=$h_e ;;
	atuin/history) target=$atuin_s ;;
	*)
		dead_letter "$raw" "$n" "unknown target $schema/$kind"
		return 0
		;;
	esac
	if [ "$schema/$kind" = "pi/session" ] || [ "$schema/$kind" = "harness/session" ]; then
		session_line="$line"
	fi
	if [ "$PRINT_ROWS" = 1 ]; then
		printf '%s\n' "$row"
		return 0
	fi
	if [ "$DRY" = 1 ]; then
		return 0
	fi
	row_bytes=$(printf '%s' "$row" | wc -c)
	if [ "$batched" -gt 0 ] &&
		{ [ "$batched" -ge "$batch_rows" ] ||
			[ $((batch_bytes + row_bytes)) -gt "$batch_bytes_max" ]; }; then
		flush_batch
	fi
	printf '%s\n' "$row" >>"$target"
	batched=$((batched + 1))
	batch_bytes=$((batch_bytes + row_bytes))
}

files=0
lines=0
batched=0
batch_bytes=0
skipped=0
quarantined=0
failed=0
while IFS= read -r f; do
	[ -f "$f" ] || continue
	files=$((files + 1))
	file_skipped=0
	file_quarantined=0
	quarantine_failed=0
	session_line=""
	prev_lines=()
	pending_lines=()
	pending_nums=()
	n=0
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		n=$((n + 1))
		lines=$((lines + 1))
		pending_lines+=("$line")
		pending_nums+=("$n")
		if [ "${#pending_lines[@]}" -gt "$dlq_context" ]; then
			process_line "${pending_lines[0]}" "${pending_nums[0]}"
			prev_lines+=("${pending_lines[0]}")
			while [ "${#prev_lines[@]}" -gt "$dlq_context" ]; do
				prev_lines=("${prev_lines[@]:1}")
			done
			pending_lines=("${pending_lines[@]:1}")
			pending_nums=("${pending_nums[@]:1}")
		fi
	done <"$f"
	while [ "${#pending_lines[@]}" -gt 0 ]; do
		process_line "${pending_lines[0]}" "${pending_nums[0]}"
		prev_lines+=("${pending_lines[0]}")
		while [ "${#prev_lines[@]}" -gt "$dlq_context" ]; do
			prev_lines=("${prev_lines[@]:1}")
		done
		pending_lines=("${pending_lines[@]:1}")
		pending_nums=("${pending_nums[@]:1}")
	done
	if [ "$DRY" = 0 ] && [ "$PRINT_ROWS" = 0 ] && [ "$side_effects" = 1 ]; then
		flush_batch
		if [ "$quarantine_failed" = 1 ]; then
			printf 'agent-warehouse-spool-send: kept %s (quarantine failed)\n' "$f" >&2
			continue
		fi
		if [ "$file_quarantined" -gt 0 ]; then
			printf 'agent-warehouse-spool-send: %s quarantined line(s) from %s\n' \
				"$file_quarantined" "$f" >&2
		fi
		if [ "$KEEP" = 0 ]; then
			rm -f "$f"
		fi
	elif [ "$file_skipped" -gt 0 ]; then
		printf 'agent-warehouse-spool-send: %s:%s malformed line(s) in report mode\n' \
			"$f" "$file_skipped" >&2
		failed=1
	fi
done < <(printf '%s\n' "$candidates" | sort -u)

if [ "$failed" -ne 0 ]; then
	printf 'agent-warehouse-spool-send: %s malformed line(s) left unread\n' "$skipped" >&2
	exit 1
fi
if [ "$quarantined" -gt 0 ]; then
	printf 'agent-warehouse-spool-send: %s line(s) quarantined to %s\n' "$quarantined" "$deadlog" >&2
fi
printf 'agent-warehouse-spool-send: %s file(s), %s line(s)\n' "$files" "$lines" >&2
