/**
 * @fileoverview pi-inferx-provider.test.mjs — the folder's whole suite.
 *
 * Everything here works on plain HTML or an injected fetch, so the suite is
 * network-free and key-free: the folder's one source is a PUBLIC page, which is
 * exactly what makes this testable without `INFERX_API_KEY`.
 */

import assert from "node:assert/strict";
import test from "node:test";

const { shapeCatalog, shapeCatalogRow, toExtensionModel } = await import(
	"./merge.mjs"
);
const {
	baseUrlFromEnv,
	catalogUrl,
	fetchCatalog,
	INFERX_API_KEY_ENV,
	INFERX_BASE_URL,
	INFERX_PROVIDER_ID,
	parseCatalog,
	storedLineup,
	storeFingerprint,
	storeIsFresh,
} = await import("./sources.mjs");

// The literal the fact row carries, repeated (not imported) so a change to the
// row is a test failure rather than a tautology: the base is the fleet's
// documented endpoint (docs/d070), and estige's allowlist keys on its host.
const FACT_ID = "inferx";
const FACT_API_KEY_ENV = "INFERX_API_KEY";
const FACT_BASE_URL = "https://model.inferx.net/endpoints/v1";

/**
 * The catalog table as the page renders it: one `<tr>` per endpoint whose
 * attributes carry the search text, a slug anchor with a `?tenant=public`
 * query, and positional cells with the context length in the SECOND one.
 * @param {{id: string, context?: string}[]} rows
 * @returns {string}
 */
const catalogHtml = (rows) => `<!DOCTYPE html><html><body>
<div class="endpoint-table-wrap">
	<table class="ix-table" style="width: 100%;">
		<thead>
			<tr>
				<th style="text-align: center;">Name</th>
				<th style="text-align: center;">Context Length</th>
				<th style="text-align: center;">Input / 1M</th>
			</tr>
		</thead>
		<tbody id="endpoint-table-body">
${rows
	.map(
		({ id, context = "262144" }) => `			<tr
				data-search="${id}      "
				data-provider="qwen"
			>
				<td style="text-align: left;">
					<a class="endpoint-slug-link" href="/catalog/endpoints/${id}?tenant=public">${id}</a>
				</td>
				<td style="text-align: center;">${context}</td>
				<td class="endpoint-price-cell" style="text-align: center;">
					&mdash;
				</td>
			</tr>`,
	)
	.join("\n")}
		</tbody>
	</table>
</div>
</body></html>`;

/**
 * A one-answer response. The cast is on the VALUE: the shape is the subset of
 * `Response` this folder reads (`ok`, `status`, `text`), not a whole Response.
 * @param {string} body
 * @param {{ok?: boolean, status?: number, reject?: Error}} [init]
 * @returns {Response}
 */
const response = (body, init = {}) => {
	if (init.reject) {
		throw init.reject;
	}
	return /** @type {Response} */ (
		/** @type {unknown} */ ({
			ok: init.ok ?? true,
			status: init.status ?? 200,
			text: async () => body,
		})
	);
};

/**
 * The same answer as a `fetch` stub.
 * @param {string} body
 * @param {{ok?: boolean, status?: number, reject?: Error}} [init]
 * @returns {typeof fetch}
 */
const fetchOnce = (body, init) => async () => response(body, init);

test("the fact row is the only place the upstream and key env are spelled", () => {
	assert.equal(INFERX_BASE_URL, FACT_BASE_URL);
	assert.equal(INFERX_PROVIDER_ID, FACT_ID);
	assert.equal(INFERX_API_KEY_ENV, FACT_API_KEY_ENV);
	assert.equal(catalogUrl(), "https://model.inferx.net/catalog/endpoints");
});

test("the catalog rides the base URL's ORIGIN, not its path", () => {
	// The API lives under `/endpoints/v1`; a naive join would ask for
	// `/endpoints/v1/catalog/endpoints`, which does not exist. Deriving against
	// the origin is also what makes one override move both surfaces.
	assert.equal(
		catalogUrl("https://mirror.example/endpoints/v1"),
		"https://mirror.example/catalog/endpoints",
	);
});

