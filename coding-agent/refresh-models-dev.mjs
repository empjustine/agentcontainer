/**
 * @fileoverview refresh-models-dev.mjs — fetch the models.dev catalog for ONE
 * generation run, into that run's output dir (docs/d191; the prefixed
 * reverse-proxy relay chain of d027/d063 is gone):
 *
 * The chain is upstreamCandidates (route-probe.mjs): the operator's
 * MODELS_DEV_RELAY_URL when set (empty = no fetch at all), else the ONE
 * canonical models.dev URL, reached through the environment proxy
 * (NODE_USE_ENV_PROXY=1, docs/d074). models.dev answers byte-for-byte, so
 * the response is validated exactly like any other catalog download.
 *
 * There is no committed catalog and no fallback to one: the out path is
 * REQUIRED and lives in the run's output dir, which the run deletes. A
 * network error, non-200, invalid JSON, unexpected shape or truncated
 * download advances to the next candidate, and if none delivers this exits 1
 * — the caller (coding-agent/generate.mjs) aborts, because the catalog is
 * where every row's prices, limits and display names come from and a run
 * without it would publish layers that claim otherwise. Proxy env is honored
 * natively by Node (NODE_USE_ENV_PROXY=1, set by ./node-run.sh; docs/d074)
 * — no repo-side dispatcher.
 *
 * Validation is scoped to what the generators consume from the catalog (see
 * coding-agent/generate-pi-coding-agent.mjs): every listed
 * provider must exist with a models map or the payload is rejected. (The
 * former llm-local-inference generators were also consumers until the
 * cloud-relay handoff to estige removed them; the required list
 * keeps its UNION shape so a future consumer needs no edit here.)
 *
 * Usage: node refresh-models-dev.mjs <out>
 *   out is required and must be a path this run owns — normally
 *   $PI_LAYER_DIR/models.dev.api.json, where the generators read it beside the
 *   layers (docs/d191; no env var names it).
 * Env: MODELS_DEV_RELAY_URL — operator's override URL (replaces the
 *   canonical candidate entirely; set to empty to disable the fetch, which
 *   makes this exit 1 rather than fall back to a remembered catalog).
 *
 * Lives in coding-agent/ because its one invoker is coding-agent/generate.mjs
 * (docs/d039, d113): the fetch/validate step is a spawned stage, not a
 * library, so a wedge in the network cannot take the driver down.
 */

import { writeArtifact } from "./lib/artifact.mjs";
import { canonicalizeProviderCatalog } from "./lib/canonical-json.mjs";
import { exitCodeOf, failure } from "./lib/failure.mjs";
import { logError, logInfo, logWarn, setLogTool } from "./lib/log.mjs";
import { upstreamCandidates } from "./route-probe.mjs";

/**
 * ?type=all pins the FULL payload (every provider type): the generators read
 * slices the default view could theoretically drop — google's whole lineup
 * comes from here (catalogOnly, docs/d033). Byte-identical to the bare URL
 * today; the query is the explicit contract, not a behavior change.
 * @type {string}
 */
const RELAY_PATH_AND_QUERY = "/api.json?type=all";

const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Provider entries the generators read from the catalog; each must exist with
 * a models map or the payload is rejected. These are the rows whose lineup
 * comes FROM the catalog: the two ids behind one mixed surface, whose dialect
 * only a listing can describe, so a missing slice leaves them publishing no
 * models at all (docs/d048). A provider an extension serves is deliberately
 * absent — its absence from the catalog costs that extension nothing and must
 * not reject a payload here.
 * @type {readonly string[]}
 */
const REQUIRED_PROVIDERS = ["opencode", "opencode-go"];
/**
 * Reject obviously-wrong payloads (404 HTML, captive portal, truncated
 * download) while tolerating normal catalog growth/shrink over time.
 * @type {number}
 */
const MIN_PROVIDERS = 100;

