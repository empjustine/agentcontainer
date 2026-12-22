#!/bin/sh
# Root-resolution and parse tests for harness-warehouse-sync.mjs - no token, no
# duckdb, no MotherDuck. ./test.sh runs every *.test.sh with sh, so re-exec
# into bash, and env -i keeps a host's own PI_CODING_AGENT_*/XDG_* out of a case.
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"
set -e
UNIT="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
SCRIPT="$UNIT/harness-warehouse-sync.mjs"
SENDER="$UNIT/managed-warehouse-fold.mjs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# A mise shim resolves its tool from $HOME, and every case below hands the scripts
# a throwaway HOME: the shim answers `command -v`, then dies there, and the case
# reads as a broken script (docs/architecture.md records the same trap for its
# `go version` probe). Stage the binaries the repo pins — node through
# node-run.sh (d138), jq through dev-tools.sh's pin table (d139), which acquires
# nothing under profile `none` — and lead PATH with them, so the cases keep their
# clean environment and still reach jq and node.
repo="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$tmp/tools"
# shellcheck source=/dev/null
. "$repo/log.sh"
# shellcheck source=/dev/null
. "$repo/dev-tools.sh"
ln -sf "$("$repo/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)" "$tmp/tools/node"
ln -sf "$(dev_tool_bin jq 2>/dev/null || command -v jq)" "$tmp/tools/jq"
PATH="$tmp/tools:$PATH"
export PATH
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -q "$3"; then ok "$1"; else bad "$1 (missing [$3] in [$2])"; fi; }

sessdir="$tmp/pi/sessions"
agentdir="$tmp/pi/agent"
wt="$tmp/wt-a"
gone="$tmp/does-not-exist"
mkdir -p "$sessdir/proj--worktree" "$sessdir/gone--x" \
	"$agentdir/delegation/default/parent-1" \
	"$agentdir/delegation/default/parent-1/.resources/res-1" \
	"$wt"
: >"$wt/.git" # a linked worktree keeps .git as a FILE

cat >"$sessdir/proj--worktree/s1.jsonl" <<JSON
{"type":"session","version":3,"id":"sess-1","timestamp":"2026-11-12T10:00:00.000Z","cwd":"$wt"}
{"type":"message","id":"e1","parentId":null,"timestamp":"2026-11-12T10:00:01.000Z","message":{"role":"user","content":"hi"}}
{"type":"usage","id":"e2","parentId":"e1","timestamp":"2026-11-12T10:00:02.000Z","usage":{"total":1}}
JSON
cat >"$sessdir/gone--x/s2.jsonl" <<JSON
{"type":"session","version":3,"id":"sess-2","timestamp":"2026-11-12T10:30:00.000Z","cwd":"$gone"}
{"type":"message","id":"g1","parentId":null,"timestamp":"2026-11-12T10:30:01.000Z","message":{"role":"user","content":"gone"}}
JSON
cat >"$agentdir/delegation/default/parent-1/2026-11-12T11-00-00_child-1.jsonl" <<JSON
{"type":"session","version":3,"id":"child-1","timestamp":"2026-11-12T11:00:00.000Z","cwd":"$wt","parentSession":"$sessdir/proj--worktree/s1.jsonl"}
{"type":"message","id":"c1","parentId":null,"timestamp":"2026-11-12T11:00:01.000Z","message":{"role":"user","content":"sub"}}
JSON
cat >"$agentdir/delegation/default/parent-1/.resources/res-1/res.jsonl" <<JSON
{"type":"session","version":3,"id":"res-1","timestamp":"2026-11-12T12:00:00.000Z","cwd":"$wt"}
{"type":"message","id":"r1","parentId":null,"timestamp":"2026-11-12T12:00:01.000Z","message":{"role":"user","content":"res"}}
JSON

# 1 - explicit roots
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --print-roots)
has 'explicit session root' "$out" "session_root=$sessdir"
has 'explicit delegation root' "$out" "delegation_root=$agentdir/delegation"

