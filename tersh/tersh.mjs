/**
 * @fileoverview tersh — a rewriter, not a shell: it parses the small subset of
 * bash idioms a model types in order to READ something, and turns each one into
 * the harness tool call that means the same thing (docs/d251).
 *
 * WHY a private parser and not a bash parser: this unit's claim is "every
 * ACCEPTED sentence is exact and read-only", so the accepted grammar IS the
 * proof obligation. A general bash parser would accept more than the subset and
 * push the proof into node-shape inspection; a closed grammar refuses at the
 * token it does not know. The tests hold the grammar to two measured
 * properties: every accepted sentence is valid bash, and every read-window
 * sentence prints exactly the lines the command prints.
 *
 * WHY the plan is tool calls and not file I/O: the harness tools already exist,
 * are already bounded, and are already reviewed. A second reader of the
 * filesystem would be a second truth — d156's pipeline finding, one layer up.
 *
 * WHY the subset is data (SUBSET) and the mapping is code: the table is what a
 * reviewer reads (accepted commands, flags, the delta each rewrite admits);
 * the planner is where a form either fits an exact mapping or fails. The test
 * suite fails when the two disagree, so the table cannot drift into prose.
 *
 * USAGE: ./node-run.sh tersh/tersh.mjs [--cwd DIR] [--workdir DIR] '<source>'
 *   prints the translation as JSON; exit 0 on a plan, 1 on a refusal, 64 usage.
 */
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A word as bash would pass it: quotes removed, no expansions, plus the source
 * position the refusal diagnostics point at.
 * @typedef {{ text: string, quoted: boolean, line: number, column: number }} Word
 */

/**
 * @typedef {{ kind: "word", text: string, quoted: boolean, line: number, column: number }
 *   | { kind: "stderr", line: number, column: number }
 *   | { kind: "pipe" | "and" | "semicolon" | "newline", line: number, column: number }} Token
 */

/** @typedef {{ command: Word, args: Word[], dropStderr: boolean }} Stage */
/**
 * @typedef {{ kind: "cd", path: Word } | { kind: "pipeline", stages: Stage[] }} Statement
 * @typedef {{ statements: Statement[] }} Program
 */

/** @typedef {Record<string, string | number | boolean>} ToolArgs */
/**
 * @typedef {{ kind: "call", tool: "read" | "grep" | "find" | "ls", args: ToolArgs, headLines: number | null, source: string }} PlanCall
 * @typedef {{ kind: "cd", path: string, outside: boolean } | PlanCall} PlanStatement
 */

/**
 * @typedef {{ kind: "plan", statements: PlanStatement[], warnings: string[] }} Translation
 * @typedef {{ kind: "refused", reason: string, at: { line: number, column: number } | null, hint: string }} Refusal
 * @typedef {Translation | Refusal} TranslationResult
 */

/**
 * The one cursor the planners share: a cd statement moves cwd, and a path that
 * leaves the workdir earns a warning instead of a refusal (docs/d251).
 * @typedef {{ cwd: string, workdir: string, warnings: string[] }} Place
 */

/** @typedef {{ offset: number, limit: number | null }} Range */
/** @typedef {{ tool: string, forms: readonly string[], flags: readonly string[], delta: string }} CommandSpec */

/**
 * The decided subset. Every accepted command names the harness tool it becomes
 * and the delta the rewrite admits; a command absent from both tables is refused
 * with the generic reason in planStage. A row here without a planner branch
 * fails the test suite, and so does a branch without a row.
 * @type {{ version: number, tools: readonly string[], commands: Record<string, CommandSpec>, refusedCommands: Record<string, string>, syntax: { accepted: readonly string[], refused: readonly string[] } }}
 */
