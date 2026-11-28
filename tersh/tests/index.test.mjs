/**
 * @fileoverview Pins the pi entry's three contracts: the tool it registers, the
 * refusal that runs nothing, and the delegation that turns a plan into the
 * harness's own calls. A fake pi is the whole host here (the pi-notify-on-settle
 * pattern), which is why the unit needs no install.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import registerTersh from "../index.mjs";

/**
 * @typedef {{ name: string, args: Record<string, unknown> }} RecordedCall
 */

/**
 * @param {import("../index.mjs").ToolRegistration | undefined} definition
 * @param {(name: string, args: Record<string, unknown>) => import("../index.mjs").ToolResult} respond
 * @returns {{ ctx: import("../index.mjs").ToolContext, calls: RecordedCall[] }}
 */
function contextFor(definition, respond) {
	assert.ok(definition !== undefined);
	/** @type {RecordedCall[]} */
	const calls = [];
	return {
		calls,
		ctx: {
			cwd: "/work",
			executeTool: async (name, args) => {
				calls.push({ name, args });
				return respond(name, args);
			},
		},
	};
}

/**
 * @returns {import("../index.mjs").ToolRegistration}
 */
function registered() {
	/** @type {import("../index.mjs").ToolRegistration | undefined} */
	let definition;
	registerTersh(/** @type {import("../index.mjs").Pi} */ ({ registerTool: (tool) => { definition = tool; } }));
	assert.ok(definition !== undefined);
	return definition;
}

/**
 * @param {import("../index.mjs").ToolRegistration} definition
 * @param {string} command
 * @param {import("../index.mjs").ToolContext} ctx
 * @returns {Promise<{ content: import("../index.mjs").ContentBlock[], details?: Record<string, unknown>, isError?: boolean }>}
 */
async function run(definition, command, ctx) {
	return definition.execute("call-1", { command }, undefined, undefined, ctx);
}

test("the entry registers one sh tool that reaches the four read tools", () => {
	const definition = registered();
	assert.equal(definition.name, "sh");
	assert.match(definition.description, /REWRITING it, not executing it/u);
	assert.deepEqual(definition.parameters.required, ["command"]);
	assert.deepEqual(definition.reachesTools?.(undefined), ["read", "grep", "find", "ls"]);
});

test("a refusal is an error result, and no tool call is made", async () => {
	const definition = registered();
	const { ctx, calls } = contextFor(definition, () => {
		throw new Error("a refused source must not reach a tool");
	});
	const result = await run(definition, "awk '{print $1}' notes.txt", ctx);
	assert.equal(result.isError, true);
	assert.deepEqual(calls, []);
	const text = result.content[0]?.text ?? "";
	assert.match(text, /awk is a language runtime/u);
	assert.match(text, /Nothing ran\./u);
	assert.match(text, /line 1, column 1/u);
});

test("an accepted source becomes the planned tool call and returns its text", async () => {
	const definition = registered();
	const { ctx, calls } = contextFor(definition, () => ({ content: [{ type: "text", text: "line 5\nline 6" }] }));
	const result = await run(definition, "sed -n 5,6p notes.txt", ctx);
	assert.equal(result.isError, false);
	assert.deepEqual(calls, [{ name: "read", args: { path: "/work/notes.txt", offset: 5, limit: 2 } }]);
	assert.equal(result.content[0]?.text, "line 5\nline 6");
});

test("a path outside the workdir is rewritten and the result opens with a warning", async () => {
	const definition = registered();
	const { ctx, calls } = contextFor(definition, () => ({ content: "root:x:0:0" }));
	const result = await run(definition, "cat /etc/passwd", ctx);
	assert.deepEqual(calls, [{ name: "read", args: { path: "/etc/passwd" } }]);
	assert.match(String(result.content[0]?.text), /^tersh: warning: path outside the session workdir: \/etc\/passwd\n/u);
});

test("a trailing head truncates the nested tool's output", async () => {
	const definition = registered();
	const { ctx } = contextFor(definition, () => ({ content: "a.mjs:1: one\na.mjs:2: two\nb.mjs:3: three" }));
	const result = await run(definition, "grep -rn one src | head -2", ctx);
	assert.equal(result.content[0]?.text, "a.mjs:1: one\na.mjs:2: two");
});

test("a nested tool failure ends the call as an error with the tool's message", async () => {
	const definition = registered();
	const { ctx } = contextFor(definition, () => ({ content: "Path not found: /work/missing.txt", isError: true }));
	const result = await run(definition, "cat missing.txt", ctx);
	assert.equal(result.isError, true);
	assert.match(String(result.content[0]?.text), /missing\.txt/u);
});
