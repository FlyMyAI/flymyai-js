import assert from "node:assert/strict";
import test from "node:test";
import {
  FlyMyAI,
  FlyMyAIError,
  FlyMyAISSEParseError,
  FlyMyAIStreamError,
  FlyMyAIStreamInterrupted,
  FlyMyAITimeoutError,
  parseJsonSseStream,
} from "../packages/sdk/dist/index.js";

function sseResponse(chunks, { failAfter = false } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        const part = chunks[idx++];
        controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
        return;
      }
      if (failAfter) {
        controller.error(new Error("socket reset"));
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("parseJsonSseStream handles UTF-8 splits, CRLF, standalone CR, comments, multi-line data, and WHATWG EOF", async () => {
  const bytes = new TextEncoder().encode(
    ': keepalive comment\r\ndata: {"text":"Привет 🚀 мир"}\r\n\r\n' +
      'data: {\rdata: "multi": true\rdata: }\r\r' +
      'data: {"truncated_unterminated_at_eof":',
  );
  const res = sseResponse([
    bytes.slice(0, 26),
    bytes.slice(26, 39),
    bytes.slice(39, 55),
    bytes.slice(55),
  ]);
  const received = [];
  for await (const evt of parseJsonSseStream(res)) {
    received.push(evt);
  }
  assert.deepEqual(received, [{ text: "Привет 🚀 мир" }, { multi: true }]);
});

test("parseJsonSseStream truncates huge invalid JSON preview in FlyMyAISSEParseError", async () => {
  const hugeBad = "{" + "x".repeat(500);
  const res = sseResponse([`data: ${hugeBad}\n\n`]);
  await assert.rejects(
    async () => {
      for await (const _ of parseJsonSseStream(res)) {
        // should throw
      }
    },
    (err) => {
      assert.ok(err instanceof FlyMyAISSEParseError);
      assert.ok(err.message.includes("...(truncated)"));
      assert.ok(err.message.length < 300);
      return true;
    },
  );
});

test("predictions.stream retries on pre-header 503, NEVER retries after HTTP 200 headers arrive", async () => {
  let preHeaderCalls = 0;
  const retryClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async (_url, init) => {
      assert.equal(init.redirect, "error");
      preHeaderCalls += 1;
      if (preHeaderCalls === 1) {
        return new Response("busy", { status: 503, headers: { "x-should-retry": "true" } });
      }
      return sseResponse(['data: {"ok":true}\n\n']);
    },
  });
  const ok = [];
  for await (const evt of retryClient.predictions.stream({ prompt: "a" }, "flymyai/demo")) {
    ok.push(evt);
  }
  assert.equal(preHeaderCalls, 2);
  assert.deepEqual(ok, [{ ok: true }]);

  // Post-200 failure BEFORE first event must NOT retry paid POST!
  let empty200Calls = 0;
  const empty200Client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      empty200Calls += 1;
      return sseResponse([], { failAfter: true });
    },
  });
  await assert.rejects(
    async () => {
      for await (const _ of empty200Client.predictions.stream({ prompt: "b" }, "flymyai/demo")) {
        // should throw
      }
    },
    (err) => err instanceof FlyMyAIStreamInterrupted && err.eventsReceived === 0,
  );
  assert.equal(empty200Calls, 1, "Must never retry paid POST after 200 headers");

  // Post-200 mid-stream failure must NOT retry either.
  let midStreamCalls = 0;
  const cutClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      midStreamCalls += 1;
      return sseResponse(['data: {"step":1}\n\n'], { failAfter: true });
    },
  });
  const got = [];
  await assert.rejects(
    async () => {
      for await (const evt of cutClient.predictions.stream({ prompt: "b" }, "flymyai/demo")) {
        got.push(evt);
      }
    },
    (err) => err instanceof FlyMyAIStreamInterrupted && err.eventsReceived === 1,
  );
  assert.equal(midStreamCalls, 1);
  assert.deepEqual(got, [{ step: 1 }]);
});