# 2 - env roots (pi's own vars)
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" \
	PI_CODING_AGENT_SESSION_DIR="$sessdir" PI_CODING_AGENT_DIR="$agentdir" \
	node "$SCRIPT" --print-roots)
has 'env session root' "$out" "session_root=$sessdir"

# 3 - defaults
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/h3" node "$SCRIPT" --print-roots)
has 'default session root' "$out" "session_root=$tmp/h3/.pi/agent/sessions"
has 'default delegation root' "$out" "delegation_root=$tmp/h3/.pi/agent/delegation"

# 4 - parse counts (4 sessions, 5 entries)
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --dry)
has 'dry session count' "$out" 'sessions=4'
has 'dry entry count' "$out" 'entries=5'

# 5 - store classification (worktree marker, delegation root, plain session)
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --print-rows)
has 'worktree store' "$out" '"store":"worktree"'
has 'delegation store' "$out" '"store":"delegation"'
has 'session store' "$out" '"store":"session"'
has 'payload lands verbatim' "$out" '"payload":'
has 'entries carry the session id' "$out" '"session_id":"sess-1"'
# The sweep reads a single-header transcript in one jq pass (the fast path); the
# line number it stamps must still be the file's own, because (session_id, id) is
# the warehouse key and line_no is what a reader uses to place an entry.
has 'an entry carries its file line' "$out" '"line_no":2'
has 'the last entry carries its own line' "$out" '"line_no":3'

# 5b - the fast path declines a row with no id instead of inventing one, and says
# so: a line the loop would report one at a time is reported once for the file.
idsess="$tmp/no-id-sessions"
mkdir -p "$idsess"
cat >"$idsess/no-id.jsonl" <<JSON
{"type":"session","id":"sess-noid","timestamp":"2026-11-15T00:00:00Z","cwd":"/w"}
{"type":"message","id":"n1","message":{"c":1}}
{"type":"message","noId":true}
JSON
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$idsess" --agent-dir "$tmp/no-agent" --print-rows 2>&1)
has 'an id-less line is reported once for the file' "$out" '1 line(s) without an id in'
has 'the id-less line yields no row' "$out" '"id":"n1"'
if printf '%s' "$out" | grep -q 'noId'; then
	bad 'an id-less line must not become a row'
else
	ok 'an id-less line becomes no row'
fi

# 6 - orphan report needs no token
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --report-orphans)
has 'orphan reported' "$out" 'orphan:'
has 'orphan names the gone cwd' "$out" "$gone"

# 7 - unknown flag is a usage error
rc=0
env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" --frobnicate >/dev/null 2>&1 || rc=$?
check 'unknown flag exits 64' 64 "$rc"

# 8 - nothing to read exits 66
mkdir -p "$tmp/empty"
rc=0
env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$tmp/empty" --agent-dir "$tmp/empty" --dry >/dev/null 2>&1 || rc=$?
check 'no roots exits 66' 66 "$rc"

# 9 - the daemon spool is a third source
: >"$tmp/spool.ndjson"
printf '%s\n' '{"session_file":"spool","store":"session","line_no":1,"id":"p1","type":"custom","payload":{"from":"spool"}}' >"$tmp/spool.ndjson"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --spool "$tmp/spool.ndjson" --dry)
has 'spool rows are counted on their own' "$out" 'spool=1'
has 'spool rows are not parsed as file entries' "$out" 'entries=5'

# 10 - route mode: the sync posts records to the managed sink; a re-post
# appends again because the server does not dedupe (docs/d291).
daemon="$(CDPATH='' cd "$(dirname "$0")" && pwd)/managed-ingest-daemon.mjs"
mspool="$tmp/route-managed.ndjson"
port=$((18000 + ($$ % 1000)))
MANAGED_INGEST_ADDR="127.0.0.1:$port" \
	MANAGED_INGEST_SPOOL="$mspool" \
	node "$daemon" >"$tmp/daemon.log" 2>&1 &
