/**
 * @fileoverview The reference harness for tersh's tests: the four tool calls a
 * plan may make, implemented over a real fixture tree to the contracts read from
 * pi's own tool sources (dist/core/tools/{read,grep,ls,find}.js), plus bash
 * itself as the oracle for the differential corpus.
 *
 * WHY a second implementation exists at all: the plan is checked against the
 * command it replaces, and bash is the only honest reference for "what the
 * command prints". These four functions are NOT tersh — they are the tool
 * contract the plan is written against, small enough to review, and
 * tersh/README.md lists the host behaviours they deliberately do not model
 * (.gitignore, the byte caps, image reads). One open item is running the same
 * corpus against the live host tools.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";

/**
 * @param {string} path
 * @param {string} text
 * @returns {void}
 */
function writeFile(path, text) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
}

/**
 * Builds one throwaway tree per suite: 40 numbered lines, a 2100-line file, two
 * source folders, a dotfile, and a markdown file — enough for every idiom in
 * the corpus, small enough that the read tool's 2000-line cap never fires in a
 * differential test.
 * @returns {string}
 */
export function makeFixture() {
	const dir = mkdtempSync(join(tmpdir(), "tersh-"));
	/** @param {number} count @returns {string} */
	const numbered = (count) => `${Array.from({ length: count }, (_unused, index) => `line ${index + 1}`).join("\n")}\n`;
	writeFile(join(dir, "notes.txt"), numbered(40));
	writeFile(join(dir, "long.txt"), numbered(2100));
	writeFile(join(dir, "src", "a.mjs"), `${["// alpha", "const alpha = 1;", "export function main() {", "\treturn alpha;", "}"].join("\n")}\n`);
	writeFile(join(dir, "src", "b.mjs"), `${["// beta", "const beta = 2;", "// alpha again"].join("\n")}\n`);
	writeFile(join(dir, "src", "nested", "deep.mjs"), "// deep\n");
	writeFile(join(dir, "docs", "readme.md"), "# readme\ngrep me\nsecond grep me line\n");
	writeFile(join(dir, "sub", "c.txt"), "grep me in c\n");
	writeFile(join(dir, ".dotfile"), "hidden\n");
	return dir;
}

/**
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
	let out = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				out += ".*";
				index += 1;
				continue;
			}
			out += "[^/]*";
			continue;
		}
		if (char === "?") { out += "."; continue; }
		out += char !== undefined && ".[](){}|^$+\\".includes(char) ? `\\${char}` : char ?? "";
	}
	return new RegExp(`^${out}$`, "u");
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
	/** @type {string[]} */
	const files = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git" || entry.name === "node_modules") { continue; }
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(path));
			continue;
		}
		files.push(path);
	}
	return files.sort();
}

/**
 * @param {string} root
 * @param {string} path
 * @returns {string}
 */
function posixRelative(root, path) {
	return relative(root, path).split(sep).join("/");
}

/**
 * The read tool: 1-indexed offset, limit in lines, content is the window's lines
 * joined with newlines (so a window that ends at EOF keeps the file's trailing
 * newline, exactly as the host's split/join does).
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function readTool(args) {
	const path = String(args.path);
	const lines = readFileSync(path, "utf8").split("\n");
	const offset = typeof args.offset === "number" ? args.offset : 1;
	const limit = typeof args.limit === "number" ? args.limit : undefined;
	const start = Math.max(0, offset - 1);
	if (start >= lines.length) { throw new Error(`Offset ${offset} is beyond end of file (${lines.length} lines total)`); }
	const end = limit === undefined ? undefined : Math.min(start + limit, lines.length);
	return lines.slice(start, end).join("\n");
}

/**
 * The grep tool: path:line: text for matches, path-line- text for context, one
 * path (file or directory), a match limit and symmetric context. A line is
 * marked once — a match inside another match's context stays a match — which is
 * what ripgrep's JSON events and GNU grep both render.
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function grepTool(args) {
	const pattern = String(args.pattern);
	const expression = new RegExp(args.literal ? pattern.replace(/[.*+?^$()|[\]{}\\]/gu, "\\$&") : pattern, args.ignoreCase ? "iu" : "u");
	const target = String(args.path);
	const isDirectory = statSync(target).isDirectory();
	const glob = typeof args.glob === "string" ? globToRegExp(args.glob) : null;
	const files = isDirectory
		? walk(target).filter((file) => glob === null || glob.test(posixRelative(target, file).split("/").pop() ?? ""))
		: [target];
	const limit = typeof args.limit === "number" ? args.limit : 100;
	const context = typeof args.context === "number" ? args.context : 0;
	/** @type {string[]} */
	const out = [];
	let matches = 0;
	for (const file of files) {
		const label = isDirectory ? posixRelative(target, file) : basename(file);
		const lines = readFileSync(file, "utf8").split("\n");
		if (lines.at(-1) === "") { lines.pop(); }
		/** @type {Map<number, boolean>} */
		const window = new Map();
		for (let index = 0; index < lines.length; index += 1) {
			if (!expression.test(lines[index] ?? "")) { continue; }
			matches += 1;
			for (let around = Math.max(0, index - context); around <= Math.min(lines.length - 1, index + context); around += 1) {
				window.set(around, window.get(around) === true || around === index);
			}
			if (matches >= limit) { break; }
		}
		for (const [index, isMatch] of [...window].sort((left, right) => left[0] - right[0])) {
			const text = lines[index] ?? "";
			out.push(isMatch ? `${label}:${index + 1}: ${text}` : `${label}-${index + 1}- ${text}`);
		}
		if (matches >= limit) { break; }
	}
	return out.join("\n");
}

/**
 * The ls tool: sorted entries, a trailing slash for directories, dotfiles
 * included.
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function lsTool(args) {
	const path = String(args.path);
	return readdirSync(path, { withFileTypes: true })
		.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
		.sort()
		.join("\n");
}

/**
 * The find tool: files only, one glob, results relative to the search root.
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function findTool(args) {
	const target = String(args.path);
	const pattern = globToRegExp(String(args.pattern));
	return walk(target)
		.filter((file) => pattern.test(basename(file)))
		.map((file) => posixRelative(target, file))
		.join("\n");
}

/**
 * Executes a planned tool call against the fixture.
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
export function referenceTool(name, args) {
	if (name === "read") { return readTool(args); }
	if (name === "grep") { return grepTool(args); }
	if (name === "ls") { return lsTool(args); }
	if (name === "find") { return findTool(args); }
	throw new Error(`no reference tool named ${name}`);
}

/**
 * @param {string} source
 * @param {string} cwd
 * @returns {string}
 */
export function bashStdout(source, cwd) {
	return execFileSync("bash", ["--noprofile", "--norc", "-c", source], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
}

/**
 * Whether bash's own parser accepts the sentence. Every ACCEPTED source must
 * pass this, and the policy-refusal corpus passes it too: a refusal is the
 * subset's choice, not a syntax error.
 * @param {string} source
 * @returns {boolean}
 */
export function bashAccepts(source) {
	try {
		execFileSync("bash", ["-n", "-c", source], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}