test("the base-url override derives from the key env", () => {
	assert.equal(
		baseUrlFromEnv("INFERX_API_KEY", FACT_BASE_URL, {}),
		FACT_BASE_URL,
	);
	assert.equal(
		baseUrlFromEnv("INFERX_API_KEY", FACT_BASE_URL, {
			INFERX_BASE_URL: "https://mirror.example/v1/",
		}),
		"https://mirror.example/v1",
	);
	assert.throws(
		() =>
			baseUrlFromEnv("INFERX_API_KEY", FACT_BASE_URL, {
				INFERX_BASE_URL: "ftp://mirror.example/v1",
			}),
		/INFERX_BASE_URL is not an absolute http\(s\) URL/,
	);
});

test("the catalog table yields the slug and the context length", () => {
	const rows = parseCatalog(
		catalogHtml([
			{ id: "deepseek-v4.1-flash", context: "1048576" },
			{ id: "glm-5.3", context: "262144" },
		]),
	);
	assert.deepEqual(rows, [
		{ id: "deepseek-v4.1-flash", contextWindow: 1_048_576 },
		{ id: "glm-5.3", contextWindow: 262_144 },
	]);
});

test("the header row is not an endpoint, and neither is a row without a slug", () => {
	const html = catalogHtml([{ id: "kept" }]).replace(
		"</tbody>",
		'\t<tr><td style="text-align: center;">no slug here</td></tr>\n\t\t</tbody>',
	);
	assert.deepEqual(parseCatalog(html), [
		{ id: "kept", contextWindow: 262_144 },
	]);
});

test("an unreadable markup change is empty, not half-parsed", () => {
	// The purity contract: `parseCatalog` never guesses. A table whose anchors
	// were renamed comes back empty, and `fetchCatalog` turns that into a thrown
	// provider error instead of an empty selector.
	assert.deepEqual(parseCatalog(""), []);
	assert.deepEqual(
		parseCatalog("<table><tr><td>Qwen3-8B</td></tr></table>"),
		[],
	);
});

test("a row with no numeric context cell is still an endpoint", () => {
	const html = catalogHtml([{ id: "gpt-oss-20b", context: "—" }]);
	assert.deepEqual(parseCatalog(html), [{ id: "gpt-oss-20b" }]);
});

test("a repeated slug keeps its first row — one id, one list entry", () => {
	const html = catalogHtml([
		{ id: "twice", context: "1000" },
		{ id: "twice", context: "2000" },
	]);
	assert.deepEqual(parseCatalog(html), [{ id: "twice", contextWindow: 1000 }]);
});

test("the catalog is fetched from the derived URL, with the caller's signal", async () => {
	let seen = "";
	/** @type {AbortSignal|null|undefined} */
	let seenSignal;
	/** @type {AbortSignal} */
	const controller = new AbortController().signal;
	await fetchCatalog({
		signal: controller,
		fetchImpl: async (url, init) => {
			// Request has no own toString (base [object Request]); the pipeline
			// hands fetchImpl URL objects, so only the Request case needs the url.
			seen = String(url instanceof Request ? url.url : url);
			seenSignal = init?.signal;
			return response(catalogHtml([{ id: "x" }]));
		},
	});
	assert.equal(seen, "https://model.inferx.net/catalog/endpoints");
	assert.ok(seenSignal, "fetch was called with a signal");
	assert.notEqual(
		seenSignal,
		controller,
		"composed with the deadline, so the ceiling rides along",
	);
});

test("the request signal composes the caller's cancellation with the deadline", async () => {
	// Both, never either: `signal ?? AbortSignal.timeout(…)` dropped the 15 s
	// ceiling on every real refresh, because pi always hands a concrete signal.
	const controller = new AbortController();
	/** @type {AbortSignal|null|undefined} */
	let seen;
	await fetchCatalog({
		signal: controller.signal,
		fetchImpl: async (_url, init) => {
			seen = init?.signal;
			return response(catalogHtml([{ id: "x" }]));
		},
	});
	assert.ok(seen);
	assert.equal(seen.aborted, false);
	controller.abort();
	assert.equal(seen.aborted, true, "the caller's abort reaches the request");
});

