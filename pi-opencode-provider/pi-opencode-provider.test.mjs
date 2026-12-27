/**
 * @fileoverview pi-opencode-provider.test.mjs — tests for the folder: the two
 * listings (sources.mjs), the shaping rules (merge.mjs) and the extension
 * entry.
 *
 * Everything here works on plain records or injects its own `fetch`, so the
 * suite needs no network and no key. It pins RULES rather than today's lineup:
 * a lineup assertion would fail on every provider rotation and teach nothing,
 * while these rules — which surface a row is routed to, when a thinking map
 * exists, what a tier costs — are what a vendor change breaks.
 *
 * Run: node --test   (from this folder — discovers *.test.mjs)
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
	baseUrl,
	fetchListing,
	listingUrl,
	onOrigin,
	originFromEnv,
	persistLineup,
	storedLineup,
	storeFingerprint,
	storeIsFresh,
	surfacesFromEnv,
} = await import("./sources.mjs");
const {
	costFor,
	effortValues,
	inputFor,
	shapeListing,
	shapeRow,
	surfaceFor,
	thinkingLevelMapFor,
	toExtensionModel,
} = await import("./merge.mjs");

// The two rows the entry registers, pinned as literals: an independent copy of
// what sources.mjs derives, so an id, key env, path or origin edit there cannot
// pass silently (docs/d024/d070).
const FACTS = [
	{
		providerId: "opencode-zenf",
		apiKeyEnv: "OPENCODE_ZEN_API_KEY",
		baseUrlEnv: "OPENCODE_ZEN_BASE_URL",
		listing: "https://opencode.ai/inference/v1/models",
		base: "https://opencode.ai/inference/openai/v1",
	},
	{
		providerId: "opencode-gof",
		apiKeyEnv: "OPENCODE_GO_API_KEY",
		baseUrlEnv: "OPENCODE_GO_BASE_URL",
		listing: "https://opencode.ai/inference/go/v1/models",
		base: "https://opencode.ai/inference/go/openai/v1",
	},
];

/**
 * One listing row; every field overridable so a test names only its own
 * concern.
 * @param {{[K in keyof import("./sources.mjs").Row]?: unknown}} overrides
 * @returns {import("./sources.mjs").Row}
 */
const row = (overrides) =>
	/** @type {import("./sources.mjs").Row} */ ({
		id: "test-model",
		name: "Test Model",
		type: "chat",
		limit: { context: 200_000, output: 32_000 },
		cost: {
			text: {
				input: { price: 1, cache: { read: 0.1, write: 1.25 } },
				output: { price: 2 },
			},
		},
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { reasoning: { supported: true, effort: ["none", "low", "high"] } },
		api: {
			"chat-completions": {
				base_url: "https://opencode.ai/inference/openai/v1",
				sdk: { aisdk: "@ai-sdk/openai-compatible" },
			},
		},
		recommended_api: "chat-completions",
		...overrides,
	});

/**
 * A fetch stub that answers with one payload. Typed through `unknown` because
 * the shape is a deliberate subset of `Response`.
 * @param {unknown} payload
 * @param {{status?: number}} [init]
 */
const answer = (payload, init = {}) =>
	/** @type {typeof fetch} */ (
		/** @type {unknown} */ (
			async () => ({
				ok: (init.status ?? 200) < 400,
				status: init.status ?? 200,
				json: async () => payload,
			})
		)
	);

/** @returns {import("./sources.mjs").ResolvedSurface} */
const zen = () => /** @type {import("./sources.mjs").ResolvedSurface} */ (surfacesFromEnv({})[0]);

/* ------------------------------- the table --------------------------------- */

test("the two providers, their key envs and their listings are the pinned rows", () => {
	const rows = surfacesFromEnv({});
	assert.equal(rows.length, FACTS.length);
	for (const [i, fact] of FACTS.entries()) {
		const surface = /** @type {import("./sources.mjs").ResolvedSurface} */ (rows[i]);
		assert.equal(surface.providerId, fact.providerId);
		assert.equal(surface.apiKeyEnv, fact.apiKeyEnv);
		assert.equal(surface.baseUrlEnv, fact.baseUrlEnv);
		assert.equal(listingUrl(surface), fact.listing);
		assert.equal(baseUrl(surface), fact.base);
	}
});

