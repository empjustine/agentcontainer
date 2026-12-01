/**
 * @fileoverview The documentation-code contract, enforced mechanically (docs/d272).
 *
 * WHAT: walks every Markdown file in the tree (minus the tool-owned scratch
 * folders) and reports the four faults a machine can decide about the CODE a
 * document carries — the same "code" a reader pastes into a shell or trusts as
 * a path:
 *
 *   - `fence-language` a fence tag the gate does not know: the tag is a claim
 *   - `fence-syntax`   a block tagged with a parsed language that does not parse
 *   - `path-missing`   a `./`/`../` path in code that resolves to nothing
 *   - `link-missing`   a relative link whose target is not there
 *
 * WHY it exists: prose has a gate (oxfmt, then `docs/spec-check.mjs` for the
 * graph), and the code inside the documents had none, so it drifted in silence.
 * Measured when this landed: 20 blocks carried a language tag they did not
 * parse under, 15 links pointed at moved files, and 20 paths named things that
 * had been renamed or folded away — every one of them fixed in the same change,
 * because a leg that lands red is wallpaper (d272's argument, d107's posture).
 *
 * USAGE: `./node-run.sh docs/code-check.mjs [root]` — the gate leg in lint.sh.
 * Exit 0 clean, 1 findings, 2 cannot read the tree. Findings print as
 * `path:line: [code] sentence`: a markdown file holds many blocks, so the line
 * is what makes a finding locatable, and the rest of the shape is
 * `docs/spec-check.mjs`'s on purpose — a reader who can read one gate can read
 * both.
 *
 * The rules, the exemptions and the finding codes are documented in
 * `docs/writing-style.md`'s "Code in documents" section; this file is the
 * executable half of that contract and `docs/tests/code-check.test.mjs` pins
 * the behaviour of both. The tag vocabulary is the table below — a language the
 * gate does not know is a finding, not a silent pass, because adding it is one
 * table row plus its parser.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
// One frontmatter parser in this unit, used by both gates: a second regex here
// would be a second answer to "what does this document's status say".
import { parseFrontmatter } from "./spec-check.mjs";

/**
 * Directories that hold no repository source — the same set `docs/spec-check.mjs`
 * skips, for the same reason: a checkout without ThinkRail's scratch folder and
 * a rebuilt venv must not change the verdict.
 * @type {readonly string[]}
 */
const SKIP_DIRS = [".git", "node_modules", ".venv", ".thinkrail"];

/**
 * Markdown this tree does not author: the vendored writing guides are
 * third-party copy, and the model cards are scraped upstream READMEs. Neither
 * is a document a change here can fix, so checking them would only teach a
 * reader to ignore the gate.
 * @param {string} path repo-relative
 * @returns {boolean}
 */
function isForeign(path) {
	return path.startsWith("docs/docs/") || path.includes("/model-cards/");
}

/**
 * Lifecycle values that make a document finished work rather than a statement
 * about the present (docs/spec-graph-standard.md).
 * @type {readonly string[]}
 */
const FINISHED_STATUSES = ["done", "deprecated"];

/**
 * A record narrates a tree as it was when it was written, so what its code names
 * is exempt from `path-missing` — d042's research kind, decided two ways: the
 * path the log and the archive keep, and the `status:` a finished document
 * already carries. The second half is what lets an audit report stay where it
 * is instead of moving house to say "this was measured once". NOT exempt from
 * `link-missing`: a link is navigation, and navigation that 404s is broken on
 * the day it is read, whatever the record's date.
 * @param {Doc} doc
 * @returns {boolean}
 */
function isRecord(doc) {
	if (doc.path.startsWith("docs/archive/") || /^docs\/d\d{3}-/.test(doc.path)) { return true; }
	return FINISHED_STATUSES.includes(parseFrontmatter(doc.source).fields.status ?? "");
}

/**
 * Tag → parser family. `undefined` is a language the gate knows and does not
 * parse: JSONC has no parser in this toolchain, the Java/Go/TypeScript/SQL
 * blocks would need their compilers in an offline lint leg, and the rest is
 * prose in a fence (docs/d272's deferrals). An unknown tag is a finding — a
 * fragment is `text`, and the tag says what the block is.
 * @type {Map<string, string | undefined>}
 */
