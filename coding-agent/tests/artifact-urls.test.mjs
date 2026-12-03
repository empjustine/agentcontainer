/**
 * @fileoverview artifact-urls.test.mjs — the detector's own coverage: a
 * generated models.json / opencode overlay carries fact-table canonical
 * upstreams, and this verdict must catch the URL forms that are not one (the
 * leftover route form of the deprecated reverse proxy, docs/d108).
 *
 * The subject is a file an operator points at (`node
 * check-canonical-artifacts.mjs <file>`), not a committed artifact: the unit
 * ships none (docs/d282), so the fixtures below are the whole regression set
 * and each one names the shape it stands for.
 *
 * Run: node --test   (discovers tests/*.test.mjs from the repo root)
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const {
	canonicalViolations,
	providerUrlsOf,
} = await import("../check-canonical-artifacts.mjs");
const { readCloudProviders } = await import("../lib/cloud-providers.mjs");

const unitRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
// The test owns the I/O: the module under test takes the table as a value.
const CLOUD_PROVIDERS = readCloudProviders(
	join(unitRoot, "lib/cloud-providers.json"),
);

test("detector rejects an id the fact table does not know", () => {
	const violations = canonicalViolations(
		{
			providers: { "mystery-corp": { baseUrl: "https://mystery.example/v1" } },
		},
		CLOUD_PROVIDERS,
	);
	assert.equal(violations.length, 1);
	assert.match(violations[0] ?? "no violation recorded", /no fact-table upstream/);
});

// The leftover this check exists for (docs/d108): a route-form URL from the
// deprecated reverse proxy is not a fact-table upstream, so it fails — that
// host config dir would point pi at a proxy this fleet no longer runs.
test("detector rejects the deprecated route form", () => {
	const base =
		"https://tlalocayotl.coelacanth-barb.ts.net/00000000-0000-4000-8000-000000000000";
	const violations = canonicalViolations(
		{
			providers: {
				"llama-swap": {
					baseUrl: `${base}/tlalocayotl.coelacanth-barb.ts.net/v1`,
				},
				mistral: { baseUrl: `${base}/api.mistral.ai/v1` },
			},
		},
		CLOUD_PROVIDERS,
	);
	assert.equal(violations.length, 2, violations.join("\n"));
	// The route form's first segment is the destination host — the marker that
	// survives the funnel llama-swap collision (docs/d070 Consequences).
	assert.match(violations[0] ?? "no violation recorded", /fact-table host as a path segment/);
	assert.match(violations[1] ?? "no violation recorded", /not the fact-table upstream/);
});

test("detector rejects an upstream prefix that is not at a path boundary", () => {
	const upstream = CLOUD_PROVIDERS.mistral?.baseUrl;
	assert.ok(upstream, "mistral must stay a fact-table row");
	const violations = canonicalViolations(
		{ providers: { mistral: { baseUrl: `${upstream}-suffixed` } } },
		CLOUD_PROVIDERS,
	);
	assert.equal(violations.length, 1);
	assert.match(violations[0] ?? "no violation recorded", /path boundary/);
});

test("detector accepts a client suffix past the upstream", () => {
	const upstream = CLOUD_PROVIDERS.mistral?.baseUrl;
	assert.ok(upstream, "mistral must stay a fact-table row");
	assert.deepEqual(
		canonicalViolations(
			{ providers: { mistral: { baseUrl: `${upstream}/v1` } } },
			CLOUD_PROVIDERS,
		),
		[],
	);
});

test("detector maps opencode's local to the llama-swap fact row", () => {
	const upstream = CLOUD_PROVIDERS["llama-swap"]?.baseUrl;
	assert.ok(upstream, "llama-swap must stay a fact-table row");
	assert.deepEqual(
		canonicalViolations(
			{ provider: { local: { options: { baseURL: `${upstream}/v1` } } } },
			CLOUD_PROVIDERS,
		),
		[],
	);
	const violations = canonicalViolations(
		{
			provider: {
				local: { options: { baseURL: "https://elsewhere.example/v1" } },
			},
		},
		CLOUD_PROVIDERS,
	);
	assert.equal(violations.length, 1);
	assert.match(violations[0] ?? "no violation recorded", /not the fact-table upstream/);
});

test("a base-url override passes only when this environment names it", () => {
	const override = "https://mistral-mirror.example/v1";
	const doc = { providers: { mistral: { baseUrl: `${override}/v1` } } };
	assert.deepEqual(
		canonicalViolations(doc, CLOUD_PROVIDERS, { MISTRAL_BASE_URL: override }),
		[],
	);
	const violations = canonicalViolations(doc, CLOUD_PROVIDERS, {});
	assert.equal(violations.length, 1, violations.join("\n"));
	assert.match(violations[0] ?? "no violation recorded", /MISTRAL_BASE_URL override/);
});

test("a malformed base-url override is reported, never silently canonical", () => {
	const violations = canonicalViolations(
		{ providers: { mistral: { baseUrl: "https://mistral.example/v1" } } },
		CLOUD_PROVIDERS,
		{ MISTRAL_BASE_URL: "not a url" },
	);
	assert.equal(violations.length, 1, violations.join("\n"));
	assert.match(violations[0] ?? "no violation recorded", /MISTRAL_BASE_URL/);
});

test("providerUrlsOf reads both pi and opencode artifact shapes", () => {
	assert.deepEqual(providerUrlsOf({ providers: { a: { baseUrl: "u" } } }), [
		{ id: "a", url: "u" },
	]);
	assert.deepEqual(
		providerUrlsOf({ provider: { b: { options: { baseURL: "v" } } } }),
		[{ id: "b", url: "v" }],
	);
	assert.deepEqual(providerUrlsOf({}), []);
});
