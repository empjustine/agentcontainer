import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const unitRoot = fileURLToPath(new URL("..", import.meta.url));

function findPython() {
	for (const candidate of [
		`${process.cwd()}/.venv/bin/python`,
		"python3",
		"python",
	]) {
		const probe = spawnSync(candidate, ["-c", "import sys"], {
			stdio: "ignore",
		});
		if (probe.status === 0) {
			return candidate;
		}
	}
	return null;
}

const python = findPython();

const script = `
import sys
sys.path.insert(0, ${JSON.stringify(`${unitRoot}lib`)})
import io
import contextlib
import log
import otel

assert otel.init_otel("test-python") is False
seen = []
log.set_otel_context(lambda: {"trace_id": "a" * 32, "span_id": "b" * 16})
log.set_otel_emitter(lambda level, msg, fields, sev: seen.append((level, msg, fields, sev)))
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    log.info("python hook test", answer=42)
line = buf.getvalue()
assert '"trace_id": "' + "a" * 32 + '"' in line
assert '"span_id": "' + "b" * 16 + '"' in line
assert '"answer": 42' in line
assert seen == [("info", "python hook test", {"answer": 42, "trace_id": "a" * 32, "span_id": "b" * 16}, 9)]
`;

test("python log.py OTel hooks stay inert without an endpoint", {
	skip: python ? false : "no python interpreter on this host",
}, () => {
	const result = spawnSync(/** @type {string} */ (python), ["-c", script], {
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
});