daemon_pid=$!
trap 'kill "$daemon_pid" 2>/dev/null || true; rm -rf "$tmp"' EXIT
ready=0
i=0
while [ "$i" -lt 25 ]; do
	if curl -s -o /dev/null "http://127.0.0.1:$port/status" 2>/dev/null; then
		ready=1
		break
	fi
	i=$((i + 1))
	sleep 0.2
done
if [ "$ready" = 1 ]; then
	route="http://127.0.0.1:$port"
	out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
		--session-dir "$sessdir" --agent-dir "$agentdir" --route "$route")
	has 'route post accepted rows' "$out" '"accepted"'
	out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
		--session-dir "$sessdir" --agent-dir "$agentdir" --route "$route")
	if printf '%s' "$out" | jq -e '.accepted > 0' >/dev/null; then
		ok 'a route re-post is accepted again'
	else
		bad 'a route re-post was not accepted'
	fi
	n1=$(wc -l <"$mspool")
	env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
		--session-dir "$sessdir" --agent-dir "$agentdir" --route "$route" >/dev/null
	n2=$(wc -l <"$mspool")
	if [ "$n2" -gt "$n1" ]; then ok 'a route re-post appends again'; else bad 'a route re-post did not append'; fi
	# 14 - --rm removes a processed file only after the ack, and only outside the
	# grace window; a just-written file is kept as possibly live.
	rmroot="$tmp/rm-sessions"
	mkdir -p "$rmroot/--x--"
	cp "$sessdir/proj--worktree/s1.jsonl" "$rmroot/--x--/old.jsonl"
	env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" HARNESS_RM_GRACE=0 node "$SCRIPT" \
		--session-dir "$rmroot" --agent-dir "$tmp/no-agent" --route "$route" --rm >/dev/null 2>&1
	if [ -f "$rmroot/--x--/old.jsonl" ]; then
		bad 'rm should remove a processed file past the grace window'
	else
		ok 'rm removed the processed file after the ack'
	fi
	mkdir -p "$rmroot/--y--"
	cp "$sessdir/proj--worktree/s1.jsonl" "$rmroot/--y--/fresh.jsonl"
	env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
		--session-dir "$rmroot" --agent-dir "$tmp/no-agent" --route "$route" --rm >/dev/null 2>&1
	if [ -f "$rmroot/--y--/fresh.jsonl" ]; then
		ok 'rm kept a file inside the grace window (possibly live)'
	else
		bad 'rm removed a file inside the grace window'
	fi
	# 15 - without --rm nothing is removed
	cp "$sessdir/proj--worktree/s1.jsonl" "$rmroot/--y--/keep.jsonl"
	env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" HARNESS_RM_GRACE=0 node "$SCRIPT" \
		--session-dir "$rmroot" --agent-dir "$tmp/no-agent" --route "$route" >/dev/null 2>&1
	if [ -f "$rmroot/--y--/keep.jsonl" ]; then
		ok 'no --rm leaves files alone'
	else
		bad 'files removed without --rm'
	fi
	if [ -s "$mspool" ]; then
		ok 'route --rm leaves the managed log for the fold'
	else
		bad 'route --rm must not clear the spool'
	fi
	# 16 - the route post is batched under a byte budget, so a big payload is not
	# one oversized request (the 413 case)
	broot="$tmp/batch-sessions"
	mkdir -p "$broot"
	{
		printf '{"type":"session","version":3,"id":"batch-1","timestamp":"2026-11-14T09:00:00.000Z","cwd":"%s"}\n' "$wt"
		i=1
		while [ "$i" -le 8 ]; do
			printf '{"type":"message","id":"be%s","parentId":null,"timestamp":"2026-11-14T09:00:01.000Z","message":{"role":"user","content":"x"}}\n' "$i"
			i=$((i + 1))
		done
	} >"$broot/s.jsonl"
	out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" HARNESS_BATCH_BYTES=800 node "$SCRIPT" \
		--session-dir "$broot" --agent-dir "$tmp/no-agent" --route "$route")
	has 'batched route post accepts every row' "$out" '"accepted": 9'
