/**
 * @fileoverview The measurement behind tersh (docs/d251): the mapping table is a
 * table test, and every read-window and search case is a differential against
 * the real command in a fixture tree. A rewrite that is merely plausible fails
 * here, which is the point of the subset being small.
 *
 * WHY bash is the oracle: "exact" is a claim about what the command prints, and
 * only the command prints that. The fixture is small and read-only, so running
 * it is safe and repeatable.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { runPlan, SUBSET, translate } from "../tersh.mjs";
import { bashAccepts, bashStdout, makeFixture, referenceTool } from "./harness.mjs";

const FIXTURE = makeFixture();
after(() => rmSync(FIXTURE, { recursive: true, force: true }));

/**
 * @param {string} source
 * @param {string} [workdir]
 * @returns {import("../tersh.mjs").TranslationResult}
 */
function plan(source, workdir = FIXTURE) {
	return translate(source, { cwd: FIXTURE, workdir });
}

/**
 * @param {import("../tersh.mjs").Translation} translation
 * @returns {Promise<string>}
 */
async function execute(translation) {
	const result = await runPlan(translation.statements, async (name, args) => referenceTool(name, args), translation.warnings);
	assert.equal(result.kind, "ok", result.text);
	return result.text;
}

/**
 * A planned call, flattened for the mapping table.
 * @param {import("../tersh.mjs").TranslationResult} result
 * @returns {unknown}
 */
function calls(result) {
	assert.equal(result.kind, "plan", result.kind === "refused" ? result.reason : "");
	return result.statements.map((statement) => statement.kind === "cd" ? ["cd", statement.path] : [statement.tool, statement.args, statement.headLines]);
}

/** @param {string} path @returns {string} */
function at(path) {
	return join(FIXTURE, path);
}

/**
 * Strips the one trailing newline a command prints and a window does not.
 * @param {string} text
 * @returns {string}
 */
function linewise(text) {
	return text.replace(/\n$/u, "");
}

/** @type {Array<[string, Record<string, string | number | boolean>]>} */
const READ_CASES = [
	["cat notes.txt", { path: at("notes.txt") }],
	["head notes.txt", { path: at("notes.txt"), limit: 10 }],
	["head -n 3 notes.txt", { path: at("notes.txt"), limit: 3 }],
	["head -3 notes.txt", { path: at("notes.txt"), limit: 3 }],
	["cat notes.txt | head -4", { path: at("notes.txt"), limit: 4 }],
	["sed -n 5,9p notes.txt", { path: at("notes.txt"), offset: 5, limit: 5 }],
	["sed -n 5p notes.txt", { path: at("notes.txt"), offset: 5, limit: 1 }],
	["sed -n '5,$p' notes.txt", { path: at("notes.txt"), offset: 5 }],
	["sed -n -e 38,40p notes.txt", { path: at("notes.txt"), offset: 38, limit: 3 }],
	["sed -n 2,6p notes.txt | head -2", { path: at("notes.txt"), offset: 2, limit: 2 }],
	["tail -n +38 notes.txt", { path: at("notes.txt"), offset: 38 }],
	["tail -n+38 notes.txt", { path: at("notes.txt"), offset: 38 }],
];

test("every read-window idiom maps to one read call and prints the same lines", async () => {
	for (const [source, args] of READ_CASES) {
		assert.deepEqual(calls(plan(source)), [["read", args, null]], source);
		const expected = bashStdout(source, FIXTURE);
		const actual = await execute(/** @type {import("../tersh.mjs").Translation} */ (plan(source)));
		assert.equal(linewise(actual), linewise(expected), source);
	}
});

test("cd moves the base path of the statements after it, and both print the same lines", async () => {
	const source = "cd src && sed -n 2,3p a.mjs";
	assert.deepEqual(calls(plan(source)), [
		["cd", at("src")],
		["read", { path: at("src/a.mjs"), offset: 2, limit: 2 }, null],
	]);
	const actual = await execute(/** @type {import("../tersh.mjs").Translation} */ (plan(source)));
	assert.equal(linewise(actual), linewise(bashStdout(source, FIXTURE)));
});

test("a standalone cd is a plan step with no tool call", () => {
	assert.deepEqual(calls(plan("cd src")), [["cd", at("src")]]);
});

/** @param {string} text @param {"tool" | "bash"} kind @returns {string[]} */
function grepRecords(text, kind) {
	if (text.trim() === "") { return []; }
	return text
		.replace(/\n$/u, "")
		.split("\n")
		.filter((line) => line !== "--")
		.map((line) => {
			const match = kind === "tool"
				? /^(?<path>.*?)(?<sep>[:-])(?<line>\d+)(?<sep2>[:-]) (?<text>.*)$/u.exec(line)
				: /^(?<path>[^:-]+)(?<sep>[:-])(?<line>\d+)(?<sep2>[:-])(?<text>.*)$/u.exec(line);
			assert.ok(match !== null, `unparsed ${kind} line: ${line}`);
			const groups = match.groups;
			assert.ok(groups !== undefined);
			return [basename(String(groups.path)), groups.line, groups.sep === ":" && groups.sep2 === ":" ? "match" : "context", String(groups.text).replace(/^ /u, "")].join("\t");
		})
		.sort();
}

