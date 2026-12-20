# TODO — pi-synthetic-provider

Open items, in the order they can be worked. Each states what is blocked, what
"done" looks like, and what is already verified so a future session does not
re-derive it.

## 1. Host-side verification of the extension

**Mostly CLOSED.** `@earendil-works/pi-coding-agent@1.4.0` is npm-installable,
so the provider contracts are checked against the real packages, and
`tests/pi-synthetic-provider.test.mjs` imports and RUNS the real entry point, feeding
every registered row through `calculateCost` and `getSupportedThinkingLevels`.
See `README.md` → "Checked against pi 1.4.0" for the two contracts that check
corrected.

### Still open — correctness verification and OTel follow-up

1. **Real-turn behavior.** The extension is mostly proven "working enough":
   beyond a smoke test, features have already been delivered in live
   coding-agent operation. Correctness is still not fully verified — confirm the
   display name renders, the TIER id (not the target id) is what gets sent, and
   tool-call, image and `syn:*` paths behave as intended.
2. **The refresh path at runtime.** `ModelsStoreEntry.stored.models` is pi's
   `readonly AnyModel[]` — a different shape from the
   `ProviderModelConfig[]` this extension returns — and `fromStore()` hands
   that shape back on the offline path. Confirm pi normalizes it, and that a
   refresh which omits a row does not disturb a session using that model.
3. **Auth + wire.** `authHeader: true` against the real endpoint. **Auth is
   VERIFIED live**: `GET /openai/v1/models` and a
   `POST /openai/v1/chat/completions` turn both returned 200 with
   `Authorization: Bearer $SYNTHETIC_API_KEY`. The key reaches this sandbox
   through `run.sh`'s `workload_env_allowlist` intact (non-empty — the
   silent-drop mode the allowlist comment warns about did not fire); check the
   env before blaming the vault. The service also offers an Anthropic-compatible
   surface (`/anthropic/v1/messages`) which the fleet does not use and this
   folder deliberately does not offer — one surface, one wire.
4. **OTel follow-up — researched; implementation open.** The bundled Bun
   release can carry extension-level telemetry without switching to the Node
   package, while native internal `pi.ai.request` spans still need a host
   adapter hook. See `docs/d298-pi-coding-agent-otel-instrumentation.md`; it
   does not block the current working-enough use.
5. ~~**Type-check `index.ts` for real.**~~ **CLOSED.** The folder carries
   `@earendil-works/pi-coding-agent@1.6.1` as an exact devDependency (pnpm, one
   store copy across the six folders) and the entry — now `index.mjs` — is inside
   the `tsconfig.json` program: the package `typecheck` script (via `./lint.sh`) checks the registration, and
   `merge.mjs` returns pi's own `ProviderModelConfig`, so the emitted model shape
   is checked against the host schema instead of a hand-written typedef.
   `tsconfig.json` lost its `pi-*/index.ts` exclusion; the executed test keeps
   its separate value (it runs the entry, which a type pass cannot).

## 2. The mirror-dependent questions — RESOLVED (mirror now mounted)

**BOTH ANSWERED.** The farm is at `~/Downloads/references/github.com/` (bare
mirrors, read with `git -C <path> …` — note the path has `.com`: the
`references/github/` directory the older `../docs/d043-cross-repo-reference-search.md`/`d044` wording
points at holds only `webrecorder`).

1. **The catwalk cache-field pairing — NEITHER SIDE IS WRONG.** catwalk's own
   schema is explicit (`CRUSH.md`: `cost_per_1m_in_cached` = cache
   **creation/write** price, `cost_per_1m_out_cached` = cache **read** price;
   same in `cmd/vercel/main.go`). So `../coding-agent/generate-pi-coding-agent.mjs`'s
   pairing `cache_read ← cost_per_1m_out_cached` / `cache_write ←
   cost_per_1m_in_cached` is correct — it only _looks_ crossed relative to the
   naive field names ("out" suggests output, but cached tokens are input-side).
   No fix owed to the sibling runner.
2. **`aliou/pi-synthetic-provider` as a cross-check.** Mirror copy present
   (`github.com/aliou/pi-synthetic-provider.git`, tip `@0.30.0`). Already read (live
   clone) for the `authHeader`/Bearer detail and the "the provider's own
   listing is authoritative" idea; nothing was copied. Worth re-reading only if
   a runtime surprise turns up — that repo tracks pi closely and is the
   cheapest witness of a WORKING registration.

## 3. The seam into `coding-agent/` — CLOSED (legacy generators)

The generators under `../coding-agent/` are legacy code and no longer own a
`synthetic` row (docs/d239's Status); this folder is the provider's one source.
No seam or generator registration is owed.

## 4. Smaller polish

- **`infinite:*` tiers — CLOSED, the filter stays.** Probed live with the
  fleet's key: a non-streamed call returns **400** ("Infinite models require
  streaming"), and the same call with `stream: true` returns **402** —
  _"Infinite models require an active Big plan subscription. Upgrade at
  https://synthetic.new/billing"_. The key authenticates fine (§1.3) but lacks
  the subscription tier, so `UNSUPPORTED_ID_PREFIXES` is not a gap to fill
  later — it is the correct behavior for this key level. Revisit only if the
  fleet ever holds a Big-plan key. Two wire facts for that day: the family
  REQUIRES `stream: true` even before billing matters, and the authoritative
  docs are at `https://synthetic.new/docs` **behind a login** — not mirrored
  in `~/Downloads/references` (no synthetic org in the farm, unlike
  `cline/cline` or `anomalyco/opencode`), so the 402's own error body is the
  cheapest offline citation.
- **`--check` in CI — CLOSED, nothing to check.** There is no committed artifact
  to compare; `refreshModels` is the only source and `generate` is the stub
  entrypoint (docs/d190, docs/d273).
- **Seed format versioning — CLOSED, no seed exists.** The extension registers no
  lineup and parses no seed; the cache-only phase uses pi's own persisted store
  (docs/d190's amendment).