test("the origin override is a prefix replacement, so every surface moves", () => {
	const [zenRow, goRow] = surfacesFromEnv({
		OPENCODE_ZEN_BASE_URL: "https://proxy.example/oc/",
		OPENCODE_GO_BASE_URL: "https://proxy.example/oc-go",
	});
	assert.equal(
		listingUrl(/** @type {any} */ (zenRow)),
		"https://proxy.example/oc/inference/v1/models",
	);
	assert.equal(
		baseUrl(/** @type {any} */ (goRow)),
		"https://proxy.example/oc-go/inference/go/openai/v1",
	);
	// The Messages and Responses rows sit on other paths of the same origin, and
	// they move with it — a base the paths were appended to would leave them on
	// opencode.ai, which is the failure this rule exists for.
	assert.equal(
		onOrigin("https://opencode.ai/inference/anthropic/v1", /** @type {any} */ (zenRow)),
		"https://proxy.example/oc/inference/anthropic/v1",
	);
});

test("a base URL off the canonical origin is left where the vendor put it", () => {
	assert.equal(
		onOrigin("https://elsewhere.example/v1", zen()),
		"https://elsewhere.example/v1",
	);
});

test("an override that is not an absolute http(s) URL throws at load", () => {
	assert.throws(
		() => originFromEnv("OPENCODE_ZEN_BASE_URL", { OPENCODE_ZEN_BASE_URL: "ftp://x" }),
		/OPENCODE_ZEN_BASE_URL is not an absolute http\(s\) URL/,
	);
	assert.throws(
		() => originFromEnv("OPENCODE_ZEN_BASE_URL", { OPENCODE_ZEN_BASE_URL: "not a url" }),
		/OPENCODE_ZEN_BASE_URL is not an absolute http\(s\) URL/,
	);
	assert.equal(originFromEnv("OPENCODE_ZEN_BASE_URL", { OPENCODE_ZEN_BASE_URL: "" }), "https://opencode.ai");
});

/* -------------------------------- the read --------------------------------- */

test("the listing is read with the key as a bearer token", async () => {
	/** @type {any} */
	let seen;
	await fetchListing({
		surface: zen(),
		env: { OPENCODE_ZEN_API_KEY: "sk-test" },
		fetchImpl: /** @type {any} */ (
			async (/** @type {string} */ url, /** @type {any} */ init) => {
				seen = { url, init };
				return { ok: true, status: 200, json: async () => ({ data: [row({})] }) };
			}
		),
	});
	assert.equal(seen.url, "https://opencode.ai/inference/v1/models");
	assert.equal(seen.init.headers.Authorization, "Bearer sk-test");
});

test("a read without a key throws instead of answering the unfiltered catalog", async () => {
	await assert.rejects(
		() => fetchListing({ surface: zen(), env: {} }),
		/OPENCODE_ZEN_API_KEY is unset/,
	);
});

test("a non-2xx answer, a missing data array and an empty list all throw", async () => {
	await assert.rejects(
		() =>
			fetchListing({
				surface: zen(),
				env: { OPENCODE_ZEN_API_KEY: "k" },
				fetchImpl: answer({}, { status: 401 }),
			}),
		/opencode-zenf: model listing answered 401/,
	);
	await assert.rejects(
		() =>
			fetchListing({
				surface: zen(),
				env: { OPENCODE_ZEN_API_KEY: "k" },
				fetchImpl: answer({ object: "list" }),
			}),
		/no data array/,
	);
	// An invalid key answers 200 with an empty list: "no models for you" must
	// reach pi as a failed refresh, never as a healthy empty provider.
	await assert.rejects(
		() =>
			fetchListing({
				surface: zen(),
				env: { OPENCODE_ZEN_API_KEY: "k" },
				fetchImpl: answer({ data: [] }),
			}),
		/no usable rows/,
	);
});