else
	bad 'daemon did not start (route mode untested)'
fi
kill "$daemon_pid" 2>/dev/null || true

# 10b - a route ack that does not account for every record is a failure, not a
# success: the sources are kept, also under --rm. A stub sink answers every
# post with a short count (or a non-JSON body); the real daemon always answers
# accepted == batch size with one append id per record, so only a broken or
# hostile sink triggers these cases.
stubport=$((19000 + ($$ % 1000)))
cat >"$tmp/bad-ack-stub.mjs" <<'STUB'
import http from "node:http";
const port = Number(process.argv[2]);
const mode = process.argv[3];
http
	.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			if (mode === "nonjson") {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("ok");
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ accepted: 0, append_ids: [] }));
		});
	})
	.listen(port, "127.0.0.1");
STUB
for mode in short nonjson; do
	node "$tmp/bad-ack-stub.mjs" "$stubport" "$mode" &
	stub_pid=$!
	i=0
	while [ "$i" -lt 25 ]; do
		if curl -s -o /dev/null "http://127.0.0.1:$stubport/" 2>/dev/null; then break; fi
		i=$((i + 1))
		sleep 0.2
	done
	ackroot="$tmp/bad-ack-$mode"
	mkdir -p "$ackroot/proj--worktree"
	cp "$sessdir/proj--worktree/s1.jsonl" "$ackroot/proj--worktree/old.jsonl"
	if env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" HARNESS_RM_GRACE=0 \
		node "$SCRIPT" --session-dir "$ackroot" --agent-dir "$tmp/no-agent" \
		--route "http://127.0.0.1:$stubport" --rm >/dev/null 2>&1; then
		bad "a $mode ack must fail the route post"
	else
		ok "a $mode ack fails the route post"
	fi
	if [ -f "$ackroot/proj--worktree/old.jsonl" ]; then
		ok "a $mode ack keeps the sources (even under --rm)"
	else
		bad "a $mode ack removed the sources"
	fi
	kill "$stub_pid" 2>/dev/null || true
	wait "$stub_pid" 2>/dev/null || true
done

# 11 - the route is the default transport; --direct opts into MotherDuck
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/h11" node "$SCRIPT" --print-roots)
has 'route defaults to the local daemon' "$out" 'route=http://127.0.0.1:8787'
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/h11" MANAGED_INGEST_ROUTE="http://example:9000/" \
	node "$SCRIPT" --print-roots)
has 'route env override, trailing slash stripped' "$out" 'route=http://example:9000'
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/h11" node "$SCRIPT" --print-roots --direct)
has '--direct disables the route' "$out" 'route=(direct)'

# The route guard parses the URL instead of pattern-matching it: userinfo must
# not smuggle a non-loopback host past the plaintext loopback rule (an earlier
# prefix regex accepted `http://127.0.0.1:8787@evil.example`, whose real host
# is evil.example). The guard runs before any post or removal, so the session
# fixture is never touched by the refused cases.
rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" MANAGED_INGEST_ROUTE="http://127.0.0.1:8787@evil.example" \
	node "$SCRIPT" --session-dir "$sessdir" --agent-dir "$agentdir" >/dev/null 2>&1 || rc=$?
check 'a userinfo route hiding a foreign host is refused' 64 "$rc"
rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" MANAGED_INGEST_ROUTE="http://evil.example:8787/" \
	node "$SCRIPT" --session-dir "$sessdir" --agent-dir "$agentdir" >/dev/null 2>&1 || rc=$?
check 'a plaintext route off loopback is refused' 64 "$rc"
rc=0
env -i PATH="$PATH" HOME="$tmp/nohome" MANAGED_INGEST_ROUTE="ftp://127.0.0.1/" \
	node "$SCRIPT" --session-dir "$sessdir" --agent-dir "$agentdir" >/dev/null 2>&1 || rc=$?
