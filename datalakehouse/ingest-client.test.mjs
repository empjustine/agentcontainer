import assert from "node:assert/strict";
import test from "node:test";
import {
  IngestError,
  batches,
  makeRecord,
  postRecords,
} from "./ingest-client.mjs";

/**
 * One fake response. The client only reads `ok`, `status` and `json()`.
 * @param {number} status
 * @param {unknown} body
 * @returns {any}
 */
function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test("a record needs a source and a kind", () => {
  assert.throws(() => makeRecord(/** @type {any} */ ({ kind: "history" })), IngestError);
  assert.throws(() => makeRecord(/** @type {any} */ ({ source: "atuin" })), IngestError);
  assert.deepEqual(makeRecord({ source: "atuin", kind: "history", payload: { id: "a" } }), {
    schema: 1,
    source: "atuin",
    kind: "history",
    payload: { id: "a" },
  });
});

test("batching respects the row ceiling", () => {
  const records = ["a", "b", "c"].map((id) =>
    makeRecord({ source: "atuin", kind: "history", key: id, payload: { id } }),
  );
  assert.deepEqual(
    batches(records, 1024, 2).map((batch) => batch.map((record) => record.key)),
    [["a", "b"], ["c"]],
  );
});

test("a repeated record is posted again, never dropped", async () => {
  /** @type {any[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fakeFetch = async (url, init) => {
    const requestUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    calls.push({ url: requestUrl, init });
    const requestBody = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(requestBody);
    return response(200, {
      accepted: body.records.length,
      append_ids: body.records.map((/** @type {string} */ _record, /** @type {number} */ index) => `append-${index}`),
    });
  };
  const record = makeRecord({ source: "atuin", kind: "history", key: "same", payload: { id: "same" } });
  const result = await postRecords({
    route: "http://127.0.0.1:8787/",
    token: "secret",
    producer: "test",
    records: [record, record],
    fetchImpl: fakeFetch,
    retryDelayMs: 0,
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, "http://127.0.0.1:8787/ingest/v1");
  assert.equal(call.init.headers["x-ingest-token"], "secret");
  assert.equal(JSON.parse(call.init.body).records.length, 2);
  assert.equal(result.accepted, 2);
  assert.deepEqual(result.append_ids, ["append-0", "append-1"]);
});

test("a transient 503 is retried", async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return calls === 1
      ? response(503, { type: "store-error", detail: "busy" })
      : response(200, { accepted: 1, append_ids: ["a"] });
  };
  const result = await postRecords({
    route: "http://127.0.0.1:8787",
    records: [makeRecord({ source: "pi", kind: "entry", payload: {} })],
    fetchImpl: fakeFetch,
    attempts: 2,
    retryDelayMs: 0,
  });
  assert.equal(calls, 2);
  assert.equal(result.accepted, 1);
});

test("a 400 is not retried and carries the problem type", async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return response(400, { type: "interface-error", detail: "bad record" });
  };
  await assert.rejects(
    postRecords({
      route: "http://127.0.0.1:8787",
      records: [makeRecord({ source: "pi", kind: "entry", payload: {} })],
      fetchImpl: fakeFetch,
      attempts: 3,
      retryDelayMs: 0,
    }),
    (error) =>
      error instanceof IngestError &&
      error.status === 400 &&
      error.type === "interface-error" &&
      error.detail === "bad record",
  );
  assert.equal(calls, 1);
});

test("a 200 ack that does not account for every record is a failure", async () => {
  const record = () => makeRecord({ source: "pi", kind: "entry", payload: {} });
  /** @param {typeof fetch} fakeFetch @param {any[]} [records] */
  const post = (fakeFetch, records = [record(), record()]) =>
    postRecords({
      route: "http://127.0.0.1:8787",
      records,
      fetchImpl: fakeFetch,
      retryDelayMs: 0,
    });
  // A short count: one of two records accounted for.
  await assert.rejects(
    post(async () => response(200, { accepted: 1, append_ids: ["a"] })),
    IngestError,
  );
  // No count at all.
  await assert.rejects(post(async () => response(200, {})), IngestError);
  // Count present but no append ids.
  await assert.rejects(
    post(async () => response(200, { accepted: 2 }), [record(), record()]),
    IngestError,
  );
  // Append ids of the wrong length.
  await assert.rejects(
    post(async () => response(200, { accepted: 2, append_ids: ["only-one"] })),
    IngestError,
  );
  // A 200 whose body is not JSON at all.
  await assert.rejects(
    post(async () =>
      /** @type {any} */ ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token");
        },
      }),
    ),
    (error) => error instanceof IngestError && error.type === "ack-error",
  );
});