/**
 * Stop this fetch with the exit code the driver reads (docs/d225): the failure
 * is thrown at the step that knows the reason, never returned for a caller to
 * throw.
 * @param {string} msg static label — the structured detail goes in `fields`
 * @param {Record<string, unknown>} [fields]
 * @returns {never}
 */
function fail(msg, fields) {
	throw failure("models.dev catalog fetch failed — no catalog for this run", 1, {
		reason: msg,
		...fields,
	});
}

/**
 * Fetch one source and return the response, or null on any failure (the
 * caller advances to the next source in the chain).
 * @param {string} url
 * @param {{ via: string }} options
 * @returns {Promise<Response|null>}
 */
async function fetchCatalog(url, { via }) {
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!res.ok) {
			logWarn("models.dev source answered with an error", {
				via,
				url,
				status: res.status,
				statusText: res.statusText,
			});
			return null;
		}
		logInfo("models.dev source answered", { via, url });
		return res;
	} catch (err) {
		logWarn("models.dev source unreachable", {
			via,
			url,
			error: err,
		});
		return null;
	}
}

/**
 * One-shot refresh CLI: walk the fallback chain, validate the payload
 * (REQUIRED_PROVIDERS + MIN_PROVIDERS), write the atomic temp file, and
 * rename it over CATALOG_PATH. Any validation failure is a thrown failure
 * — the previous catalog is never touched (docs/d027's stale-source rule).
 * @returns {Promise<void>}
 */
async function main() {
	setLogTool("coding-agent/refresh-models-dev");
	const out = process.argv[2];
	if (!out) {
		fail("no output path given", { usage: "refresh-models-dev.mjs <out>" });
	}
	let res = null;
	let via = "";
	let url = "";
	for (const candidate of upstreamCandidates(
		"models.dev",
		RELAY_PATH_AND_QUERY,
		process.env.MODELS_DEV_RELAY_URL,
	)) {
		res = await fetchCatalog(candidate, { via: "upstream" });
		via = "upstream";
		url = candidate;
		if (res) {
			break;
		}
	}
	if (!res) {
		fail("no catalog source answered");
	}

	let text;
	try {
		text = await res.text();
	} catch (err) {
		fail("body read failed", { via, url, error: err });
	}

	let catalog;
	try {
		catalog = JSON.parse(text);
	} catch (err) {
		fail("invalid JSON", { via, url, error: err });
	}

	if (
		typeof catalog !== "object" ||
		catalog === null ||
		Array.isArray(catalog)
	) {
		fail("response is not a provider map");
	}
	for (const id of REQUIRED_PROVIDERS) {
		const provider = catalog[id];
		if (
			!provider ||
			typeof provider.models !== "object" ||
			provider.models === null
		) {
			fail(`response missing expected provider '${id}'`);
		}
	}
	const providerCount = Object.keys(catalog).length;
	if (providerCount < MIN_PROVIDERS) {
		fail(
			`unexpectedly small catalog (${providerCount} providers < ${MIN_PROVIDERS})`,
		);
	}

	// Re-serialize the VALIDATED catalog instead of writing the raw response
	// body: models.dev serves the whole catalog as one ~4 MB minified line in
	// its own iteration order, which differs between two fetches of identical
	// data — and the layer's model order follows the catalog's (docs/d050).
	// Canonical ordering keeps two runs' artifacts comparable; the payload
	// itself is the upstream's, untouched.
	writeArtifact(
		out,
		`${JSON.stringify(canonicalizeProviderCatalog(catalog), null, "\t")}\n`,
	);
	logInfo("models.dev catalog written", {
		path: out,
		providers: providerCount,
	});
}

if (import.meta.main) {
	main().catch((error) => {
		// One handler (docs/d225 R3): log once, set the status, return.
		const exitCode = exitCodeOf(error);
		if (exitCode === undefined) {
			logError("models.dev catalog refresh failed", {
				error: String(error?.stack ?? error),
			});
			process.exitCode = 1;
		} else {
			logError(error.message, error.fields ?? {});
			process.exitCode = exitCode;
		}
	});
}