/** @type {Array<[string, Record<string, string | number | boolean>]>} */
const GREP_CASES = [
	["grep -n alpha src/a.mjs", { pattern: "alpha", path: at("src/a.mjs") }],
	["grep -rn alpha src", { pattern: "alpha", path: at("src") }],
	["grep -Rni ALPHA src", { pattern: "ALPHA", path: at("src"), ignoreCase: true }],
	["grep -rF 'const alpha' src", { pattern: "const alpha", path: at("src"), literal: true }],
	["grep -rn -C 1 alpha src", { pattern: "alpha", path: at("src"), context: 1 }],
	["grep -rn -C1 alpha src", { pattern: "alpha", path: at("src"), context: 1 }],
	["grep -rn --include='*.mjs' alpha src", { pattern: "alpha", path: at("src"), glob: "*.mjs" }],
	["grep -rn 'alpha\\|beta' src", { pattern: "alpha|beta", path: at("src") }],
	["grep -rn 'alpha' . 2>/dev/null", { pattern: "alpha", path: FIXTURE }],
];

test("every grep idiom maps to one grep call with the same match set", async () => {
	for (const [source, args] of GREP_CASES) {
		assert.deepEqual(calls(plan(source)), [["grep", args, null]], source);
		const oracle = source.replace(/^grep /u, "grep -Hn ").replace(" 2>/dev/null", "");
		const expected = bashStdout(oracle, FIXTURE);
		const actual = await execute(/** @type {import("../tersh.mjs").Translation} */ (plan(source)));
		assert.deepEqual(grepRecords(actual, "tool"), grepRecords(expected, "bash"), source);
	}
});

test("a trailing head truncates the search output and folds into a read window", async () => {
	const search = plan("grep -rn alpha src | head -2");
	assert.deepEqual(calls(search), [["grep", { pattern: "alpha", path: at("src") }, 2]]);
	assert.equal((await execute(/** @type {import("../tersh.mjs").Translation} */ (search))).split("\n").length, 2);
	const folded = plan("sed -n 2,6p notes.txt | head -2");
	assert.deepEqual(calls(folded), [["read", { path: at("notes.txt"), offset: 2, limit: 2 }, null]]);
});

test("ls maps to the ls tool, and the dotfile is the declared delta", async () => {
	const planned = plan("ls -a");
	assert.deepEqual(calls(planned), [["ls", { path: FIXTURE }, null]]);
	const actual = await execute(/** @type {import("../tersh.mjs").Translation} */ (planned));
	/** @type {string[]} */
	const entries = actual.split("\n").map((entry) => entry.replace(/\/$/u, ""));
	const plain = bashStdout("ls -1 .", FIXTURE).split("\n").filter((entry) => entry !== "");
	assert.deepEqual(entries.filter((entry) => !plain.includes(entry)), [".dotfile"]);
	const explicit = bashStdout("ls -a1 .", FIXTURE).split("\n").filter((entry) => entry !== "" && entry !== "." && entry !== "..").sort();
	assert.deepEqual(entries.slice().sort(), explicit);
});