test("a fetch failure throws instead of inventing a catalog", async () => {
	await assert.rejects(
		fetchCatalog({ fetchImpl: fetchOnce("", { ok: false, status: 503 }) }),
		/503/,
	);
	await assert.rejects(
		fetchCatalog({
			fetchImpl: fetchOnce("", { reject: new Error("ECONNREFUSED") }),
		}),
		/ECONNREFUSED/,
	);
	await assert.rejects(
		fetchCatalog({ fetchImpl: fetchOnce("<html>redesigned</html>") }),
		/no endpoint rows/,
	);
});

test("NO reasoning control is published — the page names no thinking vocabulary", () => {
	const model = shapeCatalogRow({
		id: "deepseek-v4.1-flash",
		contextWindow: 1,
	});
	assert.equal(model?.reasoning, false);
	const entry = toExtensionModel(
		/** @type {NonNullable<typeof model>} */ (model),
	);
	assert.equal(entry.reasoning, false);
	assert.equal(
		"thinkingLevelMap" in entry,
		false,
		"a map would let pi put an unpublished level on the wire (d280)",
	);
	assert.equal("compat" in entry, false, "no compat block is asserted here");
});

test("the id is the honest name, and the page publishes no modality", () => {
	const model = shapeCatalogRow({ id: "glm-5.3", contextWindow: 262_144 });
	assert.equal(model?.name, "glm-5.3");
	assert.deepEqual(model?.input, ["text"]);
	assert.equal(shapeCatalogRow({ id: "" }), undefined);
});

test("NO cost is ever invented — the price cells are blank and unit-less", () => {
	const [model] = shapeCatalog([{ id: "priced-elsewhere" }]);
	assert.ok(model);
	assert.equal("cost" in model, false, "nothing published one");
	assert.deepEqual(toExtensionModel(model).cost, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	});
});

test("a published context window is carried; an unpublished one takes pi's default", () => {
	const [published] = shapeCatalog([{ id: "with", contextWindow: 262_144 }]);
	const [unpublished] = shapeCatalog([{ id: "without" }]);
	assert.ok(published && unpublished);
	assert.equal(toExtensionModel(published).contextWindow, 262_144);
	assert.equal(toExtensionModel(unpublished).contextWindow, 128_000);
	assert.equal(toExtensionModel(unpublished).maxTokens, 16_384);
});

test("models are emitted in canonical id order (docs/d050)", () => {
	const ids = shapeCatalog([
		{ id: "z-last" },
		{ id: "a-first" },
		{ id: "M-middle" },
	]).map((m) => m.id);
	assert.deepEqual(
		ids,
		[...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
	);
});

test("the model store TTL is the refresh gate, not an absolute clock", () => {
	assert.equal(storeIsFresh(Date.now() - 60_000), true);
	assert.equal(storeIsFresh(Date.now() - 5 * 60 * 60 * 1000), false);
});

/** @returns {Promise<any>} */
async function registeredConfig() {
	const { default: entry } = await import("./index.mjs");
	/** @type {{id: string, config: any}[]} */
	const registered = [];
	// The shim is the ONE member this folder uses: the host interface is an
	// overloaded registerProvider plus dozens of members, so it captures the
	// registration rather than faking the whole surface.
	entry(
		/** @type {any} */ ({
			registerProvider: (/** @type {string} */ id, /** @type {any} */ c) => {
				registered.push({ id, config: c });
			},
		}),
	);
	assert.equal(registered.length, 1, "exactly one provider is registered");
	return registered[0]?.config;
}

test("the extension registers the provider with no remembered lineup", async () => {
	const config = await registeredConfig();
	assert.equal(
		"models" in config,
		false,
		"the extension carries no lineup of its own (docs/d190)",
	);
	assert.equal(typeof config.refreshModels, "function");
	assert.equal(config.baseUrl, FACT_BASE_URL);
	assert.equal(config.api, "openai-completions");
	assert.equal(config.apiKey, `$${FACT_API_KEY_ENV}`);
	assert.equal(config.authHeader, true);
	// Nothing remembered and no network wanted: nothing to offer, rather than a
	// list the provider may already have retired.
	assert.equal(
		await config.refreshModels({
			allowNetwork: false,
			signal: new AbortController().signal,
		}),
		undefined,
	);
});

test("pi's cache-only phase restores the catalog the last verified read stored", async () => {
	const config = await registeredConfig();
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
			// Older than the TTL on purpose: pi asked for cache-only init, and a
			// week-old snapshot still beats an empty picker.
			stored: {
				models: [storedModel],
				checkedAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
				fingerprint: storeFingerprint(),
			},
			signal: new AbortController().signal,
		});
		assert.deepEqual(restored, [storedModel]);
		assert.equal(calls, 0, "no network in the cache-only phase");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a stored catalog from another base URL or key is not restored", () => {
	assert.notEqual(
		storeFingerprint({ INFERX_API_KEY: "one" }),
		storeFingerprint({ INFERX_API_KEY: "two" }),
	);
	assert.equal(
		storedLineup(
			/** @type {any} */ ({
				models: [{ id: "a", input: ["text"] }],
				fingerprint: "another-configuration",
			}),
		),
		undefined,
	);
});

