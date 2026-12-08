#!/bin/sh
# The mistral-vibe reader tests (docs/d167, d221): both persistence generations,
# the per-source report, the store-format gate and the --rm policy. Fixtures
# only — no host in scope carries ~/.vibe — so this file builds each store the
# way its writer does, digests included, and asserts what the reader makes of it.
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"
set -e
UNIT="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$UNIT/agent-warehouse-sync.sh"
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
rows() { if printf '%s' "$2" | grep -q "$3"; then ok "$1"; else bad "$1 (no row matching [$3])"; fi; }

# The unified store exactly as its writer lays it out: CURRENT -> manifest (its
# digest is what the pointer names) -> projection-state plus its chunk run, the
# runtime state and a journal whose records carry the writer's digest chain.
build_unified() { # $1 = save dir, $2 = session id, $3 = store minor
	"$NODE_BIN" - "$1" "$2" "$3" <<'JSEOF'
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const [save, sessionId, minorText] = process.argv.slice(2);
const minor = Number(minorText);
const canonical = (value) => {
	if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
	if (value && typeof value === "object") {
		return (
			"{" +
			Object.keys(value)
				.sort()
				.map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
				.join(",") +
			"}"
		);
	}
	return JSON.stringify(value);
};
const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const writeDoc = (file, value) => {
	const body = canonical(value);
	fs.writeFileSync(file, body + "\n");
	return { path: path.basename(file), sha256: sha(Buffer.from(body)) };
};
const writeChunk = (pool, items, packed) => {
	const body = canonical(items);
	const digest = sha(Buffer.from(body));
	const bytes = Buffer.from(body + "\n");
	fs.writeFileSync(
		path.join(pool, digest + (packed ? ".json.gz" : ".json")),
		packed ? zlib.gzipSync(bytes) : bytes,
	);
	return digest;
};

const sessionRoot = path.join(save, "unified", sessionId);
const generation = "0000000000000001";
const generationRoot = path.join(sessionRoot, "generations", generation);
const pool = path.join(sessionRoot, "chunks");
fs.mkdirSync(generationRoot, { recursive: true });
fs.mkdirSync(pool, { recursive: true });

const sealed = [
	{ id: "a1", index: 0, type: "message", role: "user", created_at: 1767225600000, updated_at: 1767225600000, content: [{ type: "text", text: "hello" }] },
	{ id: "a2", index: 1, type: "tool_call", created_at: 1767225601000, updated_at: 1767225601000, tool_call_id: "t1" },
];
const tail = [
	{ id: "a2", index: 2, type: "tool_result", created_at: 1767225602000, updated_at: 1767225602000, tool_call_id: "t1" },
];
const sealedDigest = writeChunk(pool, sealed, false);
const tailDigest = writeChunk(pool, tail, true);

const projection = writeDoc(path.join(generationRoot, "projection-state.json"), {
	projection_state_version: 1,
	session_id: sessionId,
	snapshot_sequence: 1,
	watermark: 1,
	snapshot: { history: { entries: [] }, session: { id: sessionId } },
});
const runtime = writeDoc(path.join(generationRoot, "runtime-state.json"), {
	session_metadata: { cwd: "/work", parent_session_id: null, root_session_id: sessionId, active_model: "m" },
});
const checkpoint = writeDoc(path.join(generationRoot, "checkpoint.json"), {
	context: { messages: [] },
});
const manifestRecord = writeDoc(path.join(generationRoot, "manifest.json"), {
	manifest_version: 1,
	session_id: sessionId,
	generation,
	created_at: "2026-01-01T00:00:00.000Z",
	snapshot_sequence: 1,
	execution_state: "quiescent",
	checkpoint,
	runtime_state: runtime,
	projection_state: { ...projection, chunks: [sealedDigest, tailDigest] },
	recovery_journal_segment: { path: "journal/0000000000000002.jsonl", first_sequence: 2 },
});
writeDoc(path.join(sessionRoot, "CURRENT"), {
	store_format: "mistral.vibe.unified-session-store/v1",
	store_format_minor: minor,
	session_id: sessionId,
	generation,
	snapshot_sequence: 1,
	manifest_sha256: manifestRecord.sha256,
});

const journal = [
	{ type: "projection_delta", payload: { watermark: 2, delta: [{ op: "append_entry", entry: { id: "a3", index: 3, type: "message", role: "assistant", created_at: 1767225603000, updated_at: 1767225603000 } }] } },
	{ type: "projection_delta", payload: { watermark: 3, delta: [{ op: "replace_entry", id: "a1", entry: { id: "a1", index: 0, type: "message", role: "user", created_at: 1767225600000, updated_at: 1767225604000, content: [{ type: "text", text: "hello again" }] } }] } },
];
fs.mkdirSync(path.join(sessionRoot, "journal"), { recursive: true });
let previous = null;
const lines = journal.map((record, offset) => {
	const header = {
		recovery_journal_record_version: 1,
		sequence: 2 + offset,
		type: record.type,
		previous_record_sha256: previous,
	};
	const body = '{"payload":' + canonical(record.payload) + "," + canonical(header).slice(1);
	const digest = sha(Buffer.from(body));
	previous = digest;
	return canonical({ ...record, ...header, record_sha256: digest });
});
fs.writeFileSync(path.join(sessionRoot, "journal/0000000000000002.jsonl"), lines.join("\n") + "\n");
JSEOF
}

