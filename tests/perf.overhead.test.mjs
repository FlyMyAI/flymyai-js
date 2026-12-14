import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { FlyMyAI, parseJsonSseStream } from "../packages/sdk/dist/index.js";
import { encodeVercelAISDKStream, flymyaiInstantTools } from "../packages/ai-sdk/dist/index.js";

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

test("perf: 1,000 SDK tool calls stay within CI-safe overhead and bounded heap", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-perf-key-1234567890",
    fetch: async () =>
      new Response('{"ok":true,"results":[{"title":"Linear"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const tools = flymyaiInstantTools(client, ["keenable_search"]);

  // Warmup JIT
  for (let i = 0; i < 50; i += 1) {
    await tools.keenable_search.execute({ query: `warmup ${i}` });
  }

  const heapBefore = process.memoryUsage().heapUsed;
  const samplesMs = [];
  const N = 1000;
  for (let i = 0; i < N; i += 1) {
    const t0 = performance.now();
    const res = await tools.keenable_search.execute({ query: `query ${i}` });
    samplesMs.push(performance.now() - t0);
    assert.equal(res.ok, true);
  }
  const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

  samplesMs.sort((a, b) => a - b);
  const p50 = percentile(samplesMs, 50);
  const p95 = percentile(samplesMs, 95);

  assert.ok(p50 < 5.0, `Expected p50 < 5.0 ms, got ${p50.toFixed(3)} ms`);
  assert.ok(p95 < 15.0, `Expected p95 < 15.0 ms, got ${p95.toFixed(3)} ms`);
  assert.ok(heapDeltaMb < 60, `Expected bounded heap delta < 60 MiB, got ${heapDeltaMb.toFixed(2)} MiB`);
});

test("perf: 500 Vercel AI SDK UI Stream v1 encodings stay fast and linear SSE handles 2 MB chunked event", async () => {
  const exec = {
    id: "exec_perf_1",
    status: "completed",
    agent_result: { response: "A".repeat(2048) },
  };
  const price = {
    id: "exec_perf_1",
    run_seq: 1,
    billing_settled: true,
    tool_calls: [],
    llm_usage: [],
    total_price: "0.0018",
  };

  // Warmup
  for (let i = 0; i < 25; i += 1) {
    const reader = encodeVercelAISDKStream(exec, price).getReader();
    while (!(await reader.read()).done) {
      // drain
    }
  }

  const samplesMs = [];
  for (let i = 0; i < 500; i += 1) {
    const t0 = performance.now();
    const stream = encodeVercelAISDKStream(exec, price);
    const reader = stream.getReader();
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
    }
    samplesMs.push(performance.now() - t0);
    assert.ok(totalBytes > 2048);
  }

  samplesMs.sort((a, b) => a - b);
  const p95 = percentile(samplesMs, 95);
  assert.ok(p95 < 10.0, `Expected SSE framing p95 < 10.0 ms, got ${p95.toFixed(3)} ms`);

  // Verify O(n) linear SSE scanning on a 2 MB base64-like single event split across 512 chunks.
  const payload = "B".repeat(2 * 1024 * 1024);
  const full = new TextEncoder().encode(`data: {"blob":"${payload}"}\n\n`);
  const chunkSize = 4096;
  const stream = new ReadableStream({
    start(controller) {
      for (let off = 0; off < full.length; off += chunkSize) {
        controller.enqueue(full.slice(off, off + chunkSize));
      }
      controller.close();
    },
  });
  const tSse = performance.now();
  const events = [];
  for await (const evt of parseJsonSseStream(new Response(stream, { status: 200 }))) {
    events.push(evt);
  }
  const sseMs = performance.now() - tSse;
  assert.equal(events.length, 1);
  assert.equal(events[0].blob.length, payload.length);
  assert.ok(sseMs < 2000, `Expected linear 2 MB SSE parse < 2000 ms, got ${sseMs.toFixed(1)} ms`);
});