test("rows without a string id are skipped, not published", async () => {
	const rows = await fetchListing({
		surface: zen(),
		env: { OPENCODE_ZEN_API_KEY: "k" },
		fetchImpl: answer({ data: [{ id: "a" }, { id: 7 }, { name: "no id" }, { id: "b" }] }),
	});
	assert.deepEqual(
		rows.map((r) => r.id),
		["a", "b"],
	);
});

test("the request signal composes the caller's cancellation with the deadline", async () => {
	const controller = new AbortController();
	/** @type {AbortSignal|undefined} */
	let seen;
	await fetchListing({
		surface: zen(),
		env: { OPENCODE_ZEN_API_KEY: "k" },
		signal: controller.signal,
		fetchImpl: /** @type {any} */ (
			async (/** @type {string} */ _url, /** @type {any} */ init) => {
				seen = init.signal;
				return { ok: true, status: 200, json: async () => ({ data: [row({})] }) };
			}
		),
	});
	assert.ok(seen, "fetch was called with a signal");
	assert.notEqual(seen, controller.signal, "composed, so the ceiling rides along");
	assert.equal(seen?.aborted, false);
	controller.abort();
	assert.equal(seen?.aborted, true, "the caller's abort reaches the request");
});

/* --------------------------------- shaping --------------------------------- */

test("a row is routed to the surface pi speaks, recommended first", () => {
	const mixed = row({
		api: {
			"generate-content": { base_url: "https://opencode.ai/inference/google/v1beta" },
			interactions: { base_url: "https://opencode.ai/inference/google/v1beta" },
			responses: { base_url: "https://opencode.ai/inference/openai/v1" },
		},
		recommended_api: "interactions",
	});
	// `interactions` has no pi adapter, so the next surface pi DOES speak wins in
	// the listing's own order — never a reroute onto a dialect the row does not
	// carry. That is exactly what makes the Gemini rows usable: their pair is
	// `interactions` + `generate-content`.
	assert.deepEqual(surfaceFor(mixed, zen()), {
		api: "google-generative-ai",
		baseUrl: "https://opencode.ai/inference/google/v1beta",
	});
	assert.deepEqual(
		surfaceFor(
			row({
				api: { interactions: { base_url: "https://opencode.ai/inference/google/v1beta" }, responses: { base_url: "https://opencode.ai/inference/openai/v1" } },
				recommended_api: "interactions",
			}),
			zen(),
		),
		{ api: "openai-responses", baseUrl: "https://opencode.ai/inference/openai/v1" },
		"a row with no other surface pi speaks falls to the next one it does",
	);
	assert.equal(
		surfaceFor(row({ recommended_api: "messages", api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } } }), zen())?.api,
		"anthropic-messages",
	);
	assert.equal(
		surfaceFor(row({ recommended_api: "generate-content", api: { "generate-content": { base_url: "https://opencode.ai/inference/google/v1beta" } } }), zen())?.api,
		"google-generative-ai",
	);
	assert.equal(
		surfaceFor(
			row({
				api: {
					"chat-completions": {
						base_url: "https://opencode.ai/inference/openai/v1",
						sdk: { aisdk: "@ai-sdk/mistral" },
					},
				},
			}),
			zen(),
		)?.api,
		"mistral-conversations",
	);
});

test("a row on a surface pi cannot drive is dropped", () => {
	assert.equal(
		shapeRow(
			row({
				api: { embeddings: { base_url: "https://opencode.ai/inference/openai/v1" } },
				recommended_api: "embeddings",
			}),
			zen(),
		),
		undefined,
	);
	assert.equal(
		shapeRow(row({ api: { systemone: { base_url: "https://opencode.ai/inference/systemone/v1" } } }), zen()),
		undefined,
	);
	assert.equal(shapeRow(row({ api: {} }), zen()), undefined);
});