save="$tmp/vibe"
mkdir -p "$save"

# 1 - the legacy generation: meta.json plus one JSON object per line, including a
# tool row with no message_id (the only identities vibe guarantees).
mkdir -p "$save/session_legacy-1"
cat >"$save/session_legacy-1/meta.json" <<'JSON'
{"session_id":"legacy-1","start_time":"2026-01-01T00:00:00Z","parent_session_id":"parent-1","environment":{"working_directory":"/proj"}}
JSON
cat >"$save/session_legacy-1/messages.jsonl" <<'JSON'
{"role":"user","content":"hi","message_id":"m1"}
{"role":"assistant","content":"yo","message_id":"m2"}
{"role":"tool","content":"out","tool_call_id":"t1"}
JSON

# 2 - the unified generation.
build_unified "$save" unified-1 10

out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--vibe-dir "$save" --dry 2>/dev/null)
has 'the report names both vibe sources' "$out" 'source=vibe_legacy sessions=1 entries=3'
has 'the unified store reports its own count' "$out" 'source=vibe_unified sessions=1 entries=4'
has 'the totals include the vibe rows' "$out" 'sessions=2 entries=7'

rows=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--vibe-dir "$save" --print-rows 2>/dev/null)
has 'the legacy session row is source-tagged' "$rows" '"source":"vibe_legacy","kind":"session"'
has 'the legacy session carries its cwd and start' "$rows" '"cwd":"/proj","started_at":"2026-01-01T00:00:00Z"'
has 'a legacy tool row keeps its line order' "$rows" '"seq":3,"store":"legacy"'
if printf '%s' "$rows" | grep -q '"seq":3,"store":"legacy","payload":.*"message_id"'; then
	bad 'a tool row must not invent an id'
else
	ok 'a legacy tool row carries no id'
fi
has 'the unified entry carries its rev' "$rows" '"rev":1767225604000'
has 'the unified entry timestamp is ISO' "$rows" '"ts":"2026-01-01T00:00:00.000Z"'
has 'a repeated entry id keeps an ordinal' "$rows" '"id":"a2#1"'
has 'the journal replace is what lands' "$rows" '"hello again"'

# 3 - the skip set mirrors the harness's own listing rules (docs/d167): an
# unreadable line, a missing metadata file, and an empty log that records no
# empty session, while an empty log that does is read.
mkdir -p "$save/session_broken" "$save/session_nometa" "$save/session_emptyok" "$save/session_emptybad"
printf '%s' '{"session_id":"broken"}' >"$save/session_broken/meta.json"
printf '%s\n' '{"role":"user"' >"$save/session_broken/messages.jsonl"
printf '%s\n' '{"role":"user","content":"x","message_id":"m9"}' >"$save/session_nometa/messages.jsonl"
printf '%s' '{"session_id":"emptyok","total_messages":0}' >"$save/session_emptyok/meta.json"
: >"$save/session_emptyok/messages.jsonl"
printf '%s' '{"session_id":"emptybad","total_messages":3}' >"$save/session_emptybad/meta.json"
: >"$save/session_emptybad/messages.jsonl"
out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	bash "$SCRIPT" --session-dir "$tmp/no-pi" --agent-dir "$tmp/no-pi-agent" \
	--vibe-dir "$save" --dry 2>/dev/null)