export const SUBSET = {
	version: 1,
	tools: ["read", "grep", "find", "ls"],
	commands: {
		cat: {
			tool: "read",
			forms: ["cat FILE"],
			flags: [],
			delta: "the read tool caps one read at 2000 lines / 50 KB and appends a continuation notice; cat prints the whole file",
		},
		head: {
			tool: "read",
			forms: ["head FILE", "head -n N FILE", "head -N FILE", "READER | head -N"],
			flags: [],
			delta: "identical for a file that fits one read; the same 2000-line cap applies",
		},
		tail: {
			tool: "read",
			forms: ["tail -n +N FILE"],
			flags: [],
			delta: "only the '-n +N' form maps: the LAST N lines need the file's length, which no tool call returns (d156)",
		},
		sed: {
			tool: "read",
			forms: ["sed -n A,Bp FILE", "sed -n A,$p FILE", "sed -n Np FILE"],
			flags: ["-n"],
			delta: "a line window maps exactly; -i, the substitute command and the r/w script commands are excluded because they write",
		},
		grep: {
			tool: "grep",
			forms: ["grep [-n] [-i] [-F] [-r|-R] [-C N] [--include=GLOB] PATTERN PATH", "grep ... | head -N"],
			flags: ["-n", "-i", "-F", "-r", "-R", "-C", "--include"],
			delta: "the tool numbers every match (path:line: text), stops at 100 matches by default, shortens long lines, and skips files .gitignore excludes; the command does none of that",
		},
		ls: {
			tool: "ls",
			forms: ["ls [-a] [-1] [PATH]"],
			flags: ["-a", "-1"],
			delta: "the tool sorts entries, marks directories with a trailing slash, always includes dotfiles, and caps at 500 entries",
		},
		find: {
			tool: "find",
			forms: ["find PATH -name GLOB [-type f]"],
			flags: ["-name", "-type"],
			delta: "the tool returns files only, matches one glob, respects .gitignore, and caps at 1000 results",
		},
	},
	refusedCommands: {
		awk: "awk is a language runtime: the corpus lists shell and file-write for it (d194's deny roster)",
		python3: "a language runtime is exec by construction; python3 -m json.tool is still a process",
		perl: "a language runtime is exec by construction (d194's deny roster)",
		node: "a language runtime is exec by construction (d194's deny roster)",
		jq: "a JSON filter is a language; no harness tool runs one",
		xargs: "xargs turns its input into argv for a child process",
		wc: "a count is not a window: the read tool returns lines, not a total",
		sort: "a text transform has no tool; read the window and transform it in the answer",
		uniq: "a text transform has no tool; read the window and transform it in the answer",
		cut: "a text transform has no tool; read the window and transform it in the answer",
		tr: "a text transform has no tool; read the window and transform it in the answer",
		echo: "there is no output tool; a command that only prints is a message, not an action",
		printf: "there is no output tool; a command that only prints is a message, not an action",
		pwd: "the working directory is the harness's own; nothing needs to ask",
		tee: "the subset is read-only: writes belong to the write and edit tools",
		rm: "the subset is read-only: writes belong to the write and edit tools",
		mv: "the subset is read-only: writes belong to the write and edit tools",
		cp: "the subset is read-only: writes belong to the write and edit tools",
		mkdir: "the subset is read-only: writes belong to the write and edit tools",
		touch: "the subset is read-only: writes belong to the write and edit tools",
		chmod: "the subset is read-only: writes belong to the write and edit tools",
		git: "git reaches history, hooks and a pager; it is not a read of the worktree's text",
		rg: "the grep tool IS that search; call grep and let it map",
	},
	syntax: {
		accepted: [
			"one command per line, or joined by && or ;",
			"one pipe stage, and only a trailing | head -N",
			"a trailing 2>/dev/null",
			"single and double quotes as literal quoting",
			"cd DIR to set the base path of the statements after it",
		],
		refused: [
			"||",
			"|&",
			"& (background)",
			"$ (expansion)",
			"backtick (command substitution)",
			"backslash outside a quote",
			"the bash-special escapes inside double quotes",
			"unquoted globs * ? [ ]",
			"~ (tilde)",
			"< > (redirections other than 2>/dev/null)",
			"( ) { } (subshells and groups)",
			"# (comments)",
		],
	},
};

/** Characters that may appear unquoted in a word; everything else is refused. */
const WORD_CHAR = /[A-Za-z0-9_./:=,+@%^-]/u;

/** The one redirection the subset accepts, spelled exactly this way. */
const STDERR_NULL = "2>/dev/null";

/** The backtick, spelled without the character so this file never carries one. */
const BACKTICK = String.fromCharCode(96);

/** Inside double quotes bash still eats a backslash before these. */
const DOUBLE_QUOTE_ESCAPES = "$@\"\\\n";

/** Metacharacters that are a literal when escaped in both GNU grep BRE and Rust regex. */
const SHARED_ESCAPES = ".*[]^$\\/-";

/** BRE operators written with a backslash; Rust regex spells them bare. */
const BRE_OPERATORS = "|+?()";

/** @type {ReadonlyMap<string, string>} */
const REFUSED_CHARS = new Map([
	["$", "shell expansion ($name, $(...)) is not in the subset"],
	[BACKTICK, "command substitution is not in the subset"],
	["\\", "an escape or a line continuation is not in the subset"],
	["<", "input redirection is not in the subset"],
	[">", "output redirection is not in the subset; only 2>/dev/null is accepted"],
	["(", "a subshell or a group is not in the subset"],
	[")", "a subshell or a group is not in the subset"],
	["{", "brace expansion or a group is not in the subset"],
	["}", "brace expansion or a group is not in the subset"],
	["*", "an unquoted glob would be expanded by bash but not by a tool call: quote it"],
	["?", "an unquoted glob would be expanded by bash but not by a tool call: quote it"],
	["[", "an unquoted glob would be expanded by bash but not by a tool call: quote it"],
	["]", "an unquoted glob would be expanded by bash but not by a tool call: quote it"],
	["~", "tilde expansion is not in the subset: write the path"],
	["!", "history expansion, or find's ! predicate, is not in the subset"],
	["#", "a comment is not in the subset"],
]);