const LANGUAGE_FAMILY = new Map([
	["sh", "shell"],
	["bash", "shell"],
	["shell", "shell"],
	["py", "python"],
	["python", "python"],
	["js", "node"],
	["javascript", "node"],
	["mjs", "node"],
	["json", "json"],
	["jsonc", undefined],
	["ts", "typescript"],
	["typescript", "typescript"],
	["java", undefined],
	["go", undefined],
	["sql", undefined],
	["yaml", undefined],
	["yml", undefined],
	["toml", undefined],
	["mermaid", undefined],
	["console", undefined],
	["diff", undefined],
	["text", undefined],
	["txt", undefined],
	["ini", undefined],
	["nft", undefined],
	["powershell", undefined],
	["bibtex", undefined],
]);

/**
 * @typedef {object} Doc
 * @property {string} path repo-relative, forward slashes
 * @property {string} folder the directory it sits in, repo-relative
 * @property {string} source markdown contents
 */

/**
 * @typedef {object} Finding
 * @property {string} path
 * @property {number} line 1-based, the fence opener or the mention's line
 * @property {string} code
 * @property {string} message
 * @property {string} [target] repo-relative path a gitignore probe may re-test
 */

/**
 * A parser answers "does this block parse as my language"; an absent `error`
 * is a pass. `skipped` is the third answer — no interpreter on this host — and
 * it is reported to the operator rather than counted as a finding, because a box
 * without python cannot be asked to parse python.
 * @typedef {object} Outcome
 * @property {string} [error]
 * @property {string} [skipped]
 */

/** @typedef {(body: string) => Outcome} Parser */

/**
 * @typedef {object} FenceSpan
 * @property {string} tag
 * @property {number} line 1-based line of the opening fence
 * @property {string[]} body its lines, so a mention inside can report its own line
 * @property {number} end 1-based line of the closing fence (or of the last body line)
 */

/**
 * @typedef {object} Mention
 * @property {string} ref the `./`- or `../`-prefixed token
 * @property {number} line
 */

/**
 * Splits a document into fenced blocks with their line ranges. Fences may be
 * indented up to three spaces (CommonMark), which is what lets a block inside a
 * list item be checked at all, and a fence closes only on a run of backticks at
 * least as long as the one that opened it — how a document quotes a fence
 * inside a fence without the inner one ending the outer.
 * @param {string} source
 * @returns {FenceSpan[]}
 */
