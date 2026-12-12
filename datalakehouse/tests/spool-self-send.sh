#!/bin/bash
# Managed self-send tests (docs/d217, d291): the daemon folds its managed log
# when it holds a MotherDuck token and the tail crosses the byte threshold, and
# stays hands-off without a token. The sender is stubbed, so no duckdb, jq or
# network is needed.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -e
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
DAEMON_MJS="$UNIT/agent-warehouse-daemon.mjs"
tmp=$(mktemp -d)
daemon_pid=""
cleanup() {
	if [ -n "$daemon_pid" ]; then
		kill "$daemon_pid" 2>/dev/null || true
		wait "$daemon_pid" 2>/dev/null || true
	fi
	rm -rf "$tmp"
}
trap cleanup EXIT
repo="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$tmp/tools"
node_path="$("$repo/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)"
ln -sf "$node_path" "$tmp/tools/node"
PATH="$tmp/tools:$PATH"
export PATH
NODE_BIN="$(command -v node)"
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }

stub="$tmp/sender-stub.sh"
marker="$tmp/sent.txt"
cat >"$stub" <<STUB
#!/bin/sh
printf '%s\\n' "\$*" >>"$marker"
exit 0
STUB

port=$((19000 + ($$ % 1000)))
start_daemon() { # $1 = log file, rest = env assignments
	local log=$1
	shift
	local tries=0 ready i
	while [ "$tries" -lt 5 ]; do
		env -i PATH="$PATH" HOME="$tmp/home" AGENT_INGEST_ADDR="127.0.0.1:$port" \
			AGENT_WAREHOUSE_MANAGED_SPOOL="$tmp/managed.ndjson" \
			AGENT_WAREHOUSE_SENDER="$stub" \
			"$@" "$NODE_BIN" "$DAEMON_MJS" >"$log" 2>&1 &
		daemon_pid=$!
		ready=0
		i=0
		while [ "$i" -lt 100 ]; do
			if curl -s -o /dev/null "http://127.0.0.1:$port/" 2>/dev/null; then
				ready=1
				break
			fi
			kill -0 "$daemon_pid" 2>/dev/null || break
			i=$((i + 1))
			sleep 0.1
		done
		if [ "$ready" = 1 ]; then
			return 0
		fi
		kill "$daemon_pid" 2>/dev/null || true
		wait "$daemon_pid" 2>/dev/null || true
		daemon_pid=""
		port=$((port + 7))
		tries=$((tries + 1))
	done
	return 1
}
stop_daemon() {
	if [ -n "$daemon_pid" ]; then
		kill "$daemon_pid" 2>/dev/null || true
		wait "$daemon_pid" 2>/dev/null || true
		daemon_pid=""
	fi
}
wait_for() {
	local i=0
	while [ "$i" -lt 100 ]; do
		[ -s "$1" ] && return 0
		i=$((i + 1))
		sleep 0.1
	done
	return 1
}
wait_for_text() {
	local i=0
	while [ "$i" -lt 100 ]; do
		grep -q "$2" "$1" 2>/dev/null && return 0
		i=$((i + 1))
		sleep 0.1
	done
	return 1
}
wait_for_lines() {
	local i=0
	while [ "$i" -lt 100 ]; do
		[ "$(wc -l <"$1" 2>/dev/null || echo 0)" -ge "$2" ] && return 0
		i=$((i + 1))
		sleep 0.1
	done
	return 1
}
post() { # $1 = JSON body
	curl -sS -X POST -H 'content-type: application/json' \
		--data-binary "$1" "http://127.0.0.1:$port/ingest/v1"
}
record='{"records":[{"source":"pi","kind":"entry","session_id":"s1","id":"e1","payload":{"x":1}}]}'