/**
 * The one refusal this module throws; translate() catches it and returns it as
 * data, so a policy refusal is a value the caller can inspect, not a crash.
 */
class RefusalError extends Error {
	/** @type {string} */
	reason;
	/** @type {{ line: number, column: number } | null} */
	at;
	/** @type {string} */
	hint;

	/**
	 * @param {string} reason
	 * @param {{ line: number, column: number } | null} at
	 * @param {string} hint
	 */
	constructor(reason, at, hint) {
		super(reason);
		this.reason = reason;
		this.at = at;
		this.hint = hint;
	}
}

/**
 * @param {string} reason
 * @param {{ line: number, column: number } | null} at
 * @param {string} hint
 * @returns {never}
 */
function fail(reason, at, hint) {
	throw new RefusalError(reason, at, hint);
}

/**
 * @param {{ line: number, column: number }} token
 * @returns {{ line: number, column: number }}
 */
function position(token) {
	return { line: token.line, column: token.column };
}

/**
 * @param {string | undefined} char
 * @returns {boolean}
 */
function isSpace(char) {
	return char === " " || char === "\t" || char === "\n" || char === undefined;
}

/**
 * Splits the source into words and the separators the grammar names. Every
 * character it does not know is a refusal AT ITS POSITION: a diagnostic that
 * points at the token is what lets a model fix the sentence in one turn.
 * @param {string} source
 * @returns {Token[]}
 */
function lex(source) {
	/** @type {Token[]} */
	const tokens = [];
	let index = 0;
	let line = 1;
	let lineStart = 0;
	/** @returns {{ line: number, column: number }} */
	const here = () => ({ line, column: index - lineStart + 1 });

	/**
	 * Reads one quoted run. Both quote kinds are literal to the SHELL except the
	 * escapes double quotes still interpret; those are refused rather than
	 * resolved, so the word text is exactly the argv bash would pass.
	 * @param {string} quote
	 * @returns {string} the text between the quotes
	 */
	const quotedRun = (quote) => {
		const start = here();
		let cursor = index + 1;
		while (cursor < source.length) {
			const char = source[cursor];
			if (char === quote) { break; }
			if (char === "\n") { fail("a quoted newline is not in the subset", start, "keep one command per line"); }
			if (quote === "\"" && char === "\\") {
				const escaped = source[cursor + 1];
				if (escaped === undefined || DOUBLE_QUOTE_ESCAPES.includes(escaped)) {
					fail(`the escape \\${escaped ?? ""} changes meaning inside double quotes`, start, "use single quotes, or drop the backslash");
				}
				cursor += 2;
				continue;
			}
			if (quote === "\"" && (char === "$" || char === BACKTICK)) {
				fail(REFUSED_CHARS.get(char) ?? "an expansion is not in the subset", start, "single quotes keep it literal");
			}
			cursor += 1;
		}
		if (cursor >= source.length) { fail("an unterminated quote", start, "close the quote"); }
		const text = source.slice(index + 1, cursor);
		index = cursor + 1;
		return text;
	};

	/** @returns {void} */
	const wordToken = () => {
		const word = { text: "", quoted: false, line, column: index - lineStart + 1 };
		while (index < source.length) {
			const char = source[index];
			if (char === undefined || char === " " || char === "\t" || char === "\n" || char === "|" || char === "&" || char === ";") { break; }
			if (char === "'" || char === "\"") {
				word.text += quotedRun(char);
				word.quoted = true;
				continue;
			}
			if (WORD_CHAR.test(char)) {
				word.text += char;
				index += 1;
				continue;
			}
			fail(REFUSED_CHARS.get(char) ?? `${JSON.stringify(char)} is not in the subset`, here(), "the subset is read-only commands and a trailing | head -N");
		}
		tokens.push({ kind: "word", ...word });
	};

	while (index < source.length) {
		const char = source[index];
		if (char === undefined) { break; }
		if (char === "\n") {
			tokens.push({ kind: "newline", ...here() });
			index += 1;
			line += 1;
			lineStart = index;
			continue;
		}
		if (char === " " || char === "\t") { index += 1; continue; }
		if (char === "|") {
			if (source[index + 1] === "|") {
				fail("|| is not in the subset", here(), "a read-only sequence needs no fallback; drop the fallback branch");
			}
			tokens.push({ kind: "pipe", ...here() });
			index += 1;
			continue;
		}
		if (char === "&") {
			if (source[index + 1] !== "&") {
				fail("a background job is not in the subset", here(), "join statements with &&");
			}
			tokens.push({ kind: "and", ...here() });
			index += 2;
			continue;
		}
		if (char === ";") {
			tokens.push({ kind: "semicolon", ...here() });
			index += 1;
			continue;
		}
		const before = index === 0 ? " " : source[index - 1] ?? " ";
		const after = source[index + STDERR_NULL.length];
		if (source.startsWith(STDERR_NULL, index) && isSpace(before) && (isSpace(after) || after === "|" || after === ";")) {
			tokens.push({ kind: "stderr", ...here() });
			index += STDERR_NULL.length;
			continue;
		}
		if (char === "'" || char === "\"" || WORD_CHAR.test(char)) {
			wordToken();
			continue;
		}
		fail(REFUSED_CHARS.get(char) ?? `${JSON.stringify(char)} is not in the subset`, here(), "the subset is read-only commands and a trailing | head -N");
	}
	return tokens;
}

