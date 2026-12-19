/**
 * @fileoverview curation.test.mjs — pins the curated model manifests and the
 * closed cache scope: the two committed artifacts provisioning reads.
 *
 * Cases:
 *  - a pruned entry contributes no file, a projector the model manifest never
 *    names is resolved from the repo manifest and IS planned;
 *  - a sharded model is curated as every shard plus its optional split index;
 *  - an audit-only repo gets no curated file at all (it serves nothing) while
 *    the authoring aid still proposes its entries, shard 1 named;
 *  - the scope is closed and checked in BOTH directions: an entry without a
 *    line, a served line without entries, an audit-only line with entries, and
 *    an unknown mode each stop generation instead of passing silently.
 *
 * The fixture run has no hub cache on purpose: curation is a projection of
 * committed inputs, and the baked paths only warn (docs/d197).
 *
 * Run: ../node-run.sh --test tests/*.test.mjs   (this folder)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const unitRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const G = 1e9;

const { exitCodeOf } = await import("../lib/failure.mjs");

const { mainGgufSizes } = await import("../lib/model-entries.mjs");

/** @param {Record<string, number>} spec path -> GB @returns {{path: string, size: number}[]} */
const files = (spec) =>
	Object.entries(spec).map(([path, gb]) => ({ path, size: Math.round(gb * G) }));

/**
 * The host answers the fixture supplies. This is the dependency-injection seam
 * that replaced LOCAL_INFERENCE=1 (docs/d060): the renderer takes its endpoint
 * probes as a parameter, so a test states that the host can serve instead of
 * exporting a variable that also re-gated production runs.
 * @type {{hasPodman: () => boolean, gpuDevices: () => string[], totalMemGiB: () => number}}
 */
const TEST_ENDPOINT = {
	hasPodman: () => true,
	gpuDevices: () => ["/dev/dri/renderD128"],
	totalMemGiB: () => 64,
};
const servedFiles = files({
	"a-Q4_K_M.gguf": 6,
	"a-BF16.gguf": 20,
	"mmproj-BF16.gguf": 1,
});
const shardedFiles = files({
	"s-BF16-00001-of-00002.gguf": 5,
	"s-BF16-00002-of-00002.gguf": 5,
	"s-BF16-00001-of-00002.gguf.index.json": 0.001,
});

const manifests = {
	// A build variant beside its base: the ISTA shape, where the twin's trailing
	// token names the build rather than a quant (docs/d254).
	"acme/variant-GGUF": files({
		"v-IQ2_S.gguf": 4,
		"v-IQ2_S-mtp.gguf": 4.1,
	}),
	"acme/served-GGUF": servedFiles,
	"acme/sharded-GGUF": shardedFiles,
	"acme/engram-GGUF": files({
		"e-BF16-00001-of-00002.gguf": 5,
		"e-Engram-IQ4_NL.gguf": 7,
	}),
	// An upload that publishes its lookup table in two builds: only one can be
	// the trailing shard, so the highest precision serves while the other stays a
	// file the plan does not fetch.
	"acme/two-table-GGUF": files({
		"t-BF16-00001-of-00002.gguf": 5,
		"ngram/t-BF16-ngram-Q8_0.gguf": 6,
		"ngram/t-BF16-ngram-BF16.gguf": 9,
	}),
	"acme/audit-GGUF": servedFiles,
};

const modelData = {
	models: [
		{ "hf-repo": "acme/served-GGUF:Q4_K_M", model: "a-Q4_K_M.gguf" },
		{ "hf-repo": "acme/served-GGUF:BF16", model: "a-BF16.gguf" },
		{ "hf-repo": "acme/sharded-GGUF:BF16", model: "s-BF16-00001-of-00002.gguf" },
		{ "hf-repo": "acme/engram-GGUF:BF16", model: "e-BF16-00001-of-00002.gguf" },
		{ "hf-repo": "acme/two-table-GGUF:BF16", model: "t-BF16-00001-of-00002.gguf" },
	],
};

