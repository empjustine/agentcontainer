/**
 * @fileoverview summarize-turn.mjs — the extension's dependency-free core: the
 * session's last turn in, the prompt that describes it and the summary that
 * comes back out.
 *
 * WHY this file imports nothing: `TODO.md` §1 and §5 both hang off it. The
 * in-chat entry (`index.mjs`) and the sidecar/backfill CLI are two deliveries
 * over this one core, and the sidecar must run without pi's extension runtime —
 * a model call is data here (`options.complete` is supplied by the caller), so
 * the tests exercise the whole file with fixtures and no provider.
 *
 * WHY it reads session ENTRIES rather than the `turn_end` event: an event only
 * exists while a turn is live, and the backfill has sessions on disk. The event
 * carries the turn's outcome, and this file ignores it on purpose: the reasoning
 * a turn generated is worth abridging whether the turn was answered or cut
 * short, and the floor below already answers "was anything generated at all".
 *
 * The rules this file implements are `../docs/d125-summarized-thinking-decisions.md`'s
 * and `AGENTS.md`': one call per turn that generated something, write-once by
 * `coveredEntryIds`, nothing enters the model context. What is deliberately
 * absent is the model call, the model chain, and the entry append — the
 * extension owns those (`README.md` → "How it works").
 */

/**
 * The `customType` a summary is persisted under. It is the join key between the
 * writer, the renderer and the write-once scan, so it is exported rather than
 * spelled in three places.
 */
export const REASONING_SUMMARY_CUSTOM_TYPE = "reasoning-summary";

/**
 * The builtin configuration (`README.md` → "Configuration"), as data: env and
 * `.pi/summarized-reasoning.json` override these, and the precedence lives with
 * the caller, not here.
 *
 * `groundingChars` bounds the request snippet the summary is grounded by,
 * `minChars` is the floor below which a turn is already its own summary (a
 * trivial turn earns no card), and `toolResultChars` bounds one ledger line.
 *
 * WHY there is no token budget here: nothing in this repository can count a
 * token. pi-ai ships no tokenizer, and its `maxTokens` is a request field a
 * provider's own tokenizer enforces, so a number here would be a bound we ask
 * for and cannot check. The output is bounded by the prompt ("three short
 * paragraphs at most") and by the anti-expansion guard in `summarizeTurn`,
 * which compares two strings this file holds — characters, the one length that
 * is exact on both sides.
 *
 * `contextCards` and `contextChars` bound the rolling context: the cards
 * earlier turns already wrote, how many of them and how many characters in
 * total. WHY a rolling view at all: a summary of turn 40 that cannot see turn
 * 3's decision can only describe its own work in isolation, and the person
 * reading a long transcript is exactly who needs the thread (docs/d125's open
 * decision, answered as "the last few cards"). WHY cards and not a second
 * digest: they are already on the branch and append-only, so this costs no new
 * store and mutates nothing.
 * Local rather than exported: the caller overrides these through its own
 * options, and a second copy of the numbers would be a second place they can
 * drift. `knip` is the check that keeps it that way until a consumer exists.
 * @type {{readonly groundingChars: number, readonly minChars: number, readonly toolResultChars: number, readonly contextCards: number, readonly contextChars: number}}
 */
const SUMMARY_DEFAULTS = Object.freeze({
	groundingChars: 1200,
	minChars: 200,
	toolResultChars: 400,
	contextCards: 3,
	contextChars: 1200,
});

/**
 * The smallest clipped card worth handing to a summarizer. WHY a floor rather
 * than a rounded budget: a card cut to a fragment teaches the call nothing while
 * still spending the tokens, so the rolling context stops short of the bound
 * instead of leaving a `…` beside the turn. It is named because
 * `README.md` → "Configuration" documents it as the one number that can make
 * `context_chars` buy less than it says.
 * @type {number}
 */
const MIN_CONTEXT_CARD_CHARS = 40;