test("find maps to the find tool with the same file set", async () => {
	const planned = plan("find . -name '*.mjs'");
	assert.deepEqual(calls(planned), [["find", { pattern: "*.mjs", path: FIXTURE }, null]]);
	const actual = await execute(/** @type {import("../tersh.mjs").Translation} */ (planned));
	const expected = bashStdout("find . -name '*.mjs'", FIXTURE).split("\n").filter((line) => line !== "").map((line) => line.replace(/^\.\//u, "")).sort();
	assert.deepEqual(actual.split("\n").sort(), expected);
});

/** @type {Array<[string, string]>} */
const POLICY_REFUSALS = [
	["jq . package.json", "no harness tool runs one"],
	["python3 -m json.tool package.json", "exec by construction"],
	["awk '{print $1}' notes.txt", "language runtime"],
	["wc -l notes.txt", "a count is not a window"],
	["sort notes.txt", "a text transform has no tool"],
	["xargs echo", "child process"],
	["rm notes.txt", "read-only"],
	["echo hello", "no output tool"],
	["git status", "not a read of the worktree's text"],
	["cat notes.txt | grep alpha", "after a pipe is not in the subset"],
	["cat notes.txt | wc -l", "after a pipe is not in the subset"],
	["grep -A 1 alpha notes.txt", "context symmetrically"],
	["grep -v alpha notes.txt", "grep -v is not in the subset"],
	["grep -E 'a+' notes.txt", "grep -E is not in the subset"],
	["grep --exclude='*.md' alpha .", "grep --exclude is not in the subset"],
	["grep -rn -m 1 alpha src", "counts matches per file"],
	["tail -n 5 notes.txt", "only tail"],
	["tail -f notes.txt", "follow mode"],
	["sed -n 's/a/b/p' notes.txt", "is not a line window"],
	["sed -i 's/a/b/' notes.txt", "sed without -n"],
	["find . -name '*.mjs' -maxdepth 1", "-maxdepth has no mapping"],
	["find . -type d", "find without -name"],
	["find . -name '*.mjs' -type d", "only -type f"],
	["find . -name 'src/*.mjs'", "never matches a /"],
	["ls -l", "long format"],
	["ls -R", "find tool's job"],
	["cat notes.txt also.txt", "exactly one file"],
	["cat -n notes.txt", "cat -n is not in the subset"],
	["head -n 0 notes.txt", "head -n needs a count"],
	["sed -n 9,5p notes.txt", "ends before it starts"],
];

test("a policy refusal names its reason and nothing runs", () => {
	for (const [source, reason] of POLICY_REFUSALS) {
		const result = plan(String(source));
		assert.equal(result.kind, "refused", String(source));
		if (result.kind !== "refused") { continue; }
		if (reason !== null) { assert.match(result.reason, new RegExp(String(reason), "u"), String(source)); }
		assert.ok(result.hint.length > 0, String(source));
		// A refusal is policy, not syntax: bash would have run this sentence.
		assert.equal(bashAccepts(String(source)), true, `bash cannot parse the refusal case: ${source}`);
	}
});

test("syntax outside the grammar is refused with a position", () => {
	const cases = [
		"cat $(ls)",
		"cat `ls`",
		"cat $HOME/notes.txt",
		"cat notes.txt > copy.txt",
		"cat notes.txt 2>&1",
		"cat *",
		"cat notes.txt; ; cat notes.txt",
		"cat notes.txt || true",
		"cat notes.txt &",
		"cat notes.txt # trailing comment",
		"cat notes.txt | head -2 | tail -1",
		"cat notes.txt 2 > /dev/null",
		"cat 'unterminated",
		"cat notes.txt &&",
	];
	for (const source of cases) {
		const result = plan(source);
		assert.equal(result.kind, "refused", source);
		if (result.kind !== "refused") { continue; }
		assert.notEqual(result.at, null, source);
	}
	const empty = plan("   ");
	assert.equal(empty.kind, "refused");
	if (empty.kind === "refused") { assert.equal(empty.at, null); }
});

test("an accepted sentence is always valid bash", () => {
	const accepted = [READ_CASES.map(([source]) => source), GREP_CASES.map(([source]) => source), ["cd src && ls", "ls -1", "find src -name '*.mjs' -type f", "grep -rn alpha . 2>/dev/null", "ls src 2>/dev/null"]].flat();
	for (const source of accepted) {
		assert.equal(bashAccepts(String(source)), true, String(source));
	}
});

test("a path outside the workdir is rewritten and warned about, never refused", async () => {
	const result = plan("cat /etc/hosts");
	assert.equal(result.kind, "plan");
	if (result.kind !== "plan") { return; }
	assert.equal(result.statements.length, 1);
	assert.deepEqual(result.warnings, ["path outside the session workdir: /etc/hosts"]);
	const text = await runPlan(result.statements, async () => "127.0.0.1 localhost", result.warnings);
	assert.equal(text.kind, "ok");
	assert.match(text.text, /^tersh: warning: path outside the session workdir: \/etc\/hosts/u);
	const moved = plan("cd /tmp && ls");
	assert.equal(moved.kind, "plan");
	if (moved.kind !== "plan") { return; }
	assert.deepEqual(moved.warnings, ["cd leaves the session workdir: /tmp", "path outside the session workdir: /tmp"]);
	assert.equal(moved.statements[0]?.kind === "cd" && moved.statements[0].outside, true);
});

test("the table and the planners agree, in both directions", () => {
	const samples = {
		cat: "cat notes.txt",
		head: "head notes.txt",
		tail: "tail -n +2 notes.txt",
		sed: "sed -n 1,2p notes.txt",
		grep: "grep -rn alpha src",
		ls: "ls",
		find: "find . -name '*.mjs'",
	};
	assert.deepEqual(Object.keys(samples).sort(), Object.keys(SUBSET.commands).sort());
	for (const [command, source] of Object.entries(samples)) {
		const result = plan(source);
		assert.equal(result.kind, "plan", command);
		if (result.kind !== "plan") { continue; }
		const call = result.statements.find((statement) => statement.kind === "call");
		assert.ok(call !== undefined, command);
		if (call === undefined || call.kind !== "call") { continue; }
		assert.equal(call.tool, SUBSET.commands[command]?.tool, command);
		assert.ok(SUBSET.tools.includes(call.tool), command);
	}
	for (const [command, reason] of Object.entries(SUBSET.refusedCommands)) {
		const result = plan(`${command} notes.txt`);
		assert.equal(result.kind, "refused", command);
		if (result.kind === "refused") { assert.equal(result.reason, reason, command); }
	}
});

test("a failing tool call ends the script as a failed result", async () => {
	const result = plan("cat notes.txt && cat missing.txt");
	assert.equal(result.kind, "plan");
	if (result.kind !== "plan") { return; }
	const run = await runPlan(result.statements, async (name, args) => {
		if (String(args.path).endsWith("missing.txt")) { throw new Error("Path not found"); }
		return referenceTool(name, args);
	});
	assert.equal(run.kind, "failed");
	assert.match(run.text, /missing\.txt/u);
});