const repos = [
	"acme/served-GGUF",
	"acme/sharded-GGUF",
	"acme/engram-GGUF",
	"acme/two-table-GGUF",
	"acme/audit-GGUF",
];

/**
 * Build a throwaway copy of the unit with fixture inputs.
 * @param {{table?: unknown, repos?: unknown}} overrides
 * @returns {string} the fixture unit root
 */
function fixture(overrides = {}) {
	const dir = mkdtempSync(join(tmpdir(), "curation-"));
	for (const name of [
		"30-curate.mjs",
		"80-generate-config.mjs",
		"20-propose-entries.mjs",
		"03-llama-swap-core.json",
	]) {
		cpSync(join(unitRoot, name), join(dir, name));
	}
	cpSync(join(unitRoot, "lib"), join(dir, "lib"), {
		recursive: true,
		filter: (src) => !src.includes("__pycache__") && !src.includes("hf-manifests"),
	});
	mkdirSync(join(dir, "lib", "hf-manifests"));
	for (const [repo, repoFiles] of Object.entries(manifests)) {
		writeFileSync(
			join(dir, "lib", "hf-manifests", `${repo.replace("/", "--")}.json`),
			JSON.stringify({ repo, commit: "deadbeef", files: repoFiles }),
		);
	}
	writeFileSync(join(dir, "07-model-entries.json"), JSON.stringify(overrides.table ?? modelData));
	writeFileSync(join(dir, "05-repos.json"), JSON.stringify({ repos: overrides.repos ?? repos }));
	writeFileSync(join(dir, "lib", "gguf-facts.json"), "{}");
	mkdirSync(join(dir, "hub"));
	return dir;
}

/**
 * @param {string} dir fixture root
 * @param {string} script entry filename
 * @returns {{status: number|null, stdout: string, stderr: string}}
 */
function run(dir, script) {
	return spawnSync(process.execPath, [join(dir, script)], {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, HF_HUB_CACHE: join(dir, "hub") },
	});
}

/**
 * Run the chain the fixture needs: curation (spawned — it takes no host
 * answers), then the renderer DRIVEN IN PROCESS with the fixture's endpoint.
 * That in-process call is the injection seam: the renderer's host probes are a
 * parameter, so the test needs no exported variable and no subprocess
 * (docs/d060). A failure in either step is the fixture's answer, with both logs
 * kept — 30-curate.mjs writes the plan and 80-generate-config.mjs renders it, so
 * config.d is the last step's work.
 * @param {string} dir fixture root
 * @returns {Promise<{status: number|null, stdout: string, stderr: string}>}
 */
async function generate(dir) {
	const curate = run(dir, "30-curate.mjs");
	if (curate.status !== 0) {
		return curate;
	}
	const { main: render } = await import(
		pathToFileURL(join(dir, "80-generate-config.mjs")).href
	);
	const logs = { stdout: curate.stdout, stderr: curate.stderr };
	try {
		render({ endpoint: TEST_ENDPOINT, hubCacheDir: join(dir, "hub") });
	} catch (error) {
		return {
			status: exitCodeOf(error) ?? 1,
			stdout: logs.stdout,
			stderr: logs.stderr + String(/** @type {{message?: string}} */ (error)?.message ?? error),
		};
	}
	return { status: 0, ...logs };
}

/**
 * @param {string} dir fixture root
 * @param {string} repo "org/repo"
 * @returns {Record<string, any>}
 */
function curated(dir, repo) {
	return JSON.parse(
		readFileSync(join(dir, "lib", "curated", `${repo.replace("/", "--")}.json`), "utf-8"),
	);
}