test("prototype-chain listing keys do not resolve as surfaces or SDKs", () => {
	const protoSurface = JSON.parse(
		'{"id":"x","type":"chat","recommended_api":"__proto__","api":{"__proto__":{"base_url":"https://opencode.ai/v1"}}}',
	);
	assert.equal(surfaceFor(protoSurface, zen()), undefined);
	assert.equal(
		surfaceFor(
			row({
				api: {
					"chat-completions": {
						base_url: "https://opencode.ai/inference/openai/v1",
						sdk: { aisdk: "toString" },
					},
				},
			}),
			zen(),
		)?.api,
		"openai-completions",
	);
});

test("only chat rows are shaped", () => {
	assert.equal(shapeRow(row({ type: "embedding" }), zen()), undefined);
	assert.equal(shapeRow(row({ type: "decision" }), zen()), undefined);
	assert.ok(shapeRow(row({ type: undefined }), zen()) === undefined, "an untyped row is not chat either");
});

test("the effort enum reaches pi's levels, spelled the way the vendor spells them", () => {
	assert.deepEqual(effortValues(row({})), ["none", "low", "high"]);
	assert.deepEqual(
		thinkingLevelMapFor(effortValues(row({}))),
		{
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: null,
		},
		"`none` is pi's `off`, and the value is the vendor's own spelling",
	);
	assert.equal(
		thinkingLevelMapFor(["default", "auto"]),
		null,
		"an enum whose values all miss pi's vocabulary is no map, never an all-null one (docs/d280)",
	);
	assert.equal(thinkingLevelMapFor([]), null);
	assert.equal(thinkingLevelMapFor(undefined), null);
	assert.deepEqual(effortValues(row({ capabilities: {} })), undefined);
});

test("a reasoning row with no ladder keeps the capability and silences the effort member", () => {
	const model = /** @type {any} */ (shapeRow(row({ capabilities: { reasoning: { supported: true, effort: [] } } }), zen()));
	assert.equal(model.reasoning, true);
	assert.equal(model.thinkingLevelMap, null);
	assert.equal(model.silencesEffort, true);
	assert.deepEqual(toExtensionModel(model).compat, { supportsReasoningEffort: false });
	assert.equal(
		toExtensionModel(model).thinkingLevelMap,
		undefined,
		"no map and no capability-only ladder",
	);
});

/* -------------------------------- the price -------------------------------- */

test("the base rates are copied, and a cache write given per retention takes the cheapest", () => {
	assert.deepEqual(costFor(row({})), {
		input: 1,
		output: 2,
		cacheRead: 0.1,
		cacheWrite: 1.25,
	});
	assert.equal(
		costFor(
			row({
				cost: { text: { input: { price: 1.5, cache: { read: 0.075, write: { "5m": 1.875, "1h": 3 } } }, output: { price: 4.5 } } },
			}),
		).cacheWrite,
		1.875,
		"one rate in pi: the cheapest retention, the one a default request pays",
	);
	assert.deepEqual(
		costFor(row({ cost: { text: { input: { price: 0 }, output: { price: 0 } } } })),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		"the mandatory members are zero-filled, never omitted (calculateCost dereferences them)",
	);
});

