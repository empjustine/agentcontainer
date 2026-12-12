#!/bin/bash
# The managed append-only route (docs/d291) and the one client.
#
# WHY a live daemon: the contract under test is the ack after an append, the
# server-assigned identity, and the absence of a dedupe drop. A fake handler
# would assert the client's bytes against itself, not against the route.
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -e
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
REPO="$(dirname "$UNIT")"
DAEMON="$UNIT/agent-warehouse-daemon.mjs"
CLIENT="$UNIT/ingest-client.mjs"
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
mkdir -p "$tmp/home"
node_path="$("$REPO/node-run.sh" -p 'process.execPath' 2>/dev/null || command -v node)"
NODE_BIN="$node_path"
port=$((21000 + ($$ % 1000)))
start_daemon() {
	local tries=0 ready i
	while [ "$tries" -lt 5 ]; do
		env -i PATH="$PATH" HOME="$tmp/home" \
			AGENT_INGEST_ADDR="127.0.0.1:$port" \
			AGENT_INGEST_TOKEN=secret \
			AGENT_WAREHOUSE_SPOOL="$tmp/spool.ndjson" \
			AGENT_WAREHOUSE_MANAGED_SPOOL="$tmp/managed.ndjson" \
			AGENT_WAREHOUSE_SPOOL_MAX_BYTES=0 \
			"$NODE_BIN" "$DAEMON" >"$tmp/daemon.log" 2>&1 &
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
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$2], got [$3])"; fi; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing [$3] in [$2])"; fi; }

start_daemon || { echo 'FAIL daemon did not start' >&2; exit 1; }

record='{"source":"atuin","kind":"history","key":"a","payload":{"id":"a"}}'
out=$(printf '%s\n%s\n' "$record" "$record" |
	"$NODE_BIN" "$CLIENT" --route "http://127.0.0.1:$port" --token secret --producer test)
check 'the client accepts a duplicate record twice' 2 "$(printf '%s' "$out" | jq -r '.accepted')"
check 'the managed log holds both records' 2 "$(wc -l <"$tmp/managed.ndjson")"
check 'each appended record carries its own identity' 2 \
	"$(jq -r '.append.id' "$tmp/managed.ndjson" | sort -u | wc -l)"
check 'the managed record keeps the source payload' 'atuin' \
	"$(head -1 "$tmp/managed.ndjson" | jq -r '.source')"

out=$(printf '%s\n' "$record" |
	"$NODE_BIN" "$CLIENT" --route "http://127.0.0.1:$port" --token secret)
check 'a replay is appended again, not deduped' 3 "$(wc -l <"$tmp/managed.ndjson")"
check 'the replay reports its append' 1 "$(printf '%s' "$out" | jq -r '.accepted')"

legacy='{"source":"pi","kind":"entry","session_id":"s","id":"e","payload":{}}'
first=$(curl -sS -X POST -H 'content-type: application/json' -H 'x-ingest-token: secret' \
	--data-binary "[$legacy]" "http://127.0.0.1:$port/ingest/session")
second=$(curl -sS -X POST -H 'content-type: application/json' -H 'x-ingest-token: secret' \
	--data-binary "[$legacy]" "http://127.0.0.1:$port/ingest/session")
check 'the legacy route still accepts the first row' 1 "$(printf '%s' "$first" | jq -r '.accepted')"
check 'the legacy route still answers a replay as a duplicate' 1 "$(printf '%s' "$second" | jq -r '.duplicates')"
check 'legacy and managed logs are separate' 1 "$(wc -l <"$tmp/spool.ndjson")"

status=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
	--data-binary "{\"records\":[{\"source\":\"\",\"kind\":\"history\"}]}" \
	"http://127.0.0.1:$port/ingest/v1")
check 'a managed post without a token is rejected' 401 "$status"
status=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
	-H 'x-ingest-token: secret' \
	--data-binary "{\"records\":[{\"source\":\"\",\"kind\":\"history\"}]}" \
	"http://127.0.0.1:$port/ingest/v1")
check 'the v1 route validates source and kind' 400 "$status"
check 'a rejected record writes nothing' 3 "$(wc -l <"$tmp/managed.ndjson")"

# The atuin reader is the managed producer; it reads history.db with node:sqlite
# and posts through the same client. The fold plan is the next slice, so this
# asserts the ingress record, not a warehouse row.
"$NODE_BIN" - "$tmp/history.db" <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec("create table history(id text primary key, timestamp integer, command text)");
db.prepare("insert into history values(?,?,?)").run("atuin-entry", 1712345678901000000n, "ls");
db.close();
JS
out=$(AGENT_WAREHOUSE_ROUTE="http://127.0.0.1:$port" AGENT_INGEST_TOKEN=secret \
	ATUIN_WAREHOUSE_CURSOR_DIR="$tmp/cursor" \
	bash "$UNIT/atuin-warehouse-sync.sh" --managed "$tmp/history.db")
check 'the atuin reader posts through the managed client' 1 "$(printf '%s' "$out" | jq -r '.accepted')"
check 'the atuin row reaches the managed log' 4 "$(wc -l <"$tmp/managed.ndjson")"
check 'the managed record names its atuin source' atuin \
	"$(tail -1 "$tmp/managed.ndjson" | jq -r '.source')"
check 'the atuin key is the source id' atuin-entry \
	"$(tail -1 "$tmp/managed.ndjson" | jq -r '.key')"
check 'the exact timestamp survives as text' 1712345678901000000 \
	"$(tail -1 "$tmp/managed.ndjson" | jq -r '.payload.timestamp')"

out=$(AGENT_WAREHOUSE_ROUTE="http://127.0.0.1:$port" AGENT_INGEST_TOKEN=secret \
	ATUIN_WAREHOUSE_CURSOR_DIR="$tmp/cursor" \
	bash "$UNIT/atuin-warehouse-sync.sh" --managed "$tmp/history.db")
check 'a second reader run sends nothing after the cursor' 0 "$(printf '%s' "$out" | jq -r '.accepted')"
check 'the cursor prevents a duplicate managed row' 4 "$(wc -l <"$tmp/managed.ndjson")"


if [ "$fails" -gt 0 ]; then
	printf '%s managed ingest test(s) FAILED\n' "$fails" >&2
	exit 1
fi
printf 'all managed ingest tests passed\n'