# 1 - a token plus a crossed threshold folds the managed tail.
if start_daemon "$tmp/d1.log" motherduck_token=test AGENT_WAREHOUSE_SPOOL_MAX_BYTES=1; then
	post "$record" >/dev/null
	if wait_for "$marker"; then
		ok 'threshold + token runs the sender'
		check 'sender gets the managed flag and path' 1 \
			"$(grep -c -- "--managed --spool $tmp/managed.ndjson" "$marker" || true)"
	else
		bad 'the daemon did not run the sender'
	fi
	if wait_for_text "$tmp/d1.log" 'managed spool folded'; then
		ok 'the fold is logged'
	else
		bad 'no fold log line'
	fi
else
	bad 'token daemon did not start'
fi
stop_daemon

# 2 - no token: the daemon appends and never spawns a sender.
port=$((port + 1))
rm -f "$tmp/managed.ndjson"* "$marker"
if start_daemon "$tmp/d2.log" AGENT_WAREHOUSE_SPOOL_MAX_BYTES=1; then
	post "$record" >/dev/null
	sleep 1
	if [ -e "$marker" ]; then bad 'no token must not spawn the sender'; else ok 'no token leaves the sender alone'; fi
	if grep -q 'managed self-send is off' "$tmp/d2.log"; then ok 'the off state is reported'; else bad 'no self-send status line'; fi
else
	bad 'token-less daemon did not start'
fi
stop_daemon

# 3 - a token but the tail is under the threshold: nothing is folded yet.
port=$((port + 1))
rm -f "$tmp/managed.ndjson"* "$marker"
if start_daemon "$tmp/d3.log" motherduck_token=test AGENT_WAREHOUSE_SPOOL_MAX_BYTES=100000; then
	post "$record" >/dev/null
	sleep 1
	if [ -e "$marker" ]; then bad 'a small tail must stay in the log'; else ok 'a small tail stays in the log'; fi
	if [ -s "$tmp/managed.ndjson" ]; then ok 'the record is on disk'; else bad 'record missing from the log'; fi
else
	bad 'threshold daemon did not start'
fi
stop_daemon

# 4 - a frozen tail a killed fold left behind is folded at startup.
port=$((port + 1))
rm -f "$tmp"/managed.ndjson* "$marker"
printf '%s\n' "$record" >"$tmp/managed.ndjson.rm.4242"
if start_daemon "$tmp/d4.log" motherduck_token=test; then
	if wait_for "$marker"; then ok 'a leftover frozen tail is folded at startup'; else bad 'the startup fold skipped the leftover tail'; fi
else
	bad 'startup-leftover daemon did not start'
fi
stop_daemon

# 5 - a non-numeric ceiling falls back to the default.
port=$((port + 1))
rm -f "$tmp"/managed.ndjson* "$marker"
if start_daemon "$tmp/d5.log" motherduck_token=test AGENT_WAREHOUSE_SPOOL_MAX_BYTES=32MB; then
	post "$record" >/dev/null
	sleep 1
	if [ -e "$marker" ]; then bad 'a non-numeric ceiling must not fold on every append'; else ok 'a non-numeric ceiling falls back to the default'; fi
	if grep -q 'AGENT_WAREHOUSE_SPOOL_MAX_BYTES="32MB" is not a number' "$tmp/d5.log"; then ok 'the bad value is reported'; else bad 'no bad-value warning'; fi
else
	bad 'bad-ceiling daemon did not start'
fi
stop_daemon

# 6 - a failed fold retries on its own timer.
port=$((port + 1))
rm -f "$tmp"/managed.ndjson* "$marker"
retry_stub="$tmp/sender-retry.sh"
cat >"$retry_stub" <<STUB
#!/bin/sh
printf '%s\\n' "\$*" >>"$marker"
[ "\$(wc -l <"$marker")" -gt 1 ]
STUB
if start_daemon "$tmp/d6.log" motherduck_token=test AGENT_WAREHOUSE_SPOOL_MAX_BYTES=1 \
	AGENT_WAREHOUSE_SENDER="$retry_stub" AGENT_WAREHOUSE_SPOOL_SEND_RETRY=200; then
	post "$record" >/dev/null
	if wait_for_lines "$marker" 2; then ok 'a failed fold retries on its own timer'; else bad 'no retry happened without a further POST'; fi
	sleep 1
	check 'a zero-progress success does not re-trigger' 2 "$(wc -l <"$marker")"