export function parseFences(source) {
	/** @type {FenceSpan[]} */
	const fences = [];
	/** @type {{ tag: string, line: number, fence: number, body: string[] } | undefined} */
	let open;
	for (const [index, line] of source.split("\n").entries()) {
		if (open === undefined) {
			const match = /^ {0,3}(`{3,})(.*)$/.exec(line);
			if (match !== null) {
				const info = (match[2] ?? "").trim().split(/[\s,{]/)[0] ?? "";
				open = { tag: info.toLowerCase(), line: index + 1, fence: (match[1] ?? "").length, body: [] };
			}
			continue;
		}
		const close = /^ {0,3}(`{3,})\s*$/.exec(line);
		if (close !== null && (close[1] ?? "").length >= open.fence) {
			fences.push({ tag: open.tag, line: open.line, body: open.body, end: index + 1 });
			open = undefined;
			continue;
		}
		open.body.push(line);
	}
	// An unclosed fence swallows the rest of the file. Reporting it as a block is
	// the honest reading: the author's tag is still a claim, and oxfmt has
	// already decided the surrounding shape.
	if (open !== undefined) {
		fences.push({ tag: open.tag, line: open.line, body: open.body, end: open.line + open.body.length });
	}
	return fences;
}

/**
 * Masks the code out of a document so a prose check sees prose. Links are the
 * reason this exists: `tools["tool-name"](input)` inside a code span is not a
 * link, and a gate that fires on one teaches its reader to skim past it.
 * @param {string} source
 * @param {FenceSpan[]} fences
 * @returns {{ line: number, text: string }[]}
 */
function proseLines(source, fences) {
	const fenced = new Set();
	for (const fence of fences) {
		for (let line = fence.line; line <= fence.end; line += 1) { fenced.add(line); }
	}
	/** @type {{ line: number, text: string }[]} */
	const prose = [];
	for (const [index, text] of source.split("\n").entries()) {
		const line = index + 1;
		if (fenced.has(line)) { continue; }
		prose.push({ line, text: text.replace(/`[^`]*`/g, "") });
	}
	return prose;
}

/**
 * The `./`/`../` tokens a document carries in CODE — inside a fence or an inline
 * span. Prose is not checked: `./clean-and-so-on` in a sentence is a word, and a
 * gate that cannot tell a word from a path is a gate nobody keeps green.
 * @param {string} source
 * @returns {Mention[]}
 */
export function codePaths(source) {
	/** @type {Mention[]} */
	const mentions = [];
	/** @param {string} text @param {number} line @returns {void} */
	const scan = (text, line) => {
		for (const match of text.matchAll(TOKEN)) {
			const ref = `${match[1] ?? ""}${match[2] ?? ""}`;
			// A trailing slash is a directory in a sentence, not a file to resolve.
			if (ref.endsWith("/") || ref.includes("//")) { continue; }
			mentions.push({ ref, line });
		}
	};
	const fences = parseFences(source);
	for (const fence of fences) {
		for (const [offset, text] of fence.body.entries()) { scan(text, fence.line + 1 + offset); }
	}
	const fenced = new Set();
	for (const fence of fences) {
		for (let line = fence.line; line <= fence.end; line += 1) { fenced.add(line); }
	}
	for (const [index, text] of source.split("\n").entries()) {
		const line = index + 1;
		if (fenced.has(line)) { continue; }
		for (const span of text.matchAll(/`([^`]+)`/g)) { scan(span[1] ?? "", line); }
	}
	return mentions;
}

/**
 * A `./` or `../` path token inside a line of code. `<…>` rides along so a
 * placeholder reaches `firstPresent` as a wildcard instead of being cut in two.
 * @type {RegExp}
 */
const TOKEN = /(?:^|[\s(`'"[=;,|])(\.\.[/]|\.\/)([A-Za-z0-9_@./<>-]*[A-Za-z0-9_>-])/g;

/**
 * The relative link targets a document carries. Anchors, URLs and absolute
 * paths are somebody else's business: a link is relative to its own file, so the
 * gate resolves it that way and nothing else — markdown's own semantics.
 * @param {string} source
 * @returns {{ target: string, line: number }[]}
 */
export function relativeLinks(source) {
	const links = [];
	for (const { line, text } of proseLines(source, parseFences(source))) {
		for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
			const raw = match[1] ?? "";
			const target = raw.split("#")[0] ?? "";
			if (target === "" || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) { continue; }
			links.push({ target: decodeTarget(target), line });
		}
	}
	return links;
}

/**
 * Percent-escapes are how a link spells a space; the path on disk has the space.
 * @param {string} target
 * @returns {string}
 */
function decodeTarget(target) {
	try {
		return decodeURIComponent(target);
	} catch {
		return target;
	}
}

/**
 * The parsers the gate runs. Shell and node are on every host this repo's shims
 * run on; python is not, so `pythonParser` can answer `skipped`.
 * @param {string} root absolute, for the `.venv` fallback
 * @returns {Map<string, Parser>}
 */
function defaultParsers(root) {
	const parsers = new Map([
		["shell", shellParser("sh")],
		["node", nodeParser()],
		["json", jsonParser()],
	]);
	const python = pythonInterpreter(root);
	parsers.set("python", python === undefined ? () => ({ skipped: "no python interpreter" }) : pythonParser(python));
	return parsers;
}

/**
 * The interpreter lint.sh has already installed, else the one on PATH. `PYTHON`
 * wins so an operator can point the leg at a specific one without editing this,
 * and each candidate is asked to RUN rather than probed with an existence test —
 * d228: a stat is not proof that the act will work, and the act here is one
 * `pass` statement.
 * @param {string} root
 * @returns {string | undefined}
 */
export function pythonInterpreter(root) {
	const candidates = [
		process.env.PYTHON,
		join(root, ".venv", "bin", "python"),
		join(root, ".venv", "Scripts", "python.exe"),
		"python3",
	];
	for (const candidate of candidates) {
		if (candidate === undefined) { continue; }
		const run = spawnSync(candidate, ["-c", "pass"], { stdio: "ignore" });
		if (run.error === undefined && run.status === 0) { return candidate; }
	}
	return;
}

/** @param {string} command @returns {Parser} */
function shellParser(command) {
	return (body) => {
		const run = spawnSync(command, ["-n"], { input: body, encoding: "utf8" });
		if (run.status === 0) { return {}; }
		return { error: firstLine(run.stderr) };
	};
}

/** @returns {Parser} */
function nodeParser() {
	return (body) => {
		// `--input-type=module` because the tree's own code is ESM and a documented
		// snippet follows it; `-` reads the block from stdin, so no temp file.
		const run = spawnSync(process.execPath, ["--check", "--input-type=module", "-"], {
			input: body,
			encoding: "utf8",
		});
		if (run.status === 0) { return {}; }
		return { error: firstLine(run.stderr) };
	};
}

/** @param {string} python @returns {Parser} */
function pythonParser(python) {
	return (body) => {
		const run = spawnSync(python, ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
			input: body,
			encoding: "utf8",
		});
		if (run.status === 0) { return {}; }
		if (run.error !== undefined || run.status === null) { return { skipped: "the python interpreter did not run" }; }
		const line = (run.stderr ?? "").split("\n").find((candidate) => candidate.includes("Error"));
		return { error: line === undefined ? firstLine(run.stderr) : line.trim() };
	};
}

/** @returns {Parser} */
function jsonParser() {
	return (body) => {
		try {
			JSON.parse(body);
			return {};
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	};
}

/**
 * @param {string | null} text
 * @returns {string}
 */
function firstLine(text) {
	const line = (text ?? "").split("\n").find((candidate) => candidate.trim() !== "");
	return line === undefined ? "does not parse" : line.trim();
}

/**
 * The paths a `./` token may name: relative to the document, then relative to
 * the repo root. Both, because a document writes `./run.sh` for a script beside
 * it and `coding-agent/run.sh` for one elsewhere — and neither spelling should
 * have to be guessed from the text. A candidate that climbs out of the
 * repository (`..` left over after normalizing) is not this gate's subject;
 * such a path is not in this tree at all.
 * @param {string} folder
 * @param {string} ref
 * @returns {string[]}
 */
function pathCandidates(folder, ref) {
	/** @type {string[]} */
	const candidates = [];
	for (const base of [folder === "" ? "." : folder, "."]) {
		const candidate = posix.normalize(posix.join(base, ref));
		if (candidate.startsWith("..")) { continue; }
		const trimmed = candidate.replace(/\/$/, "");
		if (!candidates.includes(trimmed)) { candidates.push(trimmed); }
	}
	return candidates;
}

/**
 * @param {Set<string>} tree every file and directory, repo-relative
 * @param {string[]} candidates
 * @returns {string | undefined} the first candidate that is there
 */
function firstPresent(tree, candidates) {
	for (const candidate of candidates) {
		// A `<placeholder>` in a path is a wildcard, not a missing file: the tree
		// documents `./clean-<type>.sh`, and a gate that demanded a literal
		// `clean-<type>.sh` would only teach authors to stop showing the shape.
		if (candidate.includes("<")) {
			const pattern = new RegExp(`^${candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/<[^<>/]*>/g, "[^/]+")}$`);
			for (const path of tree) {
				if (pattern.test(path)) { return candidate; }
			}
			continue;
		}
		if (tree.has(candidate)) { return candidate; }
	}
	return;
}

/**
 * The whole contract, decided from the documents plus the set of paths that
 * exist — no filesystem of its own, so a fixture tree is a `Set` and cannot
 * leak into the real one (the reason `docs/spec-check.mjs` splits the same way).
 * @param {Doc[]} docs
 * @param {Set<string>} tree
 * @param {Map<string, Parser>} parsers
 * @returns {Finding[]}
 */
export function checkDocs(docs, tree, parsers) {
	/** @type {Finding[]} */
	const findings = [];
	for (const doc of docs) {
		if (isForeign(doc.path)) { continue; }

		for (const fence of parseFences(doc.source)) {
			if (fence.tag === "") { continue; }
			if (!LANGUAGE_FAMILY.has(fence.tag)) {
				findings.push({
					path: doc.path,
					line: fence.line,
					code: "fence-language",
					message: `'${fence.tag}' is not a tag this gate knows — write text for a fragment, or add the language to docs/code-check.mjs`,
				});
				continue;
			}
			const family = LANGUAGE_FAMILY.get(fence.tag);
			const parser = family === undefined ? undefined : parsers.get(family);
			if (parser === undefined) { continue; }
			const outcome = parser(fence.body.join("\n"));
			if (outcome.error !== undefined) {
				findings.push({
					path: doc.path,
					line: fence.line,
					code: "fence-syntax",
					message: `this ${fence.tag} block does not parse: ${outcome.error}`,
				});
			}
		}

		for (const link of relativeLinks(doc.source)) {
			const candidates = pathCandidates(doc.folder, link.target);
			const target = candidates.find((candidate) => tree.has(candidate)) ?? candidates[0];
			if (target === undefined || tree.has(target)) { continue; }
			findings.push({
				path: doc.path,
				line: link.line,
				code: "link-missing",
				message: `link target '${link.target}' resolves to nothing`,
				target,
			});
		}

		if (isRecord(doc)) { continue; }
		for (const mention of codePaths(doc.source)) {
			const candidates = pathCandidates(doc.folder, mention.ref);
			if (candidates.length === 0) { continue; }
			if (firstPresent(tree, candidates) !== undefined) { continue; }
			findings.push({
				path: doc.path,
				line: mention.line,
				code: "path-missing",
				message: `'${mention.ref}' is not in this tree — a path elsewhere loses the ./ prefix (docs/writing-style.md)`,
				target: candidates[0] ?? "",
			});
		}
	}
	// Document order, then line: an author fixes a file top to bottom, so that is
	// the order the findings have to arrive in.
	return findings.sort((left, right) =>
		left.path === right.path ? left.line - right.line : left.path < right.path ? -1 : 1,
	);
}

/**
 * Collects every file and directory, skipping the tool-owned trees. Directories
 * are in the set because a link to a folder is a link, and sorted output keeps
 * the findings stable across runs — a gate whose output shuffles is a gate
 * nobody reads.
 * @param {string} root absolute
 * @returns {Set<string>}
 */
export function walkTree(root) {
	/** @type {Set<string>} */
	const found = new Set();
	/** @param {string} dir absolute @returns {void} */
	const walk = (dir) => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
			left.name < right.name ? -1 : 1,
		);
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (SKIP_DIRS.includes(entry.name)) { continue; }
				found.add(relative(root, join(dir, entry.name)).split(sep).join("/"));
				walk(join(dir, entry.name));
				continue;
			}
			found.add(relative(root, join(dir, entry.name)).split(sep).join("/"));
		}
	};
	walk(root);
	return found;
}

/**
 * Reads the tree and runs the checks, dropping what git ignores — the gate's
 * verdict must not be a fact about whether somebody ran the build first.
 * @param {string} root absolute path
 * @returns {Finding[]}
 */
export function checkTree(root) {
	const tree = walkTree(root);
	const docs = [...tree]
		.filter((path) => path.endsWith(".md") && !tree.has(`${path}/`))
		.map((path) => ({
			path,
			folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
			source: readFileSync(join(root, path), "utf8"),
		}));
	const findings = checkDocs(docs, tree, defaultParsers(root));
	const ignored = ignoredTargets(root, findings);
	return findings.filter((finding) => finding.target === undefined || !ignored.has(finding.target));
}

/**
 * A path git ignores is one the build writes (`estige/estige`, a fetched image
 * directory): the repository does not carry it, so whether it is on disk is a
 * fact about the host, not about the document — the same trap `./lint.sh` names
 * for the oxlint block. One `git check-ignore` for the whole batch, because the
 * verdict must not cost a process per path.
 * @param {string} root
 * @param {Finding[]} findings
 * @returns {Set<string>}
 */
function ignoredTargets(root, findings) {
	const candidates = [...new Set(findings.flatMap((finding) => (finding.target === undefined ? [] : [finding.target])))];
	if (candidates.length === 0) { return new Set(); }
	const run = spawnSync("git", ["check-ignore", "--stdin"], {
		cwd: root,
		input: `${candidates.join("\n")}\n`,
		encoding: "utf8",
	});
	if (run.error !== undefined || run.status === null || run.status > 1) { return new Set(); }
	return new Set((run.stdout ?? "").split("\n").filter((line) => line !== ""));
}

/**
 * @param {string} root
 * @param {Finding[]} findings
 * @returns {number} exit status
 */
function reportFindings(root, findings) {
	if (findings.length === 0) {
		console.log(`documentation code: ${root} — clean`);
		return 0;
	}
	for (const finding of findings) {
		console.log(`${finding.path}:${finding.line}: [${finding.code}] ${finding.message}`);
	}
	console.log(
		`documentation code: ${findings.length} finding(s) — docs/writing-style.md owns the rules`,
	);
	return 1;
}

/**
 * @param {string[]} argv
 * @returns {void}
 */
function main(argv) {
	const root = argv[0] ?? process.cwd();
	try {
		const findings = checkTree(root);
		if (pythonInterpreter(root) === undefined) {
			console.error(
				"code-check: no python interpreter — python blocks were reported unparsed (set PYTHON, or run ./lint.sh, which installs .venv)",
			);
		}
		process.exitCode = reportFindings(root, findings);
	} catch (error) {
		console.error(`code-check: cannot read ${root}: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 2;
	}
}

// `import.meta.main`, not an `import.meta.url === pathToFileURL(argv[1])`
// comparison: node realpaths the module URL but keeps argv[1]'s spelling, so a
// gate invoked through a symlink skipped main() and exited 0 as if the tree were
// clean (docs/spec-check.mjs measured the same trap).
if (import.meta.main) {
	main(process.argv.slice(2));
}
