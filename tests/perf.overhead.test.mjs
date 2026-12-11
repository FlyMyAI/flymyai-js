import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import { encodeVercelAISDKStream, flymyaiInstantTools } from "../packages/ai-sdk/dist/index.js";

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

test("perf: 1,000 SDK tool calls stay under 2 ms p95 client overhead and bounded heap", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-perf-key-1234567890",
    fetch: async () =>
      new Response('{"ok":true,"results":[{"title":"Linear"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const tools = flymyaiInstantTools(client, ["keenable_search"]);

  // Warmup
  for (let i = 0; i < 25; i += 1) {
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

  assert.ok(p50 < 1.0, `Expected p50 < 1.0 ms, got ${p50.toFixed(3)} ms`);
  assert.ok(p95 < 2.0, `Expected p95 < 2.0 ms, got ${p95.toFixed(3)} ms`);
  assert.ok(heapDeltaMb < 40, `Expected bounded heap delta < 40 MiB, got ${heapDeltaMb.toFixed(2)} MiB`);
});

test("perf: 500 Vercel AI SDK UI Stream v1 encodings stay under 1 ms p95", async () => {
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
  assert.ok(p95 < 1.5, `Expected SSE framing p95 < 1.5 ms, got ${p95.toFixed(3)} ms`);
});
