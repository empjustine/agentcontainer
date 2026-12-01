/**
 * @fileoverview Pins the documentation-code gate (docs/d272): one fixture per
 * finding code, plus the two facts a reader of the gate relies on — the
 * COMMITTED tree is clean, and the CLI's exit status is 0/1.
 *
 * WHY fixtures are strings and a `Set` of paths, not files: the same reason
 * `docs/tests/spec-check.test.mjs` gives — a check that reads the real tree
 * cannot be pointed at a broken one, and a temp tree per case would make this
 * suite the slowest thing in the sweep. The CLI case is the exception, because
 * there the exit status IS the gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocs, checkTree, codePaths, parseFences, relativeLinks } from "../code-check.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

/**
 * @param {string} path
 * @param {string} source
 * @returns {{ path: string, folder: string, source: string }}
 */
function doc(path, source) {
	const cut = path.lastIndexOf("/");
	return { path, folder: cut === -1 ? "" : path.slice(0, cut), source };
}

/**
 * Parsers that never fail, so a fixture that is not about syntax stays about
 * its own code.
 * @returns {Map<string, (body: string) => { error?: string, skipped?: string }>}
 */
function quietParsers() {
	return new Map([
		["shell", () => ({})],
		["python", () => ({})],
		["node", () => ({})],
		["json", () => ({})],
	]);
}

/**
 * @param {{ path: string, folder: string, source: string }[]} docs
 * @param {string[]} tree
 * @param {Map<string, (body: string) => { error?: string, skipped?: string }>} [parsers]
 * @returns {string[]}
 */
function codes(docs, tree = [], parsers = quietParsers()) {
	return checkDocs(docs, new Set(tree), parsers).map((finding) => finding.code);
}

test("a document with runnable code, its own paths and working links is clean", () => {
	const clean = doc(
		"unit/README.md",
		[
			"See [the design](DESIGN.md) and `./build.mjs`.",
			"",
			"```sh",
			"./build.mjs --check",
			"```",
		].join("\n"),
	);
	assert.deepEqual(codes([clean], ["unit/README.md", "unit/DESIGN.md", "unit/build.mjs"]), []);
});

test("a fence tag outside the known vocabulary is a finding", () => {
	const tagged = doc("unit/README.md", "```yaml2\nkey: value\n```\n");
	assert.deepEqual(codes([tagged]), ["fence-language"]);
});

test("an untagged fence is not a claim, so it is not checked", () => {
	assert.deepEqual(codes([doc("unit/README.md", "```\n…\n```\n")]), []);
});

test("a known-but-unparsed language passes, because the table says so", () => {
	const java = doc("unit/README.md", "```java\nclass A { … }\n```\n");
	assert.deepEqual(codes([java]), []);
});

test("a block whose language does not parse is a finding at the fence line", () => {
	const parsers = quietParsers();
	parsers.set("shell", (body) => (body.includes("<placeholder>") ? { error: "syntax error" } : {}));
	const broken = doc("unit/README.md", "intro\n\n```sh\nrm -rf <placeholder>\n```\n");
	const findings = checkDocs([broken], new Set(["unit/README.md"]), parsers);
	assert.deepEqual(
		findings.map((finding) => [finding.code, finding.line]),
		[["fence-syntax", 3]],
	);
});

test("a skip from the parser is not a finding — a host without python is not a fault", () => {
	const parsers = quietParsers();
	parsers.set("python", () => ({ skipped: "no python interpreter" }));
	assert.deepEqual(codes([doc("unit/README.md", "```py\nprint(1)\n```\n")], [], parsers), []);
});

test("a relative link that resolves nowhere is a finding; foreign targets are not links", () => {
	const source = [
		"[gone](missing.md)",
		"[good](DESIGN.md)",
		"[url](https://example.test/x.md)",
		"[anchor](#section)",
		"[absolute](/etc/passwd)",
		"`tools[\"tool-name\"](input)` inside a span is code, not a link",
		"```text",
		"[in a fence](nothing.md)",
		"```",
	].join("\n");
	const findings = checkDocs(
		[doc("unit/README.md", source)],
		new Set(["unit/README.md", "unit/DESIGN.md"]),
		quietParsers(),
	);
	assert.deepEqual(
		findings.map((finding) => [finding.code, finding.line, finding.target]),
		[["link-missing", 1, "unit/missing.md"]],
	);
});