/**
 * The shapes this file reads, declared here rather than imported from
 * `@earendil-works/pi-*`: the folder's test run has no pi in it (TODO.md §1),
 * and a copy unit carries the types it uses (docs/d113). They are the host's
 * persisted session shape as published in
 * `pi-coding-agent/dist/core/session-manager.d.ts` (`SessionEntry`) and
 * `pi-ai/dist/types.d.ts` (`AssistantMessage`, `ToolResultMessage`, `UserMessage`),
 * narrowed to the fields a summary is built from.
 *
 * @typedef {object} ThinkingContent
 * @property {"thinking"} type
 * @property {string} thinking
 *
 * @typedef {object} TextContent
 * @property {"text"} type
 * @property {string} text
 *
 * @typedef {object} ToolCall
 * @property {"toolCall"} type
 * @property {string} id
 * @property {string} name
 * @property {Record<string, unknown>} arguments
 *
 * @typedef {object} UserMessage
 * @property {"user"} role
 * @property {string | Array<{type: string, text?: string}>} content
 *
 * @typedef {object} AssistantMessage
 * @property {"assistant"} role
 * @property {Array<ThinkingContent | TextContent | ToolCall>} content
 *
 * @typedef {object} ToolResultMessage
 * @property {"toolResult"} role
 * @property {string} toolCallId
 * @property {string} toolName
 * @property {Array<TextContent | {type: string}>} content
 * @property {boolean} isError
 *
 * A session entry: every entry carries `id`, which is what `coveredEntryIds`
 * records.
 * @typedef {object} MessageEntry
 * @property {"message"} type
 * @property {string} id
 * @property {UserMessage | AssistantMessage | ToolResultMessage} message
 *
 * @typedef {object} CustomEntry
 * @property {"custom"} type
 * @property {string} id
 * @property {string} customType
 * @property {{coveredEntryIds?: string[], summary?: string} | undefined} [data]
 *
 * @typedef {MessageEntry | CustomEntry | {type: string, id: string}} SessionEntry
 */

/**
 * What the caller must supply. `complete` is the only impure edge: it receives
 * the finished prompt, and the caller owns the model, the key, the abort signal
 * and the timeout (`AGENTS.md` → "Cheap and bounded"). A rejection is the
 * caller's to log and swallow — a failed summary is a missing card, never a
 * failed turn — which is why this file never catches it.
 *
 * @typedef {object} SummarizeTurnOptions
 * @property {(prompt: string) => Promise<string>} complete
 * @property {string} model the resolved model id, recorded in the entry so a
 *   card says what produced it
 * @property {number} [groundingChars]
 * @property {number} [minChars]
 * @property {number} [toolResultChars]
 * @property {number} [contextCards] how many earlier cards the prompt carries;
 *   `0` turns the rolling context off
 * @property {number} [contextChars]
 * @property {string[]} [context] cards the caller already holds, oldest first,
 *   appended after the branch's own. WHY the caller can need this: the external
 *   backfill writes a sidecar file, not session entries, so its earlier cards
 *   are nowhere on the branch it passes in.
 * @property {string[]} [coveredEntryIds] ids already summarized by an earlier
 *   entry; supplied by the caller, which owns the session scan
 */

/**
 * One turn's material, gathered off the branch.
 * @typedef {object} Turn
 * @property {number} startIndex the index of the entry that opened the window —
 *   everything before it is an earlier turn, and that is where the rolling
 *   context is read from
 * @property {string[]} entryIds every entry id the turn covers, in order
 * @property {string} grounding the request text, truncated to `groundingChars`
 * @property {string} thinking each assistant message's thinking, in order
 * @property {string[]} ledger one line per tool call, matched with its result
 */

/**
 * The key an argument is named by, most specific first. A ledger line exists so
 * a reader can follow a turn without the transcript, and for the tools the fleet
 * runs the subject of a call is one of these (`read`'s `path`, `bash`'s
 * `command`, `grep`'s `pattern`). Nothing else is guessed: an argument set with
 * none of these keys is rendered as its JSON, which is honest and stays
 * deterministic.
 * @type {readonly string[]}
 */
const KEY_ARGUMENT_NAMES = Object.freeze([
	"path",
	"file_path",
	"command",
	"pattern",
	"query",
	"url",
	"task",
	"prompt",
]);

/**
 * Truncate to `limit` characters, marking the cut so a reader can tell a short
 * result from a clipped one.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncate(text, limit) {
	if (text.length <= limit) {
		return text;
	}
	return `${text.slice(0, limit).trimEnd()}…`;
}

/**
 * One message's text, whichever shape its content arrived in (a plain string,
 * or pi's content-block array; image blocks carry no text and are skipped).
 * @param {UserMessage["content"]} content
 * @returns {string}
 */
function messageText(content) {
	if (typeof content === "string") {
		return content;
	}
	return content
		.map((block) =>
			block.type === "text" && typeof block.text === "string" ? block.text : "",
		)
		.filter((text) => text !== "")
		.join("\n");
}

/**
 * The ledger line for one call: its name, the argument that names its subject,
 * and the start of the result.
 * @param {ToolCall} call
 * @param {ToolResultMessage | undefined} result
 * @param {number} resultChars
 * @returns {string}
 */