/**
 * @param {Token[]} tokens
 * @returns {Program}
 */
function parse(tokens) {
	let index = 0;
	/** @returns {Token | undefined} */
	const peek = () => tokens[index];
	/** @returns {void} */
	const skipNewlines = () => {
		while (peek()?.kind === "newline") { index += 1; }
	};
	/** @type {Statement[]} */
	const statements = [];
	skipNewlines();
	while (peek() !== undefined) {
		statements.push(statement());
		const separator = peek();
		if (separator === undefined) { break; }
		if (separator.kind === "and") {
			index += 1;
			skipNewlines();
			if (peek() === undefined) { fail("&& at the end of the script", position(separator), "put a command after it"); }
			continue;
		}
		if (separator.kind === "newline" || separator.kind === "semicolon") {
			index += 1;
			skipNewlines();
			continue;
		}
		fail(`${separator.kind} is not in the subset here`, position(separator), "separate statements with a newline, && or ;");
	}
	return { statements };

	/**
	 * @returns {Statement}
	 */
	function statement() {
		const first = stage();
		if (first.command.text === "cd") {
			const path = first.args[0];
			if (path === undefined || first.args.length !== 1) {
				fail("cd takes exactly one path", position(first.command), "write cd DIR");
			}
			if (first.dropStderr) { fail("a redirect on cd is not in the subset", position(first.command), "drop 2>/dev/null"); }
			if (peek()?.kind === "pipe") { fail("cd cannot be in a pipeline", position(first.command), "run the command as its own statement"); }
			return { kind: "cd", path };
		}
		return { kind: "pipeline", stages: pipeline(first) };
	}

	/**
	 * @param {Stage} first
	 * @returns {Stage[]}
	 */
	function pipeline(first) {
		/** @type {Stage[]} */
		const stages = [first];
		while (peek()?.kind === "pipe") {
			index += 1;
			stages.push(stage());
		}
		return stages;
	}

	/**
	 * @returns {Stage}
	 */
	function stage() {
		const token = peek();
		if (token === undefined || token.kind !== "word") {
			fail("a command must start with a word", token === undefined ? null : position(token), "write the command name");
		}
		index += 1;
		if (token.text === "") { fail("an empty command", position(token), "write the command name"); }
		/** @type {Word[]} */
		const args = [];
		let dropStderr = false;
		while (true) {
			const next = peek();
			if (next === undefined) { break; }
			if (next.kind === "stderr") {
				if (dropStderr) { fail("one redirect is enough", position(next), "drop the second one"); }
				dropStderr = true;
				index += 1;
				continue;
			}
			if (next.kind !== "word") { break; }
			if (dropStderr) { fail("a redirect must follow its command's arguments", position(next), "put 2>/dev/null last"); }
			if (next.text === "") { fail("an empty argument", position(next), "drop the empty quotes"); }
			args.push(next);
			index += 1;
		}
		return { command: token, args, dropStderr };
	}
}

/**
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function within(root, target) {
	return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * A path outside the session workdir is STILL rewritten; the warning is the
 * harness's chance to say so, which is the whole location policy (docs/d251).
 * The check is lexical: a symlink inside the workdir can point out of it, and
 * the tool that receives the path is the layer that resolves it.
 * @param {string} path
 * @param {Place} place
 * @returns {void}
 */
function warnOutside(path, place) {
	if (!within(place.workdir, path)) { place.warnings.push(`path outside the session workdir: ${path}`); }
}

/**
 * @param {string} text
 * @param {Word} at
 * @param {string} message
 * @returns {number}
 */
function wholeNumber(text, at, message) {
	if (!/^\d+$/u.test(text)) { fail(message, position(at), "write a whole number"); }
	const value = Number(text);
	if (value < 1) { fail(message, position(at), "the number must be at least 1"); }
	return value;
}

/**
 * The stage as a normalized record for the tool's details: quotes are not
 * reconstructed, because the plan (not the source string) is what ran.
 * @param {Stage} stage
 * @returns {string}
 */
function stageSource(stage) {
	const words = [stage.command, ...stage.args].map((word) => word.text).join(" ");
	return stage.dropStderr ? `${words} 2>/dev/null` : words;
}

/**
 * @param {Stage} stage
 * @param {Word} file
 * @param {Range} range
 * @param {Place} place
 * @returns {PlanCall}
 */
function readCall(stage, file, range, place) {
	const path = resolve(place.cwd, file.text);
	warnOutside(path, place);
	/** @type {ToolArgs} */
	const args = { path };
	if (range.offset !== 1) { args.offset = range.offset; }
	if (range.limit !== null) { args.limit = range.limit; }
	return { kind: "call", tool: "read", args, headLines: null, source: stageSource(stage) };
}