test("predictions.stream and predict keep AbortSignal and timeoutMs active during SSE stream reading", async () => {
  const ac = new AbortController();
  let readerCancelled = false;
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 0,
    fetch: async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"step":1}\n\n'));
        },
        cancel() {
          readerCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const got = [];
  await assert.rejects(
    async () => {
      for await (const evt of client.predictions.stream(
        { prompt: "slow" },
        "flymyai/demo",
        { signal: ac.signal },
      )) {
        got.push(evt);
        setTimeout(() => ac.abort(new Error("caller_stopped")), 15);
      }
    },
    (err) => err instanceof FlyMyAIError && /aborted/i.test(err.message),
  );
  assert.deepEqual(got, [{ step: 1 }]);
  assert.equal(readerCancelled, true);

  // Verify shared Agents timeoutMs does NOT cut an active SSE prediction stream,
  // while predictStreamIdleTimeoutMs resets per chunk and aborts when truly idle.
  const longStreamClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 0,
    timeoutMs: 100, // short Agents timeout must NOT kill prediction streams
    predictTimeoutMs: 500,
    predictStreamIdleTimeoutMs: 120,
    fetch: async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          for (let i = 1; i <= 3; i += 1) {
            await new Promise((r) => setTimeout(r, 60));
            controller.enqueue(encoder.encode(`data: {"chunk":${i}}\n\n`));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  // Total duration ~180ms > timeoutMs(100ms) and > predictStreamIdleTimeoutMs(120ms),
  // but each chunk arrives in 60ms so idle timer resets and stream succeeds!
  const lastChunk = await longStreamClient.predictions.predict({ prompt: "video" }, "flymyai/demo");
  assert.deepEqual(lastChunk, { chunk: 3 });

  // Stalled stream with predictStreamIdleTimeoutMs aborts cleanly with shouldRetry: false.
  const idleClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 0,
    predictStreamIdleTimeoutMs: 110,
    fetch: async () => {
      const stream = new ReadableStream({
        start() {
          // Never emits or closes.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  await assert.rejects(
    () => idleClient.predictions.predict({ prompt: "hang" }, "flymyai/demo"),
    (err) => err instanceof FlyMyAITimeoutError && err.shouldRetry === false,
  );
});

test("predictions.stream throws FlyMyAIStreamError on gateway error events and FlyMyAISSEParseError on bad JSON", async () => {
  const errClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    retryBaseDelayMs: 1,
    fetch: async () => sseResponse(['data: {"status_code":502,"detail":"upstream down"}\n\n']),
  });
  await assert.rejects(
    async () => {
      for await (const _ of errClient.predictions.stream({ prompt: "x" }, "flymyai/demo")) {
        // should throw
      }
    },
    (err) => err instanceof FlyMyAIStreamError && err.eventsReceived === 1,
  );

  const badJsonClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    retryBaseDelayMs: 1,
    fetch: async () => sseResponse(["data: {not-json\n\n"]),
  });
  await assert.rejects(
    async () => {
      for await (const _ of badJsonClient.predictions.stream({ prompt: "x" }, "flymyai/demo")) {
        // should throw
      }
    },
    FlyMyAISSEParseError,
  );
});

test("predictions.predict returns last event, rejects path traversal slugs, and does NOT resend after 200", async () => {
  let calls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("busy", { status: 503 });
      }
      return sseResponse([
        'data: {"progress":50}\n\n',
        'data: {"output_data":{"output":["done"]}}\n\n',
      ]);
    },
  });

  const result = await client.predictions.predict({ prompt: "cat" }, "flymyai/HiDream-I1-dev");
  assert.equal(calls, 2);
  assert.deepEqual(result, { output_data: { output: ["done"] } });

  for (const badSlug of ["../secret", "flymyai/..", "./model", "noslash", "a/b/c"]) {
    await assert.rejects(() => client.predictions.predict({}, badSlug), FlyMyAIError);
  }
});