function ledgerLine(call, result, resultChars) {
	const key = KEY_ARGUMENT_NAMES.find(
		(name) => typeof call.arguments[name] === "string",
	);
	const subject =
		key === undefined
			? JSON.stringify(call.arguments)
			: String(call.arguments[key]);
	const answer =
		result === undefined
			? "(no result recorded)"
			: `${result.isError ? "error" : "ok"}: ${truncate(messageText(result.content), resultChars) || "(empty)"}`;
	return `- ${call.name}(${truncate(subject, 120)}) → ${answer}`;
}

/**
 * The message an entry carries, or undefined for the entry kinds that carry none.
 * pi's `SessionEntry` union narrows on its literal `type`; this file's copy of it
 * keeps a catch-all member so a host entry kind added later does not break the
 * type check, which costs the narrowing one documented cast.
 * @param {SessionEntry} entry
 * @returns {UserMessage | AssistantMessage | ToolResultMessage | undefined}
 */
function entryMessage(entry) {
	return entry.type === "message"
		? /** @type {MessageEntry} */ (entry).message
		: undefined;
}

/**
 * Walk the branch from the last user message and collect that turn's material.
 * The last user message is the boundary because pi's per-turn reasoning starts
 * there — everything after it belongs to this turn, and everything before it is
 * an earlier turn that has (or has not) its own card.
 *
 * The id list spans every entry of the turn, the user message included: it is
 * the write-once key, so a reload, a retry or a toggle that re-derives the same
 * turn collides instead of summarizing it twice.
 *
 * @param {SessionEntry[]} entries
 * @param {{groundingChars: number, toolResultChars: number}} limits
 * @returns {Turn | null} null when the branch has no user message at all
 */
function collectTurn(entries, limits) {
	let start = -1;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry !== undefined && entryMessage(entry)?.role === "user") {
			start = index;
			break;
		}
	}
	if (start === -1) {
		return null;
	}

	const turnEntries = entries.slice(start);
	/** @type {string[]} */
	const entryIds = [];
	const thinking = [];
	const thinkingParts = [];
	const calls = [];
	/** @type {Map<string, ToolResultMessage>} */
	const resultsByCallId = new Map();
	let grounding = "";

	for (const entry of turnEntries) {
		entryIds.push(entry.id);
		const message = entryMessage(entry);
		if (message === undefined) {
			continue;
		}

		if (message.role === "user") {
			grounding = messageText(message.content);
			continue;
		}
		if (message.role === "toolResult") {
			resultsByCallId.set(message.toolCallId, message);
			continue;
		}
		for (const block of message.content) {
			if (block.type === "thinking") {
				const text = block.thinking.trim();
				if (text !== "") {
					thinkingParts.push(text);
				}
			} else if (block.type === "toolCall") {
				calls.push(block);
			}
		}
	}

	thinking.push(...thinkingParts);
	const ledger = calls.map((call) =>
		ledgerLine(call, resultsByCallId.get(call.id), limits.toolResultChars),
	);
	return {
		startIndex: start,
		entryIds,
		grounding: truncate(grounding.trim(), limits.groundingChars),
		thinking: thinking.join("\n\n"),
		ledger,
	};
}

/**
 * Is every entry of this turn already covered by a summary on the branch? The
 * check is deliberately conservative: any overlap means the turn was summarized
 * before (or grew out of one), and a summary is never regenerated —
 * `AGENTS.md`'s write-once rule.
 * @param {SessionEntry[]} entries
 * @param {string[]} turnEntryIds
 * @returns {boolean}
 */
function alreadyCovered(entries, turnEntryIds) {
	const covered = new Set();
	for (const entry of entries) {
		if (
			entry.type !== "custom" ||
			!("customType" in entry) ||
			entry.customType !== REASONING_SUMMARY_CUSTOM_TYPE
		) {
			continue;
		}
		const ids = entry.data?.coveredEntryIds;
		if (!Array.isArray(ids)) {
			continue;
		}
		for (const id of ids) {
			covered.add(id);
		}
	}
	return turnEntryIds.some((id) => covered.has(id));
}

/**
 * The cards earlier turns already wrote, oldest first, bounded by count and by
 * total characters. The newest cards win the budget: they are the turns this one
 * continues, so the oldest card is the first to go when the session is long.
 * A card clipped below a readable size is dropped rather than kept as a
 * fragment — "…" next to a turn teaches the summarizer nothing.
 * @param {SessionEntry[]} entries
 * @param {number} startIndex the turn window's opening index
 * @param {{contextCards: number, contextChars: number}} limits
 * @param {string[]} supplied cards the caller holds, appended after the branch's
 * @returns {string[]}
 */
