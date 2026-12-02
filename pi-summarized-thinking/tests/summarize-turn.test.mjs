/**
 * @fileoverview summarize-turn.test.mjs — the core's contract over fixture
 * entries: which turn is picked, what the prompt carries, and when no card is
 * written at all.
 *
 * Nothing here imports pi and nothing calls a model: `options.complete` is a
 * stub that records its prompt, which is the whole point of TODO.md §1 — the
 * core's rules are testable without the extension runtime, and the sidecar
 * (§5) can reuse them.
 *
 * Run: node --test   (from this folder — discovers tests/*.test.mjs)
 */
import assert from "node:assert/strict";
import test from "node:test";

const { REASONING_SUMMARY_CUSTOM_TYPE, summarizeTurn } = await import(
	"../summarize-turn.mjs"
);

/**
 * A user message entry — the boundary a turn is cut at.
 * @param {string} id
 * @param {string} text
 */
function user(id, text) {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content: text },
	};
}

/**
 * An assistant entry from its content blocks.
 * @param {string} id
 * @param {object[]} blocks
 * @param {"stop" | "aborted" | "error"} [stopReason] how the message ended; a
 *   turn cut short is still a turn the summarizer sees
 */
function assistant(id, blocks, stopReason = "stop") {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "assistant", content: blocks, stopReason },
	};
}

/**
 * A tool-result entry, matched to its call by id.
 * @param {{id: string, callId: string, toolName: string, text: string, isError?: boolean}} fields
 */
function toolResult({ id, callId, toolName, text, isError = false }) {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName,
			content: [{ type: "text", text }],
			isError,
		},
	};
}

/** @param {string} text */
const thinking = (text) => ({ type: "thinking", thinking: text });
/** @param {string} id @param {string} name @param {Record<string, unknown>} args */
const call = (id, name, args) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
/** @param {string} text */
const answer = (text) => ({ type: "text", text });

/**
 * A reasoning-summary entry as `index.mjs` will persist it, used to prove the
 * write-once scan and to feed the rolling context.
 * @param {string} id
 * @param {string[]} coveredEntryIds
 * @param {string} [text]
 */
function summaryEntry(id, coveredEntryIds, text = "an earlier card") {
	return {
		type: "custom",
		id,
		customType: REASONING_SUMMARY_CUSTOM_TYPE,
		data: {
			turnId: "turn-1",
			coveredEntryIds,
			summary: text,
			model: "synthetic/syn:small:text",
		},
	};
}

/**
 * A `complete` stub that records every prompt and answers `reply`.
 * @param {string} reply
 */
function recorder(reply = "It read two files, then said what it found.") {
	/** @type {string[]} */
	const prompts = [];
	/** @type {string[][]} */
	const argumentCounts = [];
	/** @type {(...args: unknown[]) => Promise<string>} */
	const complete = async (...args) => {
		prompts.push(String(args[0]));
		argumentCounts.push(args.slice(1).map(String));
		return reply;
	};
	return { prompts, argumentCounts, complete };
}

const THREE_CALLS = [
	user("u1", "why does the lint gate fail on the new folder?"),
	assistant("a1", [
		thinking(
			"The gate names oxfmt, so I start with the formatter's config rather than the code.",
		),
		call("c1", "read", { path: "pi-summarized-thinking/README.md" }),
	]),
	toolResult({
		id: "r1",
		callId: "c1",
		toolName: "read",
		text: "line one\nline two",
	}),
	assistant("a2", [
		thinking(
			"The README has no frontmatter id, so the spec gate looks elsewhere.",
		),
		call("c2", "grep", { pattern: "customType" }),
	]),
	toolResult({
		id: "r2",
		callId: "c2",
		toolName: "grep",
		text: "README.md:12: customType",
	}),
	assistant("a3", [
		thinking("Two candidates, and the entry type settles it."),
		call("c3", "bash", { command: "./node-run.sh docs/spec-check.mjs" }),
	]),
	toolResult({
		id: "r3",
		callId: "c3",
		toolName: "bash",
		text: "spec graph: clean",
	}),
	assistant("a4", [answer("The gate was stale, not the folder.")]),
];