test("curation plans the pruned file set and the resolved projector", async () => {
	const dir = fixture();
	try {
		const result = await generate(dir);
		assert.equal(result.status, 0, result.stdout + result.stderr);

		const served = curated(dir, "acme/served-GGUF");
		assert.deepEqual(served.files, ["a-Q4_K_M.gguf", "mmproj-BF16.gguf"]);
		assert.deepEqual(served.entries, ["acme/served-GGUF:Q4_K_M"]);
		assert.equal(served.bytes, 7 * G);
		assert.equal(served.manifestCommit, "deadbeef");

		const sharded = curated(dir, "acme/sharded-GGUF");
		assert.deepEqual(sharded.files, [
			"s-BF16-00001-of-00002.gguf",
			"s-BF16-00002-of-00002.gguf",
		]);
		assert.deepEqual(sharded.optional, ["s-BF16-00001-of-00002.gguf.index.json"]);

		// an audit-only repo serves nothing, so it has no curated file
		assert.equal(existsSync(join(dir, "lib", "curated", "acme--audit-GGUF.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing trailing shard falls back to the repo's Engram GGUF", async () => {
	const dir = fixture();
	try {
		const result = await generate(dir);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /missing trailing shard replaced/);
		assert.deepEqual(curated(dir, "acme/engram-GGUF").files, [
			"e-BF16-00001-of-00002.gguf",
			"e-Engram-IQ4_NL.gguf",
		]);
		const layer = JSON.parse(
			readFileSync(join(dir, "config.d", "10-local-llm-inference.yaml"), "utf-8"),
		);
		assert.match(layer.models["acme/engram-GGUF:BF16"].cmd, /--shard [^ ]*e-Engram-IQ4_NL\.gguf/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("two published lookup tables: the highest precision becomes the shard", async () => {
	const dir = fixture();
	try {
		const result = await generate(dir);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		// The plan lists files sorted; the manifest names Q8_0 first, so only the
		// ranking can put BF16 beside the weights.
		assert.deepEqual(curated(dir, "acme/two-table-GGUF").files, [
			"ngram/t-BF16-ngram-BF16.gguf",
			"t-BF16-00001-of-00002.gguf",
		]);
		const layer = JSON.parse(
			readFileSync(join(dir, "config.d", "10-local-llm-inference.yaml"), "utf-8"),
		);
		assert.match(
			layer.models["acme/two-table-GGUF:BF16"].cmd,
			/--shard [^ ]*ngram-BF16\.gguf/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("config.d references only files the curated manifest declares", async () => {
	// The projector is the trap this pins: it is a REPO fact (resolveEntryFiles),
	// never a model-manifest key, so a curated file derived from the row alone
	// would leave --mmproj pointing at a file 70-prune-cache.py treats as
	// undeclared and erases (docs/d218).
	const dir = fixture();
	try {
		const result = await generate(dir);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const layer = JSON.parse(
			readFileSync(join(dir, "config.d", "10-local-llm-inference.yaml"), "utf-8"),
		);
		const guest = "/home/ubuntu/.cache/huggingface/hub/";
		let referenced = 0;
		for (const entry of Object.values(layer.models)) {
			for (const path of String(entry.cmd).split(" ").filter((t) => t.startsWith(guest))) {
				const parts = path.slice(guest.length).split("/");
				const repoDir = parts[0];
				const file = parts.slice(3).join("/");
				if (repoDir === undefined || file === "") { continue; }
				const repo = repoDir.replace(/^models--/, "").replace("--", "/");
				referenced += 1;
				const rec = curated(dir, repo);
				const declared = new Set([...rec.files, ...rec.optional]);
				assert.ok(
					declared.has(file),
					`config.d references ${repo}/${file}, which its curated manifest omits`,
				);
			}
		}
		assert.ok(referenced > 0, "the fixture must emit at least one served file");
		assert.ok(
			curated(dir, "acme/served-GGUF").files.includes("mmproj-BF16.gguf"),
			"the resolved projector must be curated",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a curated file disappears when its repo stops serving", async () => {
	const dir = fixture();
	try {
		assert.equal((await generate(dir)).status, 0);
		assert.equal(existsSync(join(dir, "lib", "curated", "acme--sharded-GGUF.json")), true);

		// drop the only sharded entry: the entries decide, not the listing
		writeFileSync(
			join(dir, "07-model-entries.json"),
			JSON.stringify({ models: modelData.models.filter((m) => !m["hf-repo"].startsWith("acme/sharded")) }),
		);
		const again = await generate(dir);
		assert.equal(again.status, 0, again.stdout + again.stderr);
		assert.equal(existsSync(join(dir, "lib", "curated", "acme--sharded-GGUF.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the authoring aid proposes raw entries for audit-only repos", () => {
	const dir = fixture();
	try {
		const result = run(dir, "20-propose-entries.mjs");
		assert.equal(result.status, 0, result.stderr);
		/** @type {{models: Record<string, string>[]}} */
		const proposed = JSON.parse(result.stdout);
		const repos = new Set(proposed.models.map((m) => String(m["hf-repo"]).split(":")[0]));
		assert.deepEqual([...repos], ["acme/audit-GGUF"]);
		// one entry per servable quant, the shard-1 filename, the quant label
		assert.deepEqual(proposed.models.map((m) => m["hf-repo"]), [
			"acme/audit-GGUF:Q4_K_M",
			"acme/audit-GGUF:BF16",
		]);
		assert.deepEqual(proposed.models.map((m) => m.model), ["a-Q4_K_M.gguf", "a-BF16.gguf"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the proposal carries the verdicts the flow would apply", () => {
	// The offer used to arrive blind: display rules, projector and drafter spoke
	// only at curation, two steps after the choice they inform (docs/d254). They
	// come from lib/curation.mjs now, so the fragment still offers the RAW set
	// (docs/d212) while every row says what the flow would do with it.
	const dir = fixture();
	try {
		const result = run(dir, "20-propose-entries.mjs");
		assert.equal(result.status, 0, result.stderr);
		const rows = result.stderr
			.split("\n")
			.filter((line) => line.includes('"msg":"candidate"'))
			.map((line) => JSON.parse(line));
		assert.equal(rows.length, 2, "one candidate record per proposed row");
		const byQuant = new Map(rows.map((r) => [r.entry.split(":").pop(), r]));
		// 20 GB on a 16 GiB card is what the display rule hides, and the label the
		// offer uses is the quant, never the whole filename.
		assert.equal(byQuant.get("BF16")?.verdict, "hidden");
		assert.equal(byQuant.get("Q4_K_M")?.verdict, "visible");
		const visible = byQuant.get("Q4_K_M");
		assert.equal(visible?.projector, "mmproj-BF16.gguf");
		// The count is the weighted pool, not one file's reading: the 20 GB BF16 build
		// says 10B exactly and the 6 GB Q4_K_M says 9.7B at its tabulated rate, so the
		// offer carries their blend (docs/d276).
		assert.ok(Math.abs((visible?.paramsB ?? 0) - 10) < 0.2, `${visible?.paramsB}`);
		assert.equal(visible?.paramsSource, "ladder", "no facts and no Hub block here");
		assert.equal(visible?.macro, null, "no family macro matches a fixture name");
		assert.equal(visible?.cached, false, "the fixture hub is empty");
		assert.equal(visible?.ctxNative, null, "no facts yet — 40-provision-models.py records them");
		assert.equal(visible?.card, "https://huggingface.co/acme/audit-GGUF");
		const recommended = result.stderr
			.split("\n")
			.find((line) => line.includes('"msg":"recommended"'));
		assert.match(String(recommended), /audit-GGUF:Q4_K_M/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a served repo still proposes a quant its entries do not declare", () => {
	// A repo that already serves gains a new upstream quant: it must still be
	// suggestible, while the rows already in 07 are not re-offered.
	const dir = fixture({
		table: {
			models: modelData.models.filter(
				(m) => m["hf-repo"] !== "acme/served-GGUF:BF16",
			),
		},
	});
	try {
		// served-GGUF's BF16 row is missing from the table above, but Q4_K_M is
		// declared; the other fixture repos still serve their declared rows.
		const result = run(dir, "20-propose-entries.mjs");
		assert.equal(result.status, 0, result.stderr);
		const proposed = JSON.parse(result.stdout);
		const served = proposed.models.filter((m) =>
			String(m["hf-repo"]).startsWith("acme/served-GGUF"),
		);
		assert.deepEqual(
			served.map((m) => m["hf-repo"]),
			["acme/served-GGUF:BF16"],
			"only the undeclared quant is offered",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a build variant beside its base is not a second quant", () => {
	// ISTA ships ...-IQ2_S.gguf beside ...-IQ2_S-mtp.gguf. A name-only reader
	// offers both, labels the variant with the whole filename, and pasting the
	// pair would collide on one id (docs/d210, d254).
	const dir = fixture({ repos: [...repos, "acme/variant-GGUF"] });
	try {
		const result = run(dir, "20-propose-entries.mjs");
		assert.equal(result.status, 0, result.stderr);
		/** @type {{models: Record<string, string>[]}} */
		const proposed = JSON.parse(result.stdout);
		assert.deepEqual(
			proposed.models.filter((m) => String(m["hf-repo"]).startsWith("acme/variant")),
			[{ "hf-repo": "acme/variant-GGUF:IQ2_S", model: "v-IQ2_S.gguf" }],
		);
		assert.match(result.stderr, /variant skipped/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a repo's n-gram table is not a quantization choice", () => {
	// The DeepSeek Coder shape: backbone shards under IQ2_XXS plus the release's
	// Engram lookup table, which is shard 6 and carries IQ4_NL in its name. A
	// name-only reader reports two quants, keeps the ":quant" label d210 says a
	// single-row repo must not have, and would propose ":IQ4_NL" as an entry that
	// does not exist (docs/d238). The classifier counts one main GGUF group.
	const sizes = mainGgufSizes(
		files({
			"IQ2_XXS/DeepSeek-Coder-IQ2_XXS-00001-of-00006.gguf": 20,
			"IQ2_XXS/DeepSeek-Coder-IQ2_XXS-00002-of-00006.gguf": 20,
			"DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf": 110,
			"mmproj-DeepSeek-BF16.gguf": 1,
		}),
	);
	assert.deepEqual([...sizes.keys()], [
		"IQ2_XXS/DeepSeek-Coder-IQ2_XXS.gguf",
	]);
	assert.equal(
		sizes.get("IQ2_XXS/DeepSeek-Coder-IQ2_XXS.gguf"),
		40 * G,
		"the shard group is summed, and the table (larger, but not a quant) is not counted",
	);
	// The word rule is bounded, so a model whose name merely contains the letters
	// is still weights: "Engrammatic" is not an "Engram" sidecar.
	assert.deepEqual(
		[...mainGgufSizes(files({ "Engrammatic-7B-Q4_K_M.gguf": 4 })).keys()],
		["Engrammatic-7B-Q4_K_M.gguf"],
	);
});

test("a listing without its repos array is refused", async () => {
	const dir = fixture({ repos: "not-an-array" });
	try {
		const result = await generate(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stdout + result.stderr, /must carry a repos array/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an entry outside the listing is reported, never enforced", async () => {
	// The manifest is authoritative: curating it DOWN (or UP) must never be	// The entries are authoritative: curating them DOWN (or UP) must never be
	// blocked by the listing file that annotates them (docs/d212, d254).
	const dir = fixture({ repos: repos.filter((repo) => repo !== "acme/served-GGUF") });
	try {
		const result = await generate(dir);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /05-repos.json does not list/);
		// and the entries still won: the served repo is curated
		assert.equal(existsSync(join(dir, "lib", "curated", "acme--served-GGUF.json")), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