else
	bad 'retry daemon did not start'
fi
stop_daemon

# 7 - no dedupe: the same record posted twice is appended twice.
port=$((port + 1))
rm -f "$tmp"/managed.ndjson* "$marker"
if start_daemon "$tmp/d7.log" AGENT_WAREHOUSE_SPOOL_MAX_BYTES=100000; then
	first=$(post "$record" | jq -r '.accepted')
	second=$(post "$record" | jq -r '.accepted')
	check 'a duplicate record is accepted again' 1 "$second"
	check 'the managed log carries both appends' 2 "$(wc -l <"$tmp/managed.ndjson")"
	check 'the first post is accepted' 1 "$first"
else
	bad 'no-dedupe daemon did not start'
fi
stop_daemon

# 8 - bad input and an oversized body are refused before append.
port=$((port + 1))
rm -f "$tmp"/managed.ndjson* "$marker"
if start_daemon "$tmp/d8.log" AGENT_INGEST_MAX_BODY=100 AGENT_WAREHOUSE_SPOOL_MAX_BYTES=100000; then
	big=$(head -c 200 /dev/zero | tr '\0' 'a')
	code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
		--data-binary "$big" "http://127.0.0.1:$port/ingest/v1")
	check 'an oversized body is a 413' 413 "$code"
	out=$(post 'not json')
	check 'invalid json is an interface-error problem' \
		'https://agentcontainer.example/problems/interface-error' \
		"$(printf '%s' "$out" | jq -r '.type // ""')"
	code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
		--data-binary '{"records":[{"source":"","kind":"entry"}]}' \
		"http://127.0.0.1:$port/ingest/v1")
	check 'a record without a source is a 400' 400 "$code"
else
	bad 'body-cap daemon did not start'
fi
stop_daemon

# 9 - permissions are private, and a wide bind without a token is refused.
port=$((port + 1))
rm -rf "$tmp/private"
if start_daemon "$tmp/d9.log" AGENT_WAREHOUSE_MANAGED_SPOOL="$tmp/private/managed.ndjson" \
	AGENT_WAREHOUSE_SPOOL_MAX_BYTES=100000; then
	post "$record" >/dev/null
	check 'the managed directory is private' 700 "$(stat -c %a "$tmp/private")"
	check 'the managed file is private' 600 "$(stat -c %a "$tmp/private/managed.ndjson")"
else
	bad 'private-log daemon did not start'
fi
stop_daemon

rc=0
timeout 5 env -i PATH="$PATH" HOME="$tmp/home" \
	AGENT_INGEST_ADDR="0.0.0.0:$((port + 1))" \
	"$NODE_BIN" "$DAEMON_MJS" >/dev/null 2>&1 || rc=$?
check 'a wide bind without a token is refused' 78 "$rc"

# 10 - a busy sender (exit 75) keeps the log and retries.
port=$((port + 1))
rm -rf "$tmp/managed.ndjson"* "$marker"
busy_stub="$tmp/sender-busy.sh"
cat >"$busy_stub" <<'STUB'
#!/bin/sh
echo 'another sender holds the lock' >&2
exit 75
STUB
if start_daemon "$tmp/d10.log" motherduck_token=test AGENT_WAREHOUSE_SPOOL_MAX_BYTES=1 \
	AGENT_WAREHOUSE_SENDER="$busy_stub" AGENT_WAREHOUSE_SPOOL_SEND_RETRY=200; then
	post "$record" >/dev/null
	if wait_for_text "$tmp/d10.log" 'another sender holds'; then ok 'a busy sender is reported as busy'; else bad 'a busy sender was not reported'; fi
	if [ -s "$tmp/managed.ndjson" ]; then ok 'a busy fold keeps the log'; else bad 'a busy fold lost the log'; fi
else
	bad 'busy-sender daemon did not start'
fi
stop_daemon

if [ "$fails" -gt 0 ]; then
	printf '%s managed self-send test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all managed self-send tests passed\n'