test("the three-call turn: one card, every entry covered, the prompt carries the material", async () => {
	const fake = recorder();
	const card = await summarizeTurn(THREE_CALLS, {
		complete: fake.complete,
		model: "synthetic/syn:small:text",
	});

	assert.ok(card, "a completed turn with material earns a card");
	assert.equal(card.summary, "It read two files, then said what it found.");
	assert.equal(card.model, "synthetic/syn:small:text");
	assert.deepEqual(card.coveredEntryIds, [
		"u1",
		"a1",
		"r1",
		"a2",
		"r2",
		"a3",
		"r3",
		"a4",
	]);
	assert.equal(fake.prompts.length, 1, "one call per turn");
	assert.deepEqual(
		fake.argumentCounts[0],
		[],
		"the prompt is the whole request: a token budget here would be a bound asked of the provider, never one this side checks",
	);

	const prompt = fake.prompts[0] ?? "";
	assert.match(
		prompt,
		/why does the lint gate fail on the new folder\?/,
		"the request grounds the summary",
	);
	assert.match(
		prompt,
		/The gate names oxfmt/,
		"the reasoning is in the prompt",
	);
	assert.match(
		prompt,
		/- read\(pi-summarized-thinking\/README\.md\) → ok: line one/,
	);
	assert.match(prompt, /- grep\(customType\) → ok: README\.md:12: customType/);
	assert.match(
		prompt,
		/- bash\(\.\/node-run\.sh docs\/spec-check\.mjs\) → ok: spec graph: clean/,
	);
	assert.doesNotMatch(
		prompt,
		/The gate was stale, not the folder\./,
		"the answer text is left out — the reader already has it",
	);
});

test("a turn that never thought still earns a card, from the ledger", async () => {
	const entries = [
		user("u1", "run the tests"),
		assistant("a1", [call("c1", "bash", { command: "./test.sh" })]),
		toolResult({
			id: "r1",
			callId: "c1",
			toolName: "bash",
			text: "unit tests: 412 pass",
		}),
		assistant("a2", [answer("All green.")]),
	];
	const fake = recorder("It ran the suite, and it passed.");
	const card = await summarizeTurn(entries, {
		complete: fake.complete,
		model: "m",
		minChars: 0,
	});

	assert.ok(card);
	assert.match(
		fake.prompts[0] ?? "",
		/<reasoning>\n\n<\/reasoning>/,
		"the reasoning section is present and empty",
	);
	assert.match(
		fake.prompts[0] ?? "",
		/- bash\(\.\/test\.sh\) → ok: unit tests: 412 pass/,
	);
});

test("a turn the user cut short still earns a card for what it generated", async () => {
	// The reversal the design settled on: an abort says nothing about whether
	// reasoning was produced, and the reasoning is the part the reader wanted
	// abridged. The floor is what decides, so an abort over real work summarizes
	// like any other turn.
	const aborted = [
		user("u1", "find why the gate fails"),
		assistant(
			"a1",
			[
				thinking(
					"Two candidate causes: a stale generated artifact, or a rule the new folder trips. The lint output names biome, so I start from the artifact and check whether it is the one the generator would write today.",
				),
				call("c1", "bash", { command: "./lint.sh" }),
			],
			"aborted",
		),
		toolResult({
			id: "r1",
			callId: "c1",
			toolName: "bash",
			text: "biome: 3 errors in coding-agent/generate.mjs",
		}),
	];
	const fake = recorder();
	const card = await summarizeTurn(aborted, { complete: fake.complete, model: "m" });

	assert.ok(card, "an abort is not a reason to drop the reasoning it produced");
	assert.deepEqual(card.coveredEntryIds, ["u1", "a1", "r1"]);
	assert.match(fake.prompts[0] ?? "", /Two candidate causes/);
});

test("an aborted turn that generated nothing earns no card", async () => {
	// The other half of the reversal: dropping the outcome gate must not turn a
	// cut-short-to-nothing turn into a card. The floor, not the outcome, decides.
	const aborted = [user("u1", "hi"), assistant("a1", [], "aborted")];
	const fake = recorder();
	assert.equal(
		await summarizeTurn(aborted, { complete: fake.complete, model: "m" }),
		null,
	);
	assert.equal(fake.prompts.length, 0);
});

test("a turn already covered by a summary is a no-op (write-once)", async () => {
	const entries = [
		...THREE_CALLS,
		summaryEntry("s1", ["u1", "a1", "r1", "a2", "r2", "a3", "r3", "a4"]),
	];
	const fake = recorder();
	const card = await summarizeTurn(entries, {
		complete: fake.complete,
		model: "m",
	});

	assert.equal(card, null, "a reload, a retry or a toggle never regenerates");
	assert.equal(fake.prompts.length, 0);
});