function rollingContext(entries, startIndex, limits, supplied) {
	const cardCount = Math.max(0, limits.contextCards);
	if (cardCount === 0) {
		return [];
	}

	const cards = [];
	for (let index = 0; index < startIndex; index += 1) {
		const entry = entries[index];
		if (
			entry === undefined ||
			entry.type !== "custom" ||
			!("customType" in entry)
		) {
			continue;
		}
		const custom = /** @type {CustomEntry} */ (entry);
		const summary =
			custom.customType === REASONING_SUMMARY_CUSTOM_TYPE
				? custom.data?.summary
				: undefined;
		if (typeof summary === "string" && summary.trim() !== "") {
			cards.push(summary.trim());
		}
	}
	for (const card of supplied) {
		if (card.trim() !== "") {
			cards.push(card.trim());
		}
	}

	const kept = [];
	let budget = Math.max(0, limits.contextChars);
	for (const card of cards.slice(-cardCount).reverse()) {
		if (budget < MIN_CONTEXT_CARD_CHARS) {
			break;
		}
		const clipped = truncate(card, budget);
		kept.unshift(clipped);
		budget -= clipped.length;
	}
	return kept;
}

/**
 * The prompt one summarizer call receives: the request that opened the turn (for
 * grounding only), the reasoning, and the ledger. The answer text is left out on
 * purpose — it is the message right above the card in the transcript, so
 * restating it spends tokens on what the reader already has.
 *
 * The earlier cards come first and are labelled as context, not as material: a
 * summarizer handed three old cards without that frame will summarize them
 * again.
 * @param {Turn} turn
 * @param {string[]} context
 * @returns {string}
 */
function buildSummaryPrompt(turn, context) {
	/** @type {string[]} */
	const sections = [
		"Summarize this completed agent turn for a person auditing the transcript.",
		"Say what it thought, what it did and what it concluded, in prose: no preamble,",
		"no headings, no bullet lists, and do not restate the request. Three short",
		"paragraphs at most.",
	];
	if (context.length > 0) {
		sections.push(
			"",
			"<earlier>",
			"Cards you wrote for earlier turns of this session, oldest first. Use them to",
			"place this turn in the session; do not summarize them again.",
			...context.map((card) => `<card>\n${card}\n</card>`),
			"</earlier>",
		);
	}
	sections.push(
		"",
		"<request>",
		turn.grounding,
		"</request>",
		"",
		"<reasoning>",
		turn.thinking,
		"</reasoning>",
	);
	if (turn.ledger.length > 0) {
		sections.push("", "<tools>", ...turn.ledger, "</tools>");
	}
	return sections.join("\n");
}

/**
 * Summarize the branch's last turn, or return null when there is nothing worth
 * a card — no turn, a turn that generated less than the floor, a turn already
 * covered by an earlier summary, or an answer that came back no shorter than
 * the material it would stand in for. Null is the ordinary "no card" answer;
 * only a rejected `complete` is an error.
 *
 * @param {SessionEntry[]} entries the branch in session order, oldest first
 * @param {SummarizeTurnOptions} options
 * @returns {Promise<{summary: string, coveredEntryIds: string[], model: string} | null>}
 */
export async function summarizeTurn(entries, options) {
	const { complete, model } = options;

	const limits = {
		groundingChars: options.groundingChars ?? SUMMARY_DEFAULTS.groundingChars,
		toolResultChars:
			options.toolResultChars ?? SUMMARY_DEFAULTS.toolResultChars,
		contextCards: options.contextCards ?? SUMMARY_DEFAULTS.contextCards,
		contextChars: options.contextChars ?? SUMMARY_DEFAULTS.contextChars,
	};
	const turn = collectTurn(entries, limits);
	if (turn === null) {
		return null;
	}

	const materialChars = turn.thinking.length + turn.ledger.join("\n").length;
	const minChars = options.minChars ?? SUMMARY_DEFAULTS.minChars;
	if (materialChars < minChars) {
		return null;
	}
	if (alreadyCovered(entries, turn.entryIds)) {
		return null;
	}

	const summary = (
		await complete(
			buildSummaryPrompt(
				turn,
				rollingContext(entries, turn.startIndex, limits, options.context ?? []),
			),
		)
	).trim();
	if (summary === "") {
		return null;
	}
	// A card no shorter than the material it stands in for costs the reader a
	// detour: the reasoning and the ledger are already in the transcript, one
	// fold away. chars, not tokens, because this is the one length both sides
	// can be measured in (see the defaults' note on why there is no token
	// budget). The floor above measures the same quantity, so the two agree on
	// what a turn's material is.
	if (summary.length >= materialChars) {
		return null;
	}

	return { summary, coveredEntryIds: turn.entryIds, model };
}
