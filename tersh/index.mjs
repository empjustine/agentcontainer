/**
 * @fileoverview index.mjs — the pi entry: registers one sh tool that rewrites a
 * closed subset of read-only bash idioms into the harness's own tool calls
 * (docs/d251). It is not a shell: the source is parsed, never executed, and a
 * sentence outside the subset runs nothing.
 *
 * WHY the host types are structural here instead of imported from
 * @earendil-works/pi-coding-agent: this unit is a research spike (status: draft)
 * and uses exactly three host shapes — registerTool, ctx.cwd, ctx.executeTool.
 * A shipped pi-* unit carries the host devDependency and its real types (d107);
 * tersh/README.md lists that as the step the tool takes when it stops being a
 * spike. Until then a structural type keeps the folder copyable with no install.
 *
 * WHY a refusal ends the tool call instead of falling through: the operator's
 * approval belongs to the bash call, not to this one. Telling the model "not in
 * the subset, call bash" is what puts the sentence back on the flow the harness
 * already gates, with the source visible to the human who approves it.
 */
import { runPlan, translate } from "./tersh.mjs";

/** @typedef {{ type: string, text?: string }} ContentBlock */
/** @typedef {{ content?: string | ContentBlock[], isError?: boolean }} ToolResult */
/** @typedef {(name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<ToolResult>} ExecuteTool */
/** @typedef {{ cwd: string, executeTool: ExecuteTool }} ToolContext */
/**
 * @typedef {{ name: string, label: string, description: string, parameters: Record<string, unknown>,
 *   reachesTools?: (input: unknown) => readonly string[] | "all",
 *   execute: (toolCallId: string, params: { command: string }, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ToolContext)
 *     => Promise<{ content: ContentBlock[], details?: Record<string, unknown>, isError?: boolean }> }} ToolRegistration
 */
/** @typedef {{ registerTool: (definition: ToolRegistration) => void }} Pi */

/** The instruction text: the subset, in the words a model uses for it. */
const DESCRIPTION = [
	"Run a read-only bash idiom by REWRITING it, not executing it.",
	"Accepted: cat FILE, head -n N FILE, sed -n 'A,Bp' FILE, tail -n +N FILE, grep with -n -i -F -r -R -C N --include, ls, find PATH -name GLOB, one trailing | head -N, and statements joined by newlines, && or ;. cd DIR moves the base path.",
	"Every accepted sentence becomes one harness tool call (read, grep, find or ls), so the output is that tool's.",
	"A refusal runs nothing and names the token: call bash for that source, and the operator is asked to approve it.",
	"Refused by design: other pipelines, redirection other than 2>/dev/null, globs, expansions, substitutions, comments, and anything that writes.",
].join(" ");

/**
 * @param {ToolResult} result
 * @returns {string}
 */
function toolText(result) {
	if (typeof result.content === "string") { return result.content; }
	if (!Array.isArray(result.content)) { return ""; }
	return result.content.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("");
}

/**
 * The message a refused call returns. It carries the position and the hint
 * because a model that has to guess which token it got wrong spends a turn on
 * it; the operator message is the same either way, since nothing ran.
 * @param {import("./tersh.mjs").Refusal} refusal
 * @returns {string}
 */
export function refusalText(refusal) {
	const where = refusal.at === null ? "sh: refused" : `sh: refused at line ${refusal.at.line}, column ${refusal.at.column}`;
	return [`${where}: ${refusal.reason}`, "Nothing ran. If the sentence is what you want, call bash with it and the operator is asked to approve that call.", `Hint: ${refusal.hint}`].join("\n");
}

/**
 * The extension entry.
 * @param {Pi} pi
 * @returns {void}
 */
export default function registerTersh(pi) {
	pi.registerTool({
		name: "sh",
		label: "sh",
		description: DESCRIPTION,
		parameters: {
			type: "object",
			properties: {
				command: {
					type: "string",
					description: "The bash sentence to rewrite, e.g. sed -n '440,520p' lib/run.mjs or grep -rn 'launchWorkload' src | head -20",
				},
			},
			required: ["command"],
			additionalProperties: false,
		},
		reachesTools: () => ["read", "grep", "find", "ls"],
		async execute(...args) {
			// The host passes five arguments; a rest parameter keeps the arity under the
			// lint limit while the tuple says which ones this tool reads.
			const [, params, signal, , ctx] = /** @type {[string, { command: string }, AbortSignal | undefined, unknown, ToolContext]} */ (args);
			const result = translate(params.command, { cwd: ctx.cwd, workdir: ctx.cwd });
			if (result.kind === "refused") {
				return { content: [{ type: "text", text: refusalText(result) }], details: { refusal: result }, isError: true };
			}
			const run = await runPlan(
				result.statements,
				async (name, args) => {
					// A nested call never rejects for a tool failure (pi returns isError), so
					// the failure is re-raised: runPlan's contract is "a throw ends the script".
					const call = await ctx.executeTool(name, args, signal === undefined ? {} : { signal });
					const text = toolText(call);
					if (call.isError === true) { throw new Error(text); }
					return text;
				},
				result.warnings,
			);
			return {
				content: [{ type: "text", text: run.text }],
				details: { statements: result.statements, warnings: result.warnings },
				isError: run.kind === "failed",
			};
		},
	});
}