test("a summary that covered only part of the turn still blocks a second card", async () => {
	const entries = [...THREE_CALLS, summaryEntry("s1", ["a2"])];
	const fake = recorder();
	assert.equal(
		await summarizeTurn(entries, { complete: fake.complete, model: "m" }),
		null,
	);
	assert.equal(fake.prompts.length, 0);
});

test("a turn below the floor earns no card", async () => {
	const fake = recorder();
	const card = await summarizeTurn(
		[user("u1", "hi"), assistant("a1", [answer("Hello.")])],
		{
			complete: fake.complete,
			model: "m",
		},
	);
	assert.equal(card, null, "a trivial turn is already its own summary");
	assert.equal(fake.prompts.length, 0);
});

test("a branch with no user message earns no card", async () => {
	const fake = recorder();
	assert.equal(
		await summarizeTurn([], { complete: fake.complete, model: "m" }),
		null,
	);
	assert.equal(
		await summarizeTurn([assistant("a1", [answer("orphan")])], {
			complete: fake.complete,
			model: "m",
		}),
		null,
	);
	assert.equal(fake.prompts.length, 0);
});

test("the grounding snippet is cut at groundingChars, and the ledger at toolResultChars", async () => {
	const longRequest = "x".repeat(50);
	const entries = [
		user("u1", longRequest),
		assistant("a1", [call("c1", "bash", { command: "y".repeat(50) })]),
		toolResult({
			id: "r1",
			callId: "c1",
			toolName: "bash",
			text: "z".repeat(50),
		}),
	];
	const fake = recorder();
	await summarizeTurn(entries, {
		complete: fake.complete,
		model: "m",
		groundingChars: 10,
		toolResultChars: 10,
		minChars: 0,
	});

	const prompt = fake.prompts[0] ?? "";
	assert.match(
		prompt,
		/<request>\nxxxxxxxxxx…\n<\/request>/,
		"the request is cut, not silently shortened",
	);
	assert.match(prompt, /→ ok: z{10}…/, "the result is cut");
});

test("a failed tool result is marked, and an unknown argument set falls back to its JSON", async () => {
	const entries = [
		user("u1", "check the store"),
		assistant("a1", [call("c1", "store_probe", { shard: "s3", depth: 2 })]),
		toolResult({
			id: "r1",
			callId: "c1",
			toolName: "store_probe",
			text: "connection refused",
			isError: true,
		}),
	];
	const fake = recorder();
	await summarizeTurn(entries, {
		complete: fake.complete,
		model: "m",
		minChars: 0,
	});
	assert.match(
		fake.prompts[0] ?? "",
		/- store_probe\(\{"shard":"s3","depth":2\}\) → error: connection refused/,
	);
});

test("an empty answer is no card rather than an empty one", async () => {
	const fake = recorder("   ");
	assert.equal(
		await summarizeTurn(THREE_CALLS, { complete: fake.complete, model: "m" }),
		null,
	);
	assert.equal(
		fake.prompts.length,
		1,
		"the call was made; its answer was unusable",
	);
});

/**
 * The branch with earlier turns already summarized: two prior cards, then the
 * three-call turn, so the rolling context has something to read.
 */
const WITH_EARLIER = [
	user("u0", "which store holds the cold tier?"),
	assistant("a0", [
		thinking("Two records disagree, so I check the archive index."),
	]),
	summaryEntry(
		"s1",
		["u0", "a0"],
		"It settled the split: d203 owns the local cold tier.",
	),
	summaryEntry("s2", ["u1x"], "It then wrote the tier's acceptance criteria."),
	...THREE_CALLS,
];

test("earlier cards reach the prompt, oldest first, framed as context", async () => {
	const fake = recorder();
	const card = await summarizeTurn(WITH_EARLIER, {
		complete: fake.complete,
		model: "m",
	});
	assert.ok(card);

	const prompt = fake.prompts[0] ?? "";
	assert.match(prompt, /<earlier>/, "the cards are labelled as earlier turns");
	assert.match(
		prompt,
		/do not summarize them again/,
		"the frame says they are context, not material",
	);
	const first = prompt.indexOf("d203 owns the local cold tier");
	const second = prompt.indexOf("wrote the tier's acceptance criteria");
	assert.ok(
		first > 0 && second > first,
		"oldest first, so the thread reads forwards",
	);
	assert.ok(
		first < prompt.indexOf("<request>"),
		"the cards precede the turn they place",
	);
	assert.match(
		prompt,
		/The gate names oxfmt/,
		"the current turn is still there",
	);
});

