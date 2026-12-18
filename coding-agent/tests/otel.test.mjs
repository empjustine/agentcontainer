import assert from "node:assert/strict";
import test from "node:test";

import {
	logInfo,
	setLogTool,
	setOtelContext,
	setOtelEmitter,
} from "../lib/log.mjs";
import { initOtel, shutdownOtel, withSpan } from "../lib/otel.mjs";

/**
 * @param {() => void} fn
 * @returns {string}
 */
function captureStdout(fn) {
	let out = "";
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = (chunk) => {
		out += String(chunk);
		return true;
	};
	try {
		fn();
	} finally {
		process.stdout.write = original;
	}
	return out;
}

test("the OTel context hook adds trace fields to the d151 record and log bridge", () => {
	setLogTool("coding-agent/test");
	/** @type {Array<{level: string, msg: string, fields: Record<string, unknown>, severityNumber: number}>} */
	const emitted = [];
	setOtelContext(() => ({ trace_id: "a".repeat(32), span_id: "b".repeat(16) }));
	setOtelEmitter((level, msg, fields, severityNumber) => {
		emitted.push({ level, msg, fields, severityNumber });
	});
	let line = "";
	try {
		line = captureStdout(() => logInfo("hello", { key: "value" }));
	} finally {
		setOtelEmitter(null);
		setOtelContext(null);
	}
	assert.match(line, /"trace_id":"a{32}"/);
	assert.match(line, /"span_id":"b{16}"/);
	assert.match(line, /"key":"value"/);
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0]?.msg, "hello");
	assert.equal(emitted[0]?.severityNumber, 9);
	assert.equal(emitted[0]?.fields.trace_id, "a".repeat(32));
});

test("otel helpers are inert when no endpoint is configured", async () => {
	const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	try {
		assert.equal(await initOtel({ serviceName: "coding-agent" }), false);
		const value = await withSpan("noop", async () => 42);
		assert.equal(value, 42);
		await shutdownOtel();
	} finally {
		if (previous === undefined) {
			delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
		} else {
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
		}
	}
});