has 'an empty log of a recorded empty session is read' "$out" 'source=vibe_legacy sessions=2 entries=3'
skipped=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	"$READER" --vibe-dir "$save" --dry 2>/dev/null)
has 'an unreadable line is reported' "$skipped" 'line 1 is not JSON'
has 'a folder without metadata is reported' "$skipped" 'meta.json and messages.jsonl are required'
has 'an empty log of a recorded non-empty session is reported' "$skipped" 'empty log for a recorded non-empty session'

# 4 - the version gate: a store past the readable minor is refused, not guessed,
# and the refusal names the minor (docs/d167).
gated="$tmp/gated"
mkdir -p "$gated"
build_unified "$gated" unified-2 12
out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	"$READER" --vibe-dir "$gated" --dry 2>/dev/null)
has 'a newer minor is refused' "$out" 'store minor 12 needs a newer reader'
has 'a refused store contributes no rows' "$out" '"vibe_unified":{"sessions":0,"entries":0}'

# 5 - a corrupt chunk is a refusal too: the pool names each file by the digest of
# its uncompressed bytes, so a truncated one cannot be read past.
corrupt="$tmp/corrupt"
mkdir -p "$corrupt"
build_unified "$corrupt" unified-3 10
for chunk in "$corrupt"/unified/unified-3/chunks/*; do
	printf 'x' >"$chunk"
	break
done
out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
	"$READER" --vibe-dir "$corrupt" --dry 2>/dev/null)
has 'a corrupt chunk is refused' "$out" 'is corrupt'
has 'a corrupt store contributes no entries' "$out" '"vibe_unified":{"sessions":0,"entries":0}'

# 6 - the roots are vibe's own: VIBE_HOME is expanded and resolved, and the
# config's save_dir is read when no flag names it (docs/d167).
mkdir -p "$tmp/home/.vibe/logs/session/odd-config"
cat >"$tmp/home/.vibe/config.toml" <<'TOML'
# a comment with a # inside "quoted" text
[session_logging]
save_dir = "~/.vibe/logs/session/odd-config"
TOML
out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/home" \
	"$READER" --print-roots)
has 'the default is the vibe home' "$out" "vibe_home=$tmp/home/.vibe"
has 'the config save_dir wins over the default' "$out" "vibe_save_dir=$tmp/home/.vibe/logs/session/odd-config"
out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/home" \
	VIBE_SESSION_LOGGING__SAVE_DIR="$tmp/env-wins" "$READER" --print-roots)
has 'the environment layer outranks the TOML' "$out" "vibe_save_dir=$tmp/env-wins"

# 7 - --rm: the legacy folder is the unit and is removed past the grace window;
# the unified store is never a candidate (docs/d221).
daemon="$UNIT/agent-warehouse-daemon.sh"
rspool="$tmp/route-spool.ndjson"
port=$((19000 + ($$ % 500)))
AGENT_INGEST_ADDR="127.0.0.1:$port" AGENT_WAREHOUSE_SPOOL="$rspool" \
	bash "$daemon" >"$tmp/daemon.log" 2>&1 &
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
	out=$(env -i PATH="$PATH" AGENT_WAREHOUSE_NODE="$NODE_BIN" HOME="$tmp/nohome" \
		AGENT_WAREHOUSE_RM_GRACE=0 bash "$SCRIPT" --session-dir "$tmp/no-pi" \
		--agent-dir "$tmp/no-pi-agent" --vibe-dir "$save" --route "http://127.0.0.1:$port" --rm)
	has 'the route accepted the vibe rows' "$out" '"accepted": 10'
	if [ -d "$save/session-legacy-1" ]; then
		bad '--rm should remove the legacy session folder as one unit'
	else
		ok '--rm removed the legacy session folder as one unit'
	fi
	if [ -d "$save/unified/unified-1" ]; then
		ok '--rm never removes the unified store'
	else
		bad '--rm removed the unified store'
	fi
	if [ -d "$save/session_emptyok" ]; then
		bad '--rm should remove every fully read legacy folder'
	else
		ok '--rm removed the second legacy folder too'
	fi
	if [ -d "$save/session_broken" ] && [ -d "$save/session_nometa" ]; then
		ok '--rm keeps a folder it could not read'
	else
		bad '--rm removed a folder it could not read'
	fi
else
	bad 'daemon did not start (--rm untested)'
fi
kill "$daemon_pid" 2>/dev/null || true

if [ "$fails" -ne 0 ]; then
	printf '%s test(s) failed\n' "$fails"
	exit 1
fi
printf 'all mistral-vibe reader tests passed\n'