test("a ./ path resolves against the document's folder and against the repo root", () => {
	const source = "`./build.mjs` then `coding-agent/run.mjs` then `./nowhere.sh`";
	const findings = checkDocs(
		[doc("unit/DESIGN.md", source)],
		new Set(["unit/DESIGN.md", "unit/build.mjs", "coding-agent/run.mjs"]),
		quietParsers(),
	);
	assert.deepEqual(
		findings.map((finding) => finding.code),
		["path-missing"],
	);
});

test("a <placeholder> in a path is a wildcard, not a missing file", () => {
	const source = "`./clean-<type>.sh --apply`";
	assert.deepEqual(
		codes([doc("cleanup/README.md", source)], ["cleanup/README.md", "cleanup/clean-python.sh"]),
		[],
	);
});

test("a ./ path in prose is a word, not a claim", () => {
	// `cleanup/README.md` writes this sentence about a template. Prose is not code.
	assert.deepEqual(codes([doc("cleanup/README.md", "the ./clean-and-shape tool\n")], ["cleanup/README.md"]), []);
});

test("a record narrates a past tree, so its paths are exempt", () => {
	const record = "`cd llm-reverse-proxy && ./run.sh`";
	assert.deepEqual(codes([doc("docs/archive/d073-old.md", record)], ["docs/archive/d073-old.md"]), []);
	assert.deepEqual(codes([doc("docs/d073-old.md", record)], ["docs/d073-old.md"]), []);
});

test("a record's broken LINK is still a finding — navigation has to work today", () => {
	const record = "[the ladder](d077-gone.md)";
	assert.deepEqual(codes([doc("docs/archive/d073-old.md", record)], ["docs/archive/d073-old.md"]), [
		"link-missing",
	]);
});

test("a finished status makes a document a record, wherever it sits", () => {
	const body = "`./run.sh`";
	const done = `---\nid: audit\ntype: architecture-design\nstatus: done\ntitle: "t"\nparent: architecture\n---\n\n${body}\n`;
	const active = done.replace("status: done", "status: active");
	assert.deepEqual(codes([doc("docs/audit.md", done)], ["docs/audit.md"]), []);
	assert.deepEqual(codes([doc("docs/audit.md", active)], ["docs/audit.md"]), ["path-missing"]);
});

test("the vendored guides and the generated model cards are not this tree's writing", () => {
	const junk = "```not-a-language\n…\n```\n[gone](gone.md)\n`./gone.sh`\n";
	assert.deepEqual(codes([doc("docs/docs/google-style/x.md", junk), doc("u/model-cards/m.md", junk)]), []);
});

test("a fence inside a longer fence is body, not a second block", () => {
	const source = ["````", "```json", "{}", "```", "````"].join("\n");
	const fences = parseFences(source);
	assert.equal(fences.length, 1);
	assert.deepEqual(fences[0]?.body, ["```json", "{}", "```"]);
});

test("an unclosed fence is still a block of its own", () => {
	const fences = parseFences("```sh\n./x.sh\n");
	assert.deepEqual(fences.map((fence) => fence.tag), ["sh"]);
});

test("code paths are read from fences and spans only, with their own lines", () => {
	const source = ["prose ./not-a-path", "`./span.sh`", "```sh", "./block.sh", "```"].join("\n");
	assert.deepEqual(
		codePaths(source).map((mention) => [mention.ref, mention.line]),
		[
			["./block.sh", 4],
			["./span.sh", 2],
		],
	);
});

test("relative links are read outside code only", () => {
	const source = ["[a](a.md)", "`[b](b.md)`", "```text", "[c](c.md)", "```"].join("\n");
	assert.deepEqual(
		relativeLinks(source).map((link) => link.target),
		["a.md"],
	);
});

test("the committed tree is clean", () => {
	assert.deepEqual(checkTree(root), []);
});

test("the CLI exits 0 on a clean tree and 1 on a broken one", () => {
	const script = fileURLToPath(new URL("../code-check.mjs", import.meta.url));
	const clean = mkdtempSync(join(tmpdir(), "code-check-clean-"));
	writeFileSync(join(clean, "a.md"), "```sh\necho ok\n```\n");
	assert.equal(spawnSync(process.execPath, [script, clean], { encoding: "utf8" }).status, 0);

	const broken = mkdtempSync(join(tmpdir(), "code-check-broken-"));
	mkdirSync(join(broken, "unit"));
	writeFileSync(join(broken, "unit", "a.md"), "```sh\nif [ broken\n```\n[gone](gone.md)\n");
	const run = spawnSync(process.execPath, [script, broken], { encoding: "utf8" });
	assert.equal(run.status, 1);
	assert.match(run.stdout, /unit\/a\.md:1: \[fence-syntax\]/);
	assert.match(run.stdout, /unit\/a\.md:4: \[link-missing\]/);
});