test("a context-triggered override becomes a pi tier with all four rates", () => {
	const cost = costFor(
		row({
			cost: {
				text: {
					input: {
						price: 2.5,
						cache: { read: 0.25 },
						overrides: [{ when: { context: { gt: 272_000 } }, price: 5, cache: { read: 0.5 } }],
					},
					output: { price: 15, overrides: [{ when: { context: { gt: 272_000 } }, price: 22.5 }] },
				},
			},
		}),
	);
	assert.deepEqual(cost, {
		input: 2.5,
		output: 15,
		cacheRead: 0.25,
		cacheWrite: 0,
		tiers: [{ inputTokensAbove: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
	});
});

test("an output-only override keeps the base input rate", () => {
	const cost = costFor(
		row({
			cost: {
				text: {
					input: { price: 1 },
					output: { price: 2, overrides: [{ when: { context: { gt: 1000 } }, price: 9 }] },
				},
			},
		}),
	);
	assert.deepEqual(cost.tiers, [
		{ inputTokensAbove: 1000, input: 1, output: 9, cacheRead: 0, cacheWrite: 0 },
	]);
});

test("what pi drives follows the modality list", () => {
	assert.deepEqual(inputFor(row({})), ["text"]);
	assert.deepEqual(inputFor(row({ modalities: { input: ["text", "image/png", "image/jpeg"] } })), ["text", "image"]);
	assert.deepEqual(
		inputFor(row({ modalities: { input: ["text", "video/mp4", "audio/wav", "application/pdf"] } })),
		["text"],
		"audio, video and PDF have no pi model member and are not claimed",
	);
});

test("limits come from the row, and an absent limit falls back to pi's schema", () => {
	const model = /** @type {any} */ (shapeRow(row({}), zen()));
	assert.equal(model.contextWindow, 200_000);
	assert.equal(model.maxTokens, 32_000);
	const bare = toExtensionModel(/** @type {any} */ (shapeRow(row({ limit: {} }), zen())));
	assert.equal(bare.contextWindow, 128_000);
	assert.equal(bare.maxTokens, 16_384);
});

test("a listing is shaped, sorted by id, with the surface on every entry", () => {
	const models = shapeListing(
		[
			row({ id: "z" }),
			row({ id: "a", api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } }, recommended_api: "messages" }),
			row({ id: "m", type: "embedding" }),
		],
		zen(),
	);
	assert.deepEqual(
		models.map((m) => m.id),
		["a", "z"],
		"dropped rows and a canonical order",
	);
	const [entry] = models.map(toExtensionModel);
	assert.equal(entry?.api, "anthropic-messages");
	assert.equal(entry?.baseUrl, "https://opencode.ai/inference/anthropic/v1");
});

test("an entry states its own api and baseUrl, and no other compat member", () => {
	const entry = toExtensionModel(/** @type {any} */ (shapeRow(row({}), zen())));
	assert.equal(entry.api, "openai-completions");
	assert.equal(entry.baseUrl, "https://opencode.ai/inference/openai/v1");
	assert.deepEqual(entry.thinkingLevelMap, {
		off: "none",
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: null,
	});
	assert.equal(entry.compat, undefined, "no compat member is verified for this gateway");
});

/* --------------------------------- the store ------------------------------- */

test("the store is fresh for half an hour and stale after it", () => {
	assert.equal(storeIsFresh(Date.now()), true);
	assert.equal(storeIsFresh(Date.now() - 20 * 60 * 1000), true);
	assert.equal(storeIsFresh(Date.now() - 2 * 60 * 60 * 1000), false);
});

test("a stored row pi could not render is dropped, not published", () => {
	assert.equal(storedLineup(undefined, zen()), undefined);
	assert.equal(
		storedLineup(/** @type {any} */ ({ models: [] }), zen()),
		undefined,
	);
	assert.deepEqual(
		storedLineup(
			/** @type {any} */ ({
				models: [{ id: "a", input: ["text"] }, { name: "no id" }, { id: "no-input" }],
				fingerprint: storeFingerprint(zen()),
			}),
			zen(),
		),
		[{ id: "a", input: ["text"] }],
	);
});

test("the store fingerprint follows the key and the resolved origin", () => {
	const proxied = /** @type {import("./sources.mjs").ResolvedSurface} */ (
		surfacesFromEnv({ OPENCODE_ZEN_BASE_URL: "https://proxy.example/oc" })[0]
	);
	assert.notEqual(
		storeFingerprint(zen(), { OPENCODE_ZEN_API_KEY: "one" }),
		storeFingerprint(zen(), { OPENCODE_ZEN_API_KEY: "two" }),
	);
	assert.notEqual(storeFingerprint(zen()), storeFingerprint(proxied));
	assert.equal(
		storedLineup(
			/** @type {any} */ ({
				models: [{ id: "a", input: ["text"] }],
				fingerprint: storeFingerprint(proxied),
			}),
			zen(),
		),
		undefined,
		"a store written through another origin is not restored",
	);
});

