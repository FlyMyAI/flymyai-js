import assert from "node:assert/strict";
import test from "node:test";
import {
  FlyMyAI,
  FlyMyAIError,
  FlyMyAISSEParseError,
  FlyMyAIStreamError,
  FlyMyAIStreamInterrupted,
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

test("predictions.stream preserves multi-byte UTF-8 split across chunks", async () => {
  const bytes = new TextEncoder().encode('data: {"text":"Привет 🚀 мир"}\n\n');
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    retryBaseDelayMs: 1,
    fetch: async () => sseResponse([bytes.slice(0, 17), bytes.slice(17, 23), bytes.slice(23)]),
  });

  const received = [];
  for await (const evt of client.predictions.stream({ prompt: "hi" }, "flymyai/demo")) {
    received.push(evt);
  }
  assert.deepEqual(received, [{ text: "Привет 🚀 мир" }]);
});

test("predictions.stream retries before first event, never retries after first event", async () => {
  let calls = 0;
  const retryClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([], { failAfter: true });
      }
      return sseResponse(['data: {"ok":true}\n\n']);
    },
  });
  const ok = [];
  for await (const evt of retryClient.predictions.stream({ prompt: "a" }, "flymyai/demo")) {
    ok.push(evt);
  }
  assert.equal(calls, 2);
  assert.deepEqual(ok, [{ ok: true }]);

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

test("predictions.predict returns last event and retries on cut before first event", async () => {
  let calls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([], { failAfter: true });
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
});

test("predictions.asyncPredict reuses one Idempotency-Key across retries and respects x-should-retry: false", async () => {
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
  const noRetryClient = new FlyMyAI({
    apiKey: "fly-test-pred-key-123456",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: async () => {
      noRetryCalls += 1;
      return new Response(JSON.stringify({ code: "idempotency_key_reused", detail: "reused" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await assert.rejects(
    () => noRetryClient.predictions.asyncPredict({ prompt: "cat" }, "flymyai/flux"),
    FlyMyAIError,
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
      if (u.endsWith("/openapi-schema")) {
        return new Response(JSON.stringify({ openapi_schema: { openapi: "3.1.0" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
});
