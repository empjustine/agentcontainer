---
title: "Repo review findings — estige / datalakehouse / git (2026-12-22)"
---

# Repo review findings — 2026-12-22

Temporary artifact. Three read-only reviews: estige security, datalakehouse/sbex-lakehouse
implementation, git/ MCP server and client. Full detail preserved here; fixes in progress.

## Fix status (2026-12-22)

Landed, with tests:

- **estige — cross-principal session kill** (`exchangestream.go`, `h2windowed.go`): `accept`
  no longer returns the victim session for the caller to close; a key mismatch is only the
  camouflage 404 and the session survives. `TestWindowedSessionAdmission` now pins that a
  foreign-key refusal does not destroy the named session.
- **estige — DNS-resolved bogon egress bypass** (`egress.go`): `dialValidated` refuses every
  resolved address that is a guaranteed bogon (unmapped, before the operator's table), with a
  new `guaranteedBogonError` → `target-bogon` reason. The suite swaps the check off in
  `TestMain` beside the resolver swap (its upstreams are loopback); `TestDialValidatedGuarantee`
  pins the real predicate with a fake resolver. Subtlety: the resolver reports IPv4 v4-in-6,
  and the guaranteed set contains the whole mapped block — resolved addresses must be unmapped
  before the check or every routable IPv4 answer is refused.
- **git/ — VBS manifest path traversal + deletion** (`vbs-mirror-all.mjs`): identity components
  (`org`/`slug`/`repo`) must be plain path segments or the row is refused; `mirrorOne` refuses
  an existing non-directory or symlink at the target instead of clone-then-`rmSync` (the old
  `[ -d ]` shell parity deleted pre-existing files). Three new tests pin escape refusal,
  file preservation and symlink refusal.
- **git/ — migration ref deletion** (`migrate-to-bare.mjs`): `dropRemoteTrackingRefs` drops
  only remote-tracking refs whose commits heads/tags still reach (the rest are kept and
  logged, and every step fails safe); `--delete-originals` now requires `refsRepresented` —
  every source ref present at the same tip or reachable in the mirror — before the source is
  removed. A new end-to-end test converts a clone with an unmerged remote-tracking branch and
  proves the commits survive source deletion.

## Summary

| Area                                                    | High | Medium | Low | Total |
| ------------------------------------------------------- | ---- | ------ | --- | ----- |
| (a) `estige` — security                                 | 2    | 7      | 0   | 9     |
| (b) `datalakehouse` + `sbex-lakehouse` — implementation | 11   | 22     | 3   | 36    |
| (c) `git/` — MCP server and client                      | 8    | 12     | 1   | 21    |

## (a) estige — security

### High

1. **Cross-principal session kill** — `exchangestream.go:145-151`, `h2windowed.go:127-128`:
   on a key mismatch, `accept` returns the existing session and `serveH2Window` closes it. An
   admitted relay B who knows victim A's trace ID (visible in `Traceparent`) can close A's
   session without A's key. A failed auth must never mutate another principal's state — return
   the camouflage 404 and leave the session alone.
2. **Guaranteed-bogon egress bypass via DNS** — `egress.go:268-286,332-354`:
   `isGuaranteedBogon` is applied only to IP literals; a hostname resolving to `127.0.0.1`
   passes `dialValidated` under the default empty deny list. Re-check bogons after resolution,
   before allow/deny exceptions.

### Medium

3. Client-supplied `X-Estige-Session` IDs can overwrite resume state
   (`tunnelserver.go:205,566-568`, `logging.go:349-359`). Mint server-side unique resume IDs;
   atomically reject duplicates; reject all-zero IDs.
4. WebSocket outer TLS handshake has no effective timeout (`websocket.go:169,184-188`,
   `relaychain.go:358-370`). `wsDial` calls `dialTLS` before setting the 10s deadline; caller
   contexts carry no deadline. Derive a bounded handshake context inside `dialTLS`.
5. Unbounded `ReadMIMEHeader` allocation in manual HTTP handshakes (`websocket.go:228`,
   `relaychain.go:244`). `textproto.Reader.ReadMIMEHeader` has no total header-byte/count
   limit. Use a bounded reader or `http.ReadResponse` over a limited reader.
6. Self-chain protection omits `-L` listeners and DNS aliases (`relaynode.go:202-203,275-292`,
   `main.go:598`, `forwarding.go:147-154`). Parse forwards before validation; include every
   owned listener; resolve aliases.
7. Dial-budget cancellation starves future dials (`relaynode.go:427-456,1226,1314`,
   `forwarding.go:147-154`). `pace` advances `b.next` before waiting and never rolls back on
   cancel; SOCKS/`-L` pass the process `runCtx` instead of a per-connection context.
8. URL userinfo credentials logged and exported to OTel (`main.go:324-337`, `forward.go:47-75`,
   `relaynode.go:630-639`, `otel.go:135-139`). `accessURI` copies `URL.User`; `user:password@`
   lands in logs and OTLP output. Strip/redact `URL.User`.
9. No global exit-session limit for WebSocket and unbounded-POST carriers
   (`tunnelserver.go:540,554`, `resume.go:51`, `exchangestream.go:39`). `maxExchangeSessions`
   caps only windowed sessions. Enforce a global cap with per-principal quotas.

Checked OK: admission signature binding, cert pinning, inner mTLS, key-file permissions,
frame caps, argv-based exec, no hardcoded creds or backdoors.

## (b) datalakehouse + sbex-lakehouse — implementation

Dominant theme: **fail-open acknowledgement paths** — several places treat an empty, malformed,
or failed operation as success and then delete the source data.

### High

1. `managed-warehouse-fold.mjs:768,801` — a `readFileSync()` failure becomes `content = ""`,
   and the tail is then deleted as an empty consumed file; a transient read error destroys the
   only spool copy.
2. `managed-warehouse-fold.mjs:415-417,606-620` — `accountGain()` succeeds on
   null/empty output; staging cleared and spool deleted with rows never inserted.
3. `warehouse-pg.py:243-313,361-363` — JSON plan fields (target, column types, expressions)
   interpolated directly into SQL; a crafted plan can inject warehouse statements.
4. `harness-warehouse-sync.mjs:487-493` — prefix-regex route guard accepts
   `http://127.0.0.1:8787@evil.example`, leaking `x-ingest-token` off-loopback.
5. `atuin-warehouse-sync.mjs:326-328` — ingest token passed as `--token` argv (visible in the
   process list). Pass through the inherited environment instead.
6. Firefox extension: unserialized queue read-modify-write (`queue.mjs:230-279,326-340`),
   any-2xx-counts-as-ack (`wire.mjs:292-300`), rejected batches acked without checkpoint
   (`background.mjs:337-352`, `history.mjs:253-264`).
7. `ingest-client.mjs:174-181,224-239`, `atuin-read.mjs:287-296`,
   `harness-warehouse-sync.mjs:529-550` — missing `accepted` in ack bodies defaults to full
   chunk length; cursors advance and source files are removed anyway.
8. `sbex-lakehouse SessionSpool.java:96-145`, `SessionIngest.java:52-65` — append channel open
   while the request body is parsed; rotation can redirect writes to an old inode; concurrent
   batches share a stale starting size; one refused batch can truncate another's rows.
9. `sbex-lakehouse SlurpIngest.java:72-143` — envelope validation incomplete: `{}` accepted,
   trailing tokens not checked, field order wrongly significant.
10. `browse-daemon.py:402-420`, `SlurpIngest.java:249-263` — title UPSERT overwrites known
    titles despite the documented never-overwrite rule; ignores `src`/`key` identity.
11. `browse-daemon.py:543-645`, `SlurpIngest.java:72-86` — records commit before the stream
    sequence mark in a second transaction; violates the one-batch/one-transaction contract.

### Medium (selection)

- `managed-warehouse-fold.mjs:77-79,710` — synthetic IDs hash the raw NDJSON line, not
  canonical JSON (d221 contract).
- `managed-warehouse-fold.mjs:309-336` — `--backfill-hash --dry` still executes DDL; not
  read-only, runs without the sender lock.
- `managed-warehouse-fold.mjs:312-323` — backfill omits `mdw.atuin.history` despite d289.
- `managed-warehouse-fold.mjs:380,657,768` — the "streamed" fold reads entire spool/logs into
  memory.
- `warehouse-support.mjs:142-183` — mkdir lock reclaim window; documented kernel `flock` path
  never used.
- `managed-ingest-daemon.mjs:228-234`, `SessionSpool.java:230-234` — re-fold threshold uses
  byte delta; appends during a fold can wait indefinitely.
- `managed-ingest-daemon.mjs:302-307` — `fs.writeSync()` byte count ignored before fdatasync
  and the 200 ack.
- `harness-warehouse-sync.mjs:508-549` — route-specific producer batches only by bytes, no row
  ceiling; bypasses the shared client retry.
- `harness-read.mjs:1006,1020,1026` — store paths joined without containment checks; `..`
  escapes the generation root.
- `cold-export.mjs:38-40,184-241` — `fail()` calls `process.exit()` inside the try; bypasses
  cleanup, leaving `.staging-*` dirs.
- `browse-daemon.py:1372-1380`, `PromnesiaService.java:204-240` — visited fallback selects
  docs from any owner despite the owner-0 contract; prefix predicate lacks a path boundary.
- `browse-daemon.py:1306-1325` — PDF text ceiling checked only after full output collected.
- `Moments.java:30-39,88-94` — `xxx` offset pattern emits `Z` at zero offset, violating the
  numeric-offset wire contract.
- `HisterService.java:189-229` — `add()` reads via the reader pool inside a writer
  transaction; concurrent captures lose `add_count` updates.
- `SurfaceFilter.java:134-140` — `/actuator/` allowed on every listener including the
  managed-ingest surface.
- `SurfaceFilter.java:116,181-190`, `Bodies.java:31-32` — filter errors lack RFC 9457 advice;
  payload-limit errors converted to 400.
- `PromnesiaService.java:121-137` — streaming writes the envelope before executing the query;
  a store failure can produce a truncated 200 logged as success.
- `SearchController.java:39-54` — Promnesia `url` branch only on the Promnesia listener.
- `PdfText.java:105` — PDF child inherits full env/cwd/fs/network.
- `browse-daemon.py:675-681` — `load_rules()` always returns `aliases: {}`, losing the
  Java-imported alias map.

### Low

- `cold-export.mjs:231-236` — manifest omits table ordering.
- `CanonicalUrl.java:183-193` vs `cannon.py _yc` — first vs last duplicate query parameter.
- `JsJson.java:20-23,69-71` — extreme-double formatting differs from ECMAScript despite the
  byte-compatibility claim.

Well-built: bound parameters in browse SQL, no unsafe deserialization, server-side append IDs,
row-based slurp dedupe, golden tests for the canonicaliser/JSON.

## (c) git/ — MCP server and client

### High

1. **VBS manifest path traversal + deletion** — `vbs-mirror-all.mjs:278-303,485-506`:
   unvalidated manifest components flow into `join(dest, …)`; `..` escapes dest and the
   clone-failure `rmSync(recursive)` deletes the resolved path. Existing regular files at
   mirror targets are also removed.
2. **Forge URL/path containment gaps** — `lib/forge-remotes.mjs:56-64,104-169,233-235`,
   `forge-mirror.mjs:273-330,453-474`, `lib/farm-posture.mjs:497-510`: `foo_.._123` yields
   `projectSlug == ".."` → target `foo/../repo.git`; HTTPS parser does not enforce `https:`;
   `resolveRepo()` follows symlinks; containment is lexical, not realpath.
3. **Migration deletes refs then the only copy** — `migrate-to-bare.mjs:141-150,303,319-365`:
   `dropRemoteTrackingRefs()` deletes all `refs/remotes/*` (possibly the sole refs for some
   branches); fsck does not compare ref sets; `--delete-originals` then removes the source.
4. **Fold-back prunes with unmirrored refs + cleanliness race** — `fold-back.mjs:395-455,575-601,612-639`:
   `mirrorProblems()` checks only `refs/heads` and `refs/tags`; worktree status checked several
   operations before `rmSync()`/`reset --hard`.
5. **`apply-patches` aborts another's in-progress `git am`** — `apply-patches.mjs:149-150,193-213`.
6. **Farm Git env not scrubbed** — `lib/farm-posture.mjs:217-235`, `farm-tool.mjs:916-922`:
   inherits `GIT_DIR`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`; no `--no-ext-diff`/`--no-textconv`.
7. **Shared `/tmp` lock paths → symlink clobbering** — `lib/farm-lock.mjs:32-45,96-106`,
   `farm-lock.sh:120,177`.
8. **`local-changes`/`audit` report "clean" on failed probes** — `local-changes.mjs:154-174,224-305,350-355`,
   `audit.mjs:184-194` — unsafe ahead of archiving/deletion.

### Medium

- Clone URLs permit Git-option injection (missing `--` end-of-options) — `vbs-mirror-all.mjs:293-296`,
  `migrate-to-bare.mjs:271-279`, `lib/git-core.mjs:157`.
- `upsert_repo` ignores the selected farm root — `farm-tool.mjs:1002-1031,1184`.
- Existing mirrors pruned without origin comparison — `forge-mirror.mjs:453-474,543-575`.
- `Number(raw)` accepts NaN/Infinity → infinite retries or silent no-op sweeps — `lib/cli.mjs:111-115`.
- Retry classification retries hard auth/cert failures — `lib/retry.mjs:20-43`.
- Read-side caps are not hard resource bounds — `lib/farm-posture.mjs:118-127,234,584-618`.
- Credentials in URLs logged verbatim — `maintain-mirrors.mjs:294-334`, `forge-mirror.mjs:353-364`.
- Mutation lock fails open when `flock` unavailable — `farm-lock.sh:101-107`.
- Lock holder status writes race — shared fixed `.status.tmp` — `lib/farm-lock.mjs:91-115`.
- `farm-tool` emits `ok:true` after Git failures — `farm-tool.mjs:197-203,486-495,947-966`.
- Staging/artifact publication not concurrency-safe — `export-patches.mjs:211-268`, `lib/artifact.mjs:43-46`.
- `search-references serve` constructs invalid container args — `search-references.mjs:122-132,317-325`.

### Low

- The MCP server itself is absent — `farm-tool.mjs` is a positional CLI with no JSON-RPC
  `tools/list`/`tools/call` (README acknowledges).

Well-built: argv-based process spawning, no shell-string interpolation, no force-pushes,
fold-back's dry-run default, retry backoff/jitter.