test("only the most recent contextCards cards reach the prompt", async () => {
	const cards = [1, 2, 3, 4, 5].map((n) =>
		summaryEntry(`s${n}`, [`x${n}`], `Card number ${n} of the session.`),
	);
	const fake = recorder();
	await summarizeTurn([...cards, ...THREE_CALLS], {
		complete: fake.complete,
		model: "m",
	});

	assert.match(fake.prompts[0] ?? "", /Card number 3 of the session/);
	assert.match(fake.prompts[0] ?? "", /Card number 5 of the session/);
	assert.doesNotMatch(
		fake.prompts[0] ?? "",
		/Card number 1 of the session/,
		"the oldest cards fall off first",
	);
});

test("cards the caller supplies join the branch's own, which is how the sidecar gets a context", async () => {
	const fake = recorder();
	await summarizeTurn(THREE_CALLS, {
		complete: fake.complete,
		model: "m",
		context: ["It published the store's first half yesterday."],
	});

	// The sidecar writes a file, not session entries, so its earlier cards are
	// nowhere on the branch it passes in — hence an explicit input.
	assert.match(
		fake.prompts[0] ?? "",
		/It published the store's first half yesterday\./,
	);
});

test("contextChars below the readable floor buys no context rather than a fragment", async () => {
	const narrow = recorder();
	await summarizeTurn(WITH_EARLIER, {
		complete: narrow.complete,
		model: "m",
		contextChars: 30,
	});
	assert.doesNotMatch(
		narrow.prompts[0] ?? "",
		/<earlier>/,
		"a card clipped to a fragment is dropped, not shown",
	);

	const roomy = recorder();
	await summarizeTurn(WITH_EARLIER, {
		complete: roomy.complete,
		model: "m",
		contextChars: 80,
	});
	assert.match(
		roomy.prompts[0] ?? "",
		/<earlier>/,
		"just above the floor, the newest card is still worth its tokens",
	);
});

test("contextCards: 0 turns the rolling context off", async () => {
	const fake = recorder();
	await summarizeTurn(WITH_EARLIER, {
		complete: fake.complete,
		model: "m",
		contextCards: 0,
	});
	assert.doesNotMatch(
		fake.prompts[0] ?? "",
		/<earlier>/,
		"the caller can buy back the tokens",
	);
});

test("the context budget keeps the newest card and drops what no longer reads", async () => {
	const cards = ["A", "B", "C"].map((letter) =>
		summaryEntry(`s${letter}`, [`x${letter}`], `${letter}: ${"z".repeat(60)}`),
	);
	const fake = recorder();
	await summarizeTurn([...cards, ...THREE_CALLS], {
		complete: fake.complete,
		model: "m",
		contextChars: 70,
	});

	const prompt = fake.prompts[0] ?? "";
	assert.match(prompt, /C: z{60}/, "the newest card survives the whole budget");
	assert.doesNotMatch(prompt, /A: /, "the oldest card is the first to go");
});

test("a card no shorter than the material it stands in for earns nothing", async () => {
	const material = 300;
	const turn = [user("u1", "why?"), assistant("a1", [thinking("t".repeat(material))])];

	const sameLength = recorder("s".repeat(material));
	assert.equal(
		await summarizeTurn(turn, { complete: sameLength.complete, model: "m" }),
		null,
		"equal length is no abridgement: the card would be a detour to text already in the transcript",
	);

	const oneLonger = recorder("s".repeat(material + 1));
	assert.equal(
		await summarizeTurn(turn, { complete: oneLonger.complete, model: "m" }),
		null,
	);

	const oneShorter = recorder("s".repeat(material - 1));
	assert.ok(
		await summarizeTurn(turn, { complete: oneShorter.complete, model: "m" }),
		"one character shorter is still an abridgement",
	);
});

test("the guard measures the ledger too, so a tool-heavy turn is not judged by its thinking alone", async () => {
	const ledgerOnly = [
		user("u1", "check the gate"),
		assistant("a1", [call("c1", "bash", { command: "./lint.sh" })]),
		toolResult({ id: "r1", callId: "c1", toolName: "bash", text: "l".repeat(400) }),
	];
	// material = the clipped tool line (400 chars incl. its subject) + nothing of
	// thinking, so a 300-char card is still shorter than what it replaces.
	const fake = recorder("s".repeat(300));
	assert.ok(
		await summarizeTurn(ledgerOnly, { complete: fake.complete, model: "m" }),
		"the ledger is part of the material the guard compares against",
	);
});
