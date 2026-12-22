/**
 * @fileoverview The flush wake's contract at the reject boundary: a permanently
 * rejected batch is dropped and recorded in the status, and the visit
 * checkpoint moves with the queue mark like an ack does — otherwise a rejected
 * batch that drains last leaves the window pending forever and the history
 * sync never runs again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { flushOnce } from "./background.mjs";
import { enqueue } from "./queue.mjs";
import { createStorage, queuedRecords } from "./fake-webext.mjs";
import { loadStatus, loadStreams } from "./state.mjs";

// The storage keys are the modules' own constants; the tests pin them by use
// (queue.test.mjs does the same with "qmeta").
const SETTINGS_KEY = "settings";
const STREAMS_KEY = "streams";

/**
 * @param {number} n
 * @returns {{ stream: "visit", body: Record<string, unknown> }}
 */
const visit = (n) => ({
	stream: /** @type {const} */ ("visit"),
	body: {
		kind: "visit",
		key: `k${n}`,
		url: `https://e.example/${n}`,
		visit_time: 1_712_345_678_901,
	},
});

/**
 * One queued visit batch with its window pending and settings enabled, then one
 * flush whose daemon call is answered by `answer`.
 * @param {() => Response} answer
 * @returns {Promise<{ storage: ReturnType<typeof createStorage>, windowEnd: number }>}
 */
async function flushWith(answer) {
	const storage = createStorage({
		[SETTINGS_KEY]: { enabled: true, daemon_url: "http://127.0.0.1:4433", key: "" },
	});
	const { seqs } = await enqueue(storage, [visit(1), visit(2)], 1_000_000);
	const seqHigh = seqs.at(-1);
	assert.ok(seqHigh !== undefined);
	const windowEnd = 1_712_345_679_000;
	await storage.set({
		[STREAMS_KEY]: {
			visit: {
				cursor_ms: windowEnd - 60_000,
				pending: { window_end: windowEnd, seq_high: seqHigh },
			},
		},
	});
	const original = globalThis.fetch;
	globalThis.fetch = async () => answer();
	try {
		// The fake carries only the storage surface flushOnce reads.
		await flushOnce(/** @type {any} */ ({ storage: { local: storage } }));
	} finally {
		globalThis.fetch = original;
	}
	return { storage, windowEnd };
}

test("a rejected batch is dropped and the checkpoint moves with it", async () => {
	const { storage, windowEnd } = await flushWith(
		() => new Response("rejected", { status: 400 }),
	);
	assert.equal(queuedRecords(storage).length, 0, "the rejected batch is dropped");
	const streams = await loadStreams(storage);
	assert.equal(streams.visit.pending, null, "the window is no longer pending");
	assert.equal(streams.visit.cursor_ms, windowEnd, "the cursor moved to the window end");
	const status = await loadStatus(storage);
	assert.equal(status.rejected_batches, 1);
	assert.match(status.last_error ?? "", /400/);
});

test("an acknowledged batch advances the checkpoint as before", async () => {
	const { storage, windowEnd } = await flushWith(
		() =>
			new Response(JSON.stringify({ accepted: 2, duplicates: 0, version: "0.1.0" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
	);
	const streams = await loadStreams(storage);
	assert.equal(streams.visit.pending, null);
	assert.equal(streams.visit.cursor_ms, windowEnd);
	const status = await loadStatus(storage);
	assert.equal(status.accepted, 2);
});