check 'a non-http(s) route is refused' 64 "$rc"
# An exact loopback route passes the guard and reaches the post, which fails
# here only because no daemon listens on 8787.
rc=0
out=$(env -i PATH="$PATH" HOME="$tmp/nohome" MANAGED_INGEST_ROUTE="http://localhost:8787/" \
	node "$SCRIPT" --session-dir "$sessdir" --agent-dir "$agentdir" 2>&1) || rc=$?
check 'an exact loopback route passes the guard' 1 "$rc"
has 'the loopback route reached the post' "$out" 'route post'

# 13 - a concatenated file carries a second header; each header opens a session
csess="$tmp/concat-sessions"
mkdir -p "$csess"
cat >"$csess/concat.jsonl" <<JSON
{"type":"session","version":3,"id":"cat-a","timestamp":"2026-11-13T09:00:00.000Z","cwd":"$wt"}
{"type":"message","id":"a1","parentId":null,"timestamp":"2026-11-13T09:00:01.000Z","message":{"role":"user","content":"a"}}
{"type":"session","version":3,"id":"cat-b","timestamp":"2026-11-13T10:00:00.000Z","cwd":"$wt"}
{"type":"message","id":"b1","parentId":null,"timestamp":"2026-11-13T10:00:01.000Z","message":{"role":"user","content":"b"}}
JSON
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$csess" --agent-dir "$tmp/no-agent" --print-rows)
has 'second header opens its own session' "$out" '"session_id":"cat-b"'
has 'cat-b entries keep their own id' "$out" '"session_id":"cat-b","session_file"'
if printf '%s' "$out" | grep -q '"id":"cat-b"'; then
	bad 'the second header must not be stored as an entry'
else
	ok 'the second header is not an entry'
fi

# 17 - a dry run has no side effect: it must not rotate the spool
printf '%s\n' '{"session_file":"x","id":"x1","payload":{}}' >"$tmp/dry-spool.ndjson"
env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" motherduck_token=dummy node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$tmp/no-agent" --spool "$tmp/dry-spool.ndjson" \
	--direct --dry >/dev/null 2>&1
if ls "$tmp/dry-spool.ndjson".rm.* >/dev/null 2>&1; then
	bad 'a dry run must not rotate the spool'
else
	ok 'a dry direct run leaves the spool unrotated'
fi

# 18 - a non-pi .jsonl (mistral-vibe's messages.jsonl shape) is skipped: no rows
mkdir -p "$sessdir/nonpi"
cat >"$sessdir/nonpi/messages.jsonl" <<JSON
{"role":"assistant","content":"hi","message_id":"m1"}
{"role":"user","content":"yo","message_id":"m2"}
JSON
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --dry 2>/dev/null)
has 'non-pi file adds no entries' "$out" 'entries=5'
has 'non-pi file adds no session' "$out" 'sessions=4'

# 19 - the sweep leaves a spool row to the sender (docs/d221): its rows are the
# daemon's, so this run neither re-parses them into pi's shape nor re-posts them.
printf '%s\n' '{"id":"mtvu4plvxvbbzm","type":"search","timestamp":"2026-11-15T00:00:00Z","queries":["a"]}' >"$tmp/foreign-spool.ndjson"
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SCRIPT" \
	--session-dir "$sessdir" --agent-dir "$agentdir" --spool "$tmp/foreign-spool.ndjson" --print-rows 2>/dev/null)
if printf '%s' "$out" | grep -q 'mtvu4plvxvbbzm'; then
	bad 'the sweep must not re-parse a spool row'
else
	ok 'the sweep leaves spool rows to the sender'
fi
out=$(env -i PATH="$PATH" HARNESS_READ_NODE=node HOME="$tmp/nohome" node "$SENDER" --spool "$tmp/foreign-spool.ndjson" --print-rows 2>/dev/null)
has 'the sender normalises the spool row' "$out" '"id":"mtvu4plvxvbbzm"'
has 'the sender keeps the row body as payload' "$out" '"queries"'

if [ "$fails" -gt 0 ]; then
	printf '%s harness-warehouse test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all harness-warehouse tests passed\n'