test("a stored catalog is published under the store contract", async () => {
	/** @type {any[]} */
	const published = [];
	const models = [{ id: "a", input: ["text"] }];
	await persistLineup(
		/** @type {any} */ ({
			publish: async (/** @type {any} */ publication) => {
				published.push(publication);
			},
		}),
		/** @type {any} */ (models),
		zen(),
	);
	assert.equal(published.length, 1);
	assert.deepEqual(published[0].persist.models, models);
	assert.ok(published[0].persist.checkedAt > 0);
	assert.equal(published[0].persist.fingerprint, storeFingerprint(zen()));
});

/* --------------------------------- the entry ------------------------------- */

/**
 * Load the entry with the given environment and collect what it registered.
 * @param {Record<string,string|undefined>} env
 */
async function load(env) {
	const saved = new Map(
		Object.keys(process.env).map((name) => [name, process.env[name]]),
	);
	for (const name of ["OPENCODE_ZEN_API_KEY", "OPENCODE_GO_API_KEY", "OPENCODE_ZEN_BASE_URL", "OPENCODE_GO_BASE_URL"]) {
		delete process.env[name];
	}
	Object.assign(process.env, env);
	try {
		const { default: entry } = await import("./index.mjs");
		/** @type {Map<string, any>} */
		const registrations = new Map();
		entry(
			/** @type {any} */ ({
				registerProvider: (/** @type {string} */ id, /** @type {any} */ config) => {
					registrations.set(id, config);
				},
			}),
		);
		return registrations;
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
}

test("neither provider registers without its own key env", async () => {
	assert.equal((await load({})).size, 0);
	const onlyZen = await load({ OPENCODE_ZEN_API_KEY: "sk-zen" });
	assert.deepEqual([...onlyZen.keys()], ["opencode-zenf"]);
	const onlyGo = await load({ OPENCODE_GO_API_KEY: "sk-go" });
	assert.deepEqual([...onlyGo.keys()], ["opencode-gof"]);
	const both = await load({ OPENCODE_ZEN_API_KEY: "sk-zen", OPENCODE_GO_API_KEY: "sk-go" });
	assert.deepEqual([...both.keys()], ["opencode-zenf", "opencode-gof"]);
	assert.equal(
		(await load({ OPENCODE_ZEN_API_KEY: "   " })).size,
		0,
		"a blank value is not a key",
	);
});

test("a registration carries a key reference, a bearer header and no lineup", async () => {
	const config = (await load({ OPENCODE_ZEN_API_KEY: "sk-zen" })).get("opencode-zenf");
	assert.equal(config.apiKey, "$OPENCODE_ZEN_API_KEY");
	assert.equal(config.authHeader, true);
	assert.equal(config.api, "openai-completions");
	assert.equal(config.baseUrl, "https://opencode.ai/inference/openai/v1");
	assert.equal(config.name, "OpenCode Zen (filtered)");
	assert.equal(config.models, undefined, "no lineup on the registration (docs/d190)");
	assert.equal(typeof config.refreshModels, "function");
});

test("the origin override moves the registration and the listing together", async () => {
	const config = (await load({
		OPENCODE_GO_API_KEY: "sk-go",
		OPENCODE_GO_BASE_URL: "https://proxy.example/go",
	})).get("opencode-gof");
	assert.equal(config.baseUrl, "https://proxy.example/go/inference/go/openai/v1");
	const saved = process.env.OPENCODE_GO_BASE_URL;
	process.env.OPENCODE_GO_BASE_URL = "https://proxy.example/go";
	const realFetch = globalThis.fetch;
	/** @type {string|undefined} */
	let seen;
	try {
		globalThis.fetch = /** @type {any} */ (
			async (/** @type {string} */ url) => {
				seen = url;
				return { ok: true, status: 200, json: async () => ({ data: [row({})] }) };
			}
		);
		await config.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
	} finally {
		globalThis.fetch = realFetch;
		if (saved === undefined) {
			delete process.env.OPENCODE_GO_BASE_URL;
		} else {
			process.env.OPENCODE_GO_BASE_URL = saved;
		}
	}
	assert.equal(seen, "https://proxy.example/go/inference/go/v1/models");
});

test("a stored catalog from another origin or key is not restored", async () => {
	const config = (await load({ OPENCODE_ZEN_API_KEY: "sk-zen" })).get("opencode-zenf");
	assert.equal(
		await config.refreshModels({
			allowNetwork: false,
			stored: {
				models: [{ id: "a", input: ["text"] }],
				checkedAt: Date.now(),
				fingerprint: "another-configuration",
			},
			signal: new AbortController().signal,
		}),
		undefined,
	);
});

test("a stored catalog is restored without touching the network", async () => {
	const config = (await load({ OPENCODE_ZEN_API_KEY: "sk-zen" })).get("opencode-zenf");
	const realFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = /** @type {any} */ (
		async () => {
			calls += 1;
			throw new Error("the cache-only phase must not reach the network");
		}
	);
	try {
		const storedModel = {
			id: "restored",
			name: "Restored",
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 100,
		};
		const restored = await config.refreshModels({
			allowNetwork: false,
			stored: {
				models: [storedModel],
				checkedAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
				fingerprint: storeFingerprint(zen()),
			},
			signal: new AbortController().signal,
		});
		assert.deepEqual(restored, [storedModel]);
		assert.equal(calls, 0, "no network in the cache-only phase");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a stored catalog inside the TTL is not re-read", async () => {
	const config = (await load({ OPENCODE_ZEN_API_KEY: "sk-zen" })).get("opencode-zenf");
	const realFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = /** @type {any} */ (
		async () => {
			calls += 1;
			return { ok: true, status: 200, json: async () => ({ data: [row({})] }) };
		}
	);
	try {
		const models = await config.refreshModels({
			allowNetwork: true,
			stored: {
				models: [{ id: "a", input: ["text"] }],
				checkedAt: Date.now(),
				fingerprint: storeFingerprint(zen()),
			},
			signal: new AbortController().signal,
		});
		assert.equal(models, undefined, "pi published it in the cache phase already");
		assert.equal(calls, 0);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a verified read is published, and a failed one publishes nothing", async () => {
	const config = (await load({ OPENCODE_ZEN_API_KEY: "sk-zen" })).get("opencode-zenf");
	const realFetch = globalThis.fetch;
	/** @type {any[]} */
	const published = [];
	try {
		globalThis.fetch = /** @type {any} */ (
			async () => ({
				ok: true,
				status: 200,
				json: async () => ({
					data: [
						row({ id: "chat" }),
						row({ id: "engine", type: "embedding", api: { embeddings: { base_url: "https://opencode.ai/inference/openai/v1" } } }),
					],
				}),
			})
		);
		const models = await config.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async (/** @type {any} */ publication) => {
				published.push(publication);
				return true;
			},
		});
		assert.deepEqual(
			models.map((/** @type {any} */ m) => m.id),
			["chat"],
			"the embedding row never reaches the picker",
		);
		assert.equal(published.length, 1, "one publication per verified read");
		assert.deepEqual(published[0].persist.models, models);

		published.length = 0;
		globalThis.fetch = /** @type {any} */ (
			async () => ({ ok: false, status: 401, json: async () => ({}) })
		);
		await assert.rejects(
			() =>
				config.refreshModels({
					allowNetwork: true,
					signal: new AbortController().signal,
					publish: async (/** @type {any} */ publication) => {
						published.push(publication);
						return true;
					},
				}),
			(err) => {
				assert.match(/** @type {Error} */ (err).message, /opencode-zenf: source unreadable/);
				assert.ok(/** @type {Error} */ (err).cause, "the upstream error survives as the cause");
				return true;
			},
		);
		assert.equal(published.length, 0);
	} finally {
		globalThis.fetch = realFetch;
	}
});