test("predictions.asyncPredict reuses one Idempotency-Key across retries and exposes it on error", async () => {
  const keys = [];
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async (_url, init) => {
      const headers = new Headers(init.headers);
      keys.push(headers.get("Idempotency-Key"));
      if (keys.length === 1) {
        return new Response("busy", { status: 503, headers: { "x-should-retry": "true" } });
      }
      return new Response(JSON.stringify({ prediction_id: "pred_123" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const id = await client.predictions.asyncPredict({ prompt: "cat" }, "flymyai/flux");
  assert.equal(id, "pred_123");
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);

  let noRetryCalls = 0;
  let lastKey = null;
  const noRetryClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async (_url, init) => {
      noRetryCalls += 1;
      lastKey = new Headers(init.headers).get("Idempotency-Key");
      return new Response(JSON.stringify({ code: "idempotency_key_reused", detail: "reused" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await assert.rejects(
    () => noRetryClient.predictions.asyncPredict({ prompt: "cat" }, "flymyai/flux"),
    (err) => err instanceof FlyMyAIError && err.idempotencyKey === lastKey,
  );
  assert.equal(noRetryCalls, 1);
});

test("predictions.predictAsync polls 425 pending until 200 and openApiSchema parses schema", async () => {
  let polls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    retryBaseDelayMs: 1,
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith("/predict/async/")) {
        return new Response(JSON.stringify({ prediction_id: "pred_9" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/predict/async/result/")) {
        polls += 1;
        if (polls === 1) {
          return new Response("", { status: 425 });
        }
        return new Response(
          JSON.stringify({
            inference_responses: [{ infer_details: { status: 200 }, response: { sample: ["ok"] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/openapi.json")) {
        // Real gateway returns the bare OpenAPI document without an `openapi_schema` wrapper (N3).
        return new Response(
          JSON.stringify({
            openapi: "3.1.0",
            info: { title: "flux-schnell-lora", version: "1.0.0" },
            paths: { "/predict": { post: { summary: "Run model" } } },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const out = await client.predictions.predictAsync(
    { prompt: "robot" },
    "flymyai/flux-schnell-lora",
    { intervalMs: 10 },
  );
  assert.equal(polls, 2);
  assert.equal(out.inference_responses?.[0]?.infer_details?.status, 200);

  const schema = await client.predictions.openApiSchema("flymyai/flux-schnell-lora");
  assert.equal(schema.status, 200);
  assert.equal(schema.openapi_schema["openapi"], "3.1.0");
  assert.ok(schema.openapi_schema["paths"]);
});

test("predictions pauses idle timer during slow consumer yield, skips idle timer on JSON endpoints, and rejects non-finite timeouts (N5)", async () => {
  // 1) Non-finite / out-of-range timeouts rejected immediately instead of overflowing setTimeout to 1ms.
  assert.throws(
    () => new FlyMyAI({ apiKey: "fly-test-pred-key-123456", predictTimeoutMs: Infinity }),
    FlyMyAIError,
  );
  assert.throws(
    () => new FlyMyAI({ apiKey: "fly-test-pred-key-123456", predictTimeoutMs: Number.NaN }),
    FlyMyAIError,
  );
  assert.throws(
    () => new FlyMyAI({ apiKey: "fly-test-pred-key-123456", predictStreamIdleTimeoutMs: Infinity }),
    FlyMyAIError,
  );
  assert.throws(
    () => new FlyMyAI({ apiKey: "fly-test-pred-key-123456", timeoutMs: Number.NaN }),
    FlyMyAIError,
  );

  // 2) Slow consumer on stream() taking 180ms per event with predictStreamIdleTimeoutMs=100 succeeds.
  const encoder = new TextEncoder();
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    predictTimeoutMs: 5000,
    predictStreamIdleTimeoutMs: 100,
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith("/predict/stream/")) {
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode('data: {"step": 1}\n\n'));
            await new Promise((r) => setTimeout(r, 40));
            controller.enqueue(encoder.encode('data: {"step": 2}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (u.endsWith("/openapi.json")) {
        // Chunked JSON body taking 160ms total (> predictStreamIdleTimeoutMs=100) must NOT be killed as idle.
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode('{"openapi":"3.1.0",'));
            await new Promise((r) => setTimeout(r, 80));
            controller.enqueue(encoder.encode('"info":{"title":"slow-json"},'));
            await new Promise((r) => setTimeout(r, 80));
            controller.enqueue(encoder.encode('"paths":{}}'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const received = [];
  for await (const ev of client.predictions.stream({ prompt: "slow" }, "flymyai/test")) {
    received.push(ev.step);
    await new Promise((r) => setTimeout(r, 180));
  }
  assert.deepEqual(received, [1, 2]);

  const jsonSchema = await client.predictions.openApiSchema("flymyai/test");
  assert.equal(jsonSchema.openapi_schema["openapi"], "3.1.0");
});