/**
 * @param {Stage} stage
 * @returns {{ lines: number, file: Word | null }}
 */
function headForm(stage) {
	const words = stage.args;
	const first = words[0];
	let lines = 10;
	let rest = words;
	if (first !== undefined && first.text === "-n") {
		const value = words[1];
		if (value === undefined) { fail("head -n needs a count", position(first), "write head -n N FILE"); }
		lines = wholeNumber(value.text, value, "head -n needs a count");
		rest = words.slice(2);
	} else if (first !== undefined && /^-n\d+$/u.test(first.text)) {
		lines = wholeNumber(first.text.slice(2), first, "head -n needs a count");
		rest = words.slice(1);
	} else if (first !== undefined && /^-\d+$/u.test(first.text)) {
		lines = wholeNumber(first.text.slice(1), first, "head -N needs a count");
		rest = words.slice(1);
	}
	const file = rest[0];
	if (rest.length > 1) {
		fail("head takes one file in this subset", position(rest[1] ?? file ?? stage.command), "read each file as its own command");
	}
	return { lines, file: file ?? null };
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planCat(stage, place) {
	const flag = stage.args.find((word) => word.text.startsWith("-"));
	if (flag !== undefined) { fail(`cat ${flag.text} is not in the subset`, position(flag), "only cat FILE is accepted"); }
	const file = stage.args[0];
	if (file === undefined) { fail("cat without a file reads stdin", position(stage.command), "name one file"); }
	if (stage.args.length > 1) {
		fail("cat takes exactly one file in this subset", position(stage.args[1] ?? file), "read each file as its own command");
	}
	return readCall(stage, file, { offset: 1, limit: null }, place);
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planHead(stage, place) {
	const head = headForm(stage);
	if (head.file === null) { fail("head without a file reads stdin", position(stage.command), "name a file, or pipe into head"); }
	return readCall(stage, head.file, { offset: 1, limit: head.lines }, place);
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planTail(stage, place) {
	const words = stage.args;
	const first = words[0];
	if (first === undefined) { fail("tail needs a form", position(stage.command), "only tail -n +N FILE is accepted"); }
	if (first.text === "-f" || first.text === "-F") {
		fail("follow mode is a timer, and this subset has none", position(first), "drop -f");
	}
	if (first.text === "-n") {
		const value = words[1];
		const file = words[2];
		if (value === undefined || !/^\+\d+$/u.test(value.text)) {
			fail("only tail -n +N FILE is accepted", position(first), "the last N lines need the file's length, which no tool call returns");
		}
		if (file === undefined) { fail("tail without a file reads stdin", position(stage.command), "name a file"); }
		if (words.length > 3) { fail("tail takes one file in this subset", position(words[3] ?? file), "read each file as its own command"); }
		return readCall(stage, file, { offset: wholeNumber(value.text.slice(1), value, "tail -n +N needs a count"), limit: null }, place);
	}
	const attached = /^-n\+(\d+)$/u.exec(first.text);
	if (attached !== null) {
		const file = words[1];
		if (file === undefined) { fail("tail without a file reads stdin", position(stage.command), "name a file"); }
		if (words.length > 2) { fail("tail takes one file in this subset", position(words[2] ?? file), "read each file as its own command"); }
		return readCall(stage, file, { offset: wholeNumber(attached[1] ?? "", first, "tail -n +N needs a count"), limit: null }, place);
	}
	fail(
		`tail ${first.text} is not in the subset`,
		position(first),
		"only tail -n +N FILE maps; the LAST N lines need the file's length (d156's finding)",
	);
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planSed(stage, place) {
	const words = stage.args;
	let index = 0;
	if (words[index]?.text !== "-n") {
		fail("sed without -n prints or edits, and only a quiet line window is in the subset", position(stage.command), "write sed -n A,Bp FILE");
	}
	index += 1;
	if (words[index]?.text === "-e") { index += 1; }
	const script = words[index];
	if (script === undefined) { fail("sed needs a script", position(stage.command), "write sed -n A,Bp FILE"); }
	index += 1;
	const file = words[index];
	index += 1;
	if (words.length > index) { fail("sed takes one file in this subset", position(words[index] ?? script), "read each file as its own command"); }
	if (file === undefined) { fail("sed without a file reads stdin", position(stage.command), "name a file"); }
	const toEnd = /^(\d+),\$p$/u.exec(script.text);
	if (toEnd !== null) {
		return readCall(stage, file, { offset: wholeNumber(toEnd[1] ?? "", script, "the window needs a line number"), limit: null }, place);
	}
	const window = /^(\d+)(?:,(\d+))?p$/u.exec(script.text);
	if (window === null) {
		fail(`sed -n ${JSON.stringify(script.text)} is not a line window`, position(script), "only A,Bp, A,$p and Np map to a read");
	}
	const start = wholeNumber(window[1] ?? "", script, "the window needs a line number");
	const end = window[2] === undefined ? start : wholeNumber(window[2], script, "the window needs a line number");
	if (end < start) { fail("the window ends before it starts", position(script), "write A,Bp with A <= B"); }
	return readCall(stage, file, { offset: start, limit: end - start + 1 }, place);
}

/**
 * Rewrites a GNU grep BRE pattern into the tool's Rust-regex spelling, or
 * refuses. The two dialects agree on metacharacters and on backslash-escaped
 * metacharacters; they differ on the escaped BRE operators (\| \+ \? \( \)), 
 * which Rust reads as a literal and grep as an operator, so those are unescaped
 * here. An escape of anything else (\b, \w, \d, a brace interval) means
 * whatever each engine decides, and is refused rather than guessed.
 * @param {string} text
 * @param {Word} at
 * @returns {string}
 */
function translatePattern(text, at) {
	let out = "";
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (char === undefined) { break; }
		if (char !== "\\") { out += char; continue; }
		const next = text[index + 1];
		if (next === undefined) { fail("the pattern ends in a backslash", position(at), "drop it, or add -F"); }
		if (BRE_OPERATORS.includes(next)) { out += next; index += 1; continue; }
		if (SHARED_ESCAPES.includes(next)) { out += char + next; index += 1; continue; }
		fail(
			`the escape \\${next} means one thing to grep and another to the tool's regex engine`,
			position(at),
			"add -F for a literal search, or run bash and let the operator approve it",
		);
	}
	return out;
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planGrep(stage, place) {
	const words = stage.args;
	/** @type {Word[]} */
	const positionals = [];
	let ignoreCase = false;
	let literal = false;
	let recursive = false;
	/** @type {number | null} */
	let contextLines = null;
	/** @type {string | null} */
	let glob = null;
	let index = 0;
	while (index < words.length) {
		const word = words[index];
		if (word === undefined) { break; }
		if (!word.text.startsWith("-") || word.text === "-") {
			positionals.push(word);
			index += 1;
			continue;
		}
		if (word.text === "--") { fail("-- is not in the subset", position(word), "put a pattern that starts with - behind -F, or run bash"); }
		if (word.text.startsWith("--")) {
			const equals = word.text.indexOf("=");
			const name = equals === -1 ? word.text : word.text.slice(0, equals);
			const inline = equals === -1 ? null : word.text.slice(equals + 1);
			if (name !== "--include") { fail(`grep ${name} is not in the subset`, position(word), "the accepted long flag is --include=GLOB"); }
			let value = inline;
			if (value === null) {
				value = words[index + 1]?.text ?? null;
				index += 1;
			}
			if (value === null) { fail("--include needs a glob", position(word), "write --include='*.mjs'"); }
			if (glob !== null) { fail("one --include glob is all the tool takes", position(word), "drop the second one"); }
			glob = value;
			index += 1;
			continue;
		}
		const cluster = word.text.slice(1);
		let letter = 0;
		while (letter < cluster.length) {
			const flag = cluster[letter];
			if (flag === undefined) { break; }
			if (flag === "n") { letter += 1; continue; }
			if (flag === "i") { ignoreCase = true; letter += 1; continue; }
			if (flag === "F") { literal = true; letter += 1; continue; }
			if (flag === "r" || flag === "R") { recursive = true; letter += 1; continue; }
			if (flag === "m") {
				fail("-m is not in the subset: grep counts matches per file and the grep tool's limit counts the whole search", position(word), "drop -m; the tool already stops at 100 matches");
			}
			if (flag === "C") {
				const attached = cluster.slice(letter + 1);
				let valueText = attached;
				if (valueText === "") {
					valueText = words[index + 1]?.text ?? "";
					index += 1;
				}
				contextLines = wholeNumber(valueText, word, "-C needs a count");
				letter = cluster.length;
				continue;
			}
			if (flag === "A" || flag === "B") {
				fail(`-${flag} is not in the subset: the grep tool shows context symmetrically`, position(word), "use -C N for before and after");
			}
			fail(`grep -${flag} is not in the subset`, position(word), "the accepted flags are -n -i -F -r -R -C N -m N --include=GLOB");
		}
		index += 1;
	}
	const pattern = positionals[0];
	if (pattern === undefined) { fail("grep needs a pattern", position(stage.command), "write grep PATTERN PATH"); }
	if (positionals.length > 2) {
		fail("more than one search path is not in the subset", position(positionals[2] ?? pattern), "the tool searches one path: name a directory or one file");
	}
	const searchPath = positionals[1];
	if (searchPath === undefined && !recursive) {
		fail("grep without a path reads stdin", position(stage.command), "name a file, or add -r to search the current directory");
	}
	const path = resolve(place.cwd, searchPath?.text ?? ".");
	warnOutside(path, place);
	/** @type {ToolArgs} */
	const args = { pattern: literal ? pattern.text : translatePattern(pattern.text, pattern), path };
	if (ignoreCase) { args.ignoreCase = true; }
	if (literal) { args.literal = true; }
	if (glob !== null) { args.glob = glob; }
	if (contextLines !== null) { args.context = contextLines; }
	return { kind: "call", tool: "grep", args, headLines: null, source: stageSource(stage) };
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planLs(stage, place) {
	const words = stage.args;
	let index = 0;
	while (index < words.length) {
		const word = words[index];
		if (word === undefined || !word.text.startsWith("-")) { break; }
		if (word.text === "-a" || word.text === "-1") { index += 1; continue; }
		if (word.text === "-l" || word.text === "-la" || word.text === "-al" || word.text === "-lh") {
			fail("ls -l prints a long format the ls tool does not", position(word), "use ls, then read the file you care about");
		}
		if (word.text === "-R") { fail("ls -R is the find tool's job", position(word), "write find PATH -name GLOB"); }
		fail(`ls ${word.text} is not in the subset`, position(word), "the accepted flags are -a and -1");
	}
	const path = resolve(place.cwd, words[index]?.text ?? ".");
	if (words.length > index + 1) {
		fail("ls takes one path in this subset", position(words[index + 1] ?? stage.command), "list each path as its own command");
	}
	warnOutside(path, place);
	return { kind: "call", tool: "ls", args: { path }, headLines: null, source: stageSource(stage) };
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planFind(stage, place) {
	const words = stage.args;
	const root = words[0];
	if (root === undefined) { fail("find needs a path", position(stage.command), "write find PATH -name GLOB"); }
	if (root.text.startsWith("-")) { fail("find needs a path before its predicates", position(root), "write find PATH -name GLOB"); }
	/** @type {Word | null} */
	let name = null;
	/** @type {Word | null} */
	let type = null;
	let index = 1;
	while (index < words.length) {
		const flag = words[index];
		if (flag === undefined) { break; }
		if (flag.text === "-name" || flag.text === "-type") {
			const value = words[index + 1];
			if (value === undefined) { fail(`${flag.text} needs a value`, position(flag), "write -name '*.mjs'"); }
			if (flag.text === "-name") {
				if (name !== null) { fail("one -name is all the find tool takes", position(flag), "drop the second one"); }
				name = value;
			} else {
				if (type !== null) { fail("one -type is enough", position(flag), "drop the second one"); }
				type = value;
			}
			index += 2;
			continue;
		}
		if (flag.text === "-maxdepth") {
			fail("-maxdepth has no mapping: the find tool walks the whole tree", position(flag), "drop it, or run bash for the depth-bounded listing");
		}
		fail(`find ${flag.text} is not in the subset`, position(flag), "the accepted predicates are -name GLOB and -type f");
	}
	if (name === null) { fail("find without -name is not in the subset", position(stage.command), "write find PATH -name GLOB"); }
	if (name.text.includes("/")) {
		fail("find -name never matches a /, so this pattern finds nothing", position(name), "use a basename glob, or run bash");
	}
	if (type !== null && type.text !== "f") { fail("only -type f maps: the find tool returns files", position(type), "drop -type, or run bash for directories"); }
	const path = resolve(place.cwd, root.text);
	warnOutside(path, place);
	return { kind: "call", tool: "find", args: { pattern: name.text, path }, headLines: null, source: stageSource(stage) };
}

/**
 * @param {Stage} stage
 * @param {Place} place
 * @returns {PlanCall}
 */
function planStage(stage, place) {
	const name = stage.command.text;
	if (SUBSET.commands[name] === undefined) {
		const reason = SUBSET.refusedCommands[name] ?? `${name} is not in the subset`;
		fail(reason, position(stage.command), "use the harness tool directly, or call bash and let the operator approve it");
	}
	switch (name) {
		case "cat": { return planCat(stage, place); }
		case "head": { return planHead(stage, place); }
		case "tail": { return planTail(stage, place); }
		case "sed": { return planSed(stage, place); }
		case "grep": { return planGrep(stage, place); }
		case "ls": { return planLs(stage, place); }
		case "find": { return planFind(stage, place); }
		default: { fail(`${name} has a table row and no planner branch`, position(stage.command), "this is a tersh bug: the suite pins the two together"); }
	}
}

/**
 * The trailing stage of a pipeline: only head, and it takes no file. For a read
 * the head folds into the window (a window and its first N lines intersect);
 * for a search it truncates the rendered output, which is exactly what head
 * does to a stream.
 * @param {Stage} stage
 * @returns {{ lines: number, file: Word | null }}
 */
function planPipeTail(stage) {
	if (stage.command.text !== "head") {
		fail(
			`${stage.command.text} after a pipe is not in the subset`,
			position(stage.command),
			"only a trailing | head -N is accepted; split the rest into separate commands",
		);
	}
	const head = headForm(stage);
	if (head.file !== null) {
		fail("head after a pipe takes no file", position(head.file), "the stage reads the previous stage's output");
	}
	return head;
}

/**
 * @param {Program} program
 * @param {{ cwd: string, workdir: string }} context
 * @returns {Translation}
 */
function plan(program, context) {
	/** @type {PlanStatement[]} */
	const statements = [];
	/** @type {Place} */
	const place = { cwd: context.cwd, workdir: context.workdir, warnings: [] };
	for (const statement of program.statements) {
		if (statement.kind === "cd") {
			const target = resolve(place.cwd, statement.path.text);
			const outside = !within(place.workdir, target);
			if (outside) { place.warnings.push(`cd leaves the session workdir: ${target}`); }
			statements.push({ kind: "cd", path: target, outside });
			place.cwd = target;
			continue;
		}
		const stages = statement.stages;
		const first = stages[0];
		if (first === undefined) { fail("an empty statement", null, "write a command"); }
		if (stages.length === 1) {
			statements.push(planStage(first, place));
			continue;
		}
		if (stages.length > 2) {
			fail("a pipeline of more than two stages is not in the subset", position(first.command), "the tools take a file, not a stream; split it into separate commands");
		}
		const tailStage = stages[1];
		if (tailStage === undefined) { fail("an empty pipeline stage", position(first.command), "write a command"); }
		const head = planPipeTail(tailStage);
		const planned = planStage(first, place);
		if (planned.tool === "read") {
			const limit = typeof planned.args.limit === "number" ? planned.args.limit : null;
			planned.args.limit = limit === null ? head.lines : Math.min(limit, head.lines);
			statements.push(planned);
			continue;
		}
		statements.push({ ...planned, headLines: head.lines });
	}
	return { kind: "plan", statements, warnings: [...new Set(place.warnings)] };
}

/**
 * The whole surface: parse the subset, then map every statement to a tool call.
 * A refusal is a value (never a throw), because the caller's next move is to
 * hand the sentence back to bash with the operator's approval (docs/d251).
 * @param {string} source
 * @param {{ cwd?: string, workdir?: string }} [options]
 * @returns {TranslationResult}
 */
export function translate(source, options = {}) {
	if (source.trim() === "") {
		return { kind: "refused", reason: "the source is empty", at: null, hint: "write a command" };
	}
	const cwd = resolve(options.cwd ?? process.cwd());
	const workdir = resolve(options.workdir ?? cwd);
	try {
		return plan(parse(lex(source)), { cwd, workdir });
	} catch (error) {
		if (error instanceof RefusalError) {
			return { kind: "refused", reason: error.reason, at: error.at, hint: error.hint };
		}
		throw error;
	}
}

/**
 * @param {string} text
 * @param {number} count
 * @returns {string}
 */
function firstLines(text, count) {
	const lines = text.split("\n");
	if (lines.at(-1) === "") { lines.pop(); }
	return lines.slice(0, count).join("\n");
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Runs a translation through an injected tool caller. The caller is the seam
 * that lets the same plan run against pi's ctx.executeTool and against the
 * reference tools in the test suite; nothing here touches the filesystem.
 * @param {PlanStatement[]} statements
 * @param {(name: string, args: ToolArgs) => Promise<string>} callTool
 * @param {string[]} [warnings]
 * @returns {Promise<{ kind: "ok", text: string } | { kind: "failed", text: string }>}
 */
export async function runPlan(statements, callTool, warnings = []) {
	/** @type {string[]} */
	const parts = warnings.map((warning) => `tersh: warning: ${warning}`);
	for (const statement of statements) {
		if (statement.kind === "cd") { continue; }
		let text;
		try {
			text = await callTool(statement.tool, statement.args);
		} catch (error) {
			return { kind: "failed", text: [...parts, `tersh: ${statement.source}: ${errorText(error)}`].join("\n") };
		}
		parts.push(statement.headLines === null ? text : firstLines(text, statement.headLines));
	}
	return { kind: "ok", text: parts.join("\n") };
}

/**
 * @returns {never}
 */
function usage() {
	process.stderr.write("tersh: usage: tersh.mjs [--cwd DIR] [--workdir DIR] '<bash source>'\n");
	process.exit(64);
}

function main() {
	const argv = process.argv.slice(2);
	let cwd = process.cwd();
	/** @type {string | null} */
	let workdir = null;
	/** @type {string[]} */
	const source = [];
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--cwd") {
			const value = argv[index + 1];
			cwd = value ?? usage();
			index += 1;
			continue;
		}
		if (arg === "--workdir") {
			const value = argv[index + 1];
			workdir = value ?? usage();
			index += 1;
			continue;
		}
		if (arg !== undefined) { source.push(arg); }
	}
	if (source.length === 0) { usage(); }
	const result = translate(source.join(" "), workdir === null ? { cwd } : { cwd, workdir });
	process.stdout.write(`${JSON.stringify(result, null, "\t")}\n`);
	process.exitCode = result.kind === "refused" ? 1 : 0;
}

// The tests import the translator, so the CLI runs only when this file is the
// entry point (the codemode2/enumerate.mjs pattern).
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
	main();
}