test("a stored row pi could not render is dropped, not published", () => {
	// pi's model list formatter reads `input` unconditionally, and a row without
	// an id names nothing: neither may reach the picker.
	assert.equal(
		storedLineup(
			/** @type {any} */ ({
				models: [{ name: "no id" }, { id: "no-input" }],
				fingerprint: storeFingerprint(),
			}),
		),
		undefined,
	);
});

test("a verified read is persisted, and a failed one publishes nothing (docs/d190)", async () => {
	const config = await registeredConfig();
	const realFetch = globalThis.fetch;
	/** @type {any[]} */
	const published = [];
	const publish = async (/** @type {any} */ publication) => {
		published.push(publication);
		return true;
	};
	try {
		globalThis.fetch = /** @type {any} */ (
			fetchOnce(catalogHtml([{ id: "deepseek-v4.1-flash" }]))
		);
		const before = Date.now();
		const models = await config.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish,
		});
		assert.ok(models.length > 0, "the page serves a lineup");
		assert.equal(published.length, 1, "one publication per verified read");
		assert.deepEqual(
			published[0].persist.models,
			models,
			"what was served is what is stored",
		);
		assert.ok(
			published[0].persist.checkedAt >= before,
			"checkedAt is the read's clock, which is the TTL's input",
		);

		// A store inside the TTL answers undefined: the cache-only phase already
		// published it, so re-publishing would churn pi's picker every run.
		assert.equal(
			await config.refreshModels({
				allowNetwork: true,
				stored: published[0].persist,
				signal: new AbortController().signal,
				publish,
			}),
			undefined,
		);

		published.length = 0;
		globalThis.fetch = /** @type {any} */ (
			fetchOnce("", { ok: false, status: 503 })
		);
		await assert.rejects(() =>
			config.refreshModels({
				allowNetwork: true,
				signal: new AbortController().signal,
				publish,
			}),
		);
		assert.equal(published.length, 0);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("an unreadable source is REPORTED, never a silent empty lineup (docs/d190)", async () => {
	// pi renders a thrown refresh as "Could not refresh <provider>; showing
	// cached models." (ModelsRefreshResult.errors). Returning undefined instead
	// would keep the last list and say nothing.
	const config = await registeredConfig();
	const realFetch = globalThis.fetch;
	globalThis.fetch = /** @type {any} */ (
		fetchOnce("", { ok: false, status: 503 })
	);
	try {
		await assert.rejects(
			() =>
				config.refreshModels({
					allowNetwork: true,
					signal: new AbortController().signal,
				}),
			(/** @type {any} */ err) => {
				assert.ok(err.message.includes(FACT_ID));
				assert.ok(err.cause instanceof Error, "the cause is carried (d045)");
				return true;
			},
		);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("an aborted refresh is the caller's abort, not a provider error", async () => {
	const config = await registeredConfig();
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		() =>
			config.refreshModels({
				allowNetwork: true,
				signal: controller.signal,
			}),
		(/** @type {any} */ err) => {
			assert.equal(err.name, "AbortError", "skinny-thrown, not rewrapped");
			return true;
		},
	);
});
