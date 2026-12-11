import assert from "node:assert/strict";
import test from "node:test";
import {
  FlyMyAI,
  FlyMyAIAuthError,
  FlyMyAIBalanceError,
  FlyMyAIConflictError,
  FlyMyAIError,
  FlyMyAINotFoundError,
  FlyMyAIRateLimitError,
  FlyMyAITimeoutError,
  FlyMyAIValidationError,
  redactSecrets,
} from "../packages/sdk/dist/index.js";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("constructor rejects empty apiKey and invalid baseUrl", () => {
  assert.throws(() => new FlyMyAI({ apiKey: "" }), FlyMyAIError);
  assert.throws(() => new FlyMyAI({ apiKey: "   " }), FlyMyAIError);
  assert.throws(
    () => new FlyMyAI({ apiKey: "fly-test-key-1234567890", baseUrl: "ftp://bad.host" }),
    FlyMyAIError,
  );
});

test("deployments.run sends X-API-KEY, auto Idempotency-Key, and JSON payload", async () => {
  const seen = [];
  const client = new FlyMyAI({
    apiKey: "fly-unit-secret-key-999999",
    fetch: async (url, init) => {
      seen.push({ url: String(url), init });
      return jsonResponse({ id: "exec_1", status: "running" }, 202);
    },
  });

  const res = await client.deployments.run("dep_abc", {
    external_user_id: "cust_42",
    variables: { domain: "linear.app" },
  });

  assert.equal(res.id, "exec_1");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://backend.flymy.ai/api/v1/agents/deployments/dep_abc/run/");
  assert.equal(seen[0].init.method, "POST");
  const headers = new Headers(seen[0].init.headers);
  assert.equal(headers.get("x-api-key"), "fly-unit-secret-key-999999");
  assert.match(headers.get("idempotency-key") ?? "", /^fmts-/);
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
    external_user_id: "cust_42",
    variables: { domain: "linear.app" },
  });
});

test("rejects invalid Idempotency-Key with whitespace", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-unit-key-1234567890",
    fetch: async () => jsonResponse({}),
  });
  await assert.rejects(
    () =>
      client.tools.call(
        { tool: "keenable", action: "keenable_search", arguments: { query: "test" } },
        { idempotencyKey: "bad key with spaces" },
      ),
    FlyMyAIError,
  );
});

test("retries on 429 and x-should-retry: true, respects Retry-After", async () => {
  let attempts = 0;
  const client = new FlyMyAI({
    apiKey: "fly-retry-key-1234567890",
    maxRetries: 2,
    retryBaseDelayMs: 10,
    retryMaxDelayMs: 30,
    fetch: async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ detail: "Too many requests" }, 429, {
          "x-should-retry": "true",
          "retry-after": "0",
        });
      }
      if (attempts === 2) {
        return jsonResponse({ detail: "Upstream busy" }, 503, {
          "x-should-retry": "true",
        });
      }
      return jsonResponse({ ok: true }, 200);
    },
  });

  const out = await client.me({ authOnly: true });
  assert.deepEqual(out, { ok: true });
  assert.equal(attempts, 3);
});

test("does NOT retry when x-should-retry: false even on 503", async () => {
  let attempts = 0;
  const client = new FlyMyAI({
    apiKey: "fly-noretry-key-1234567890",
    maxRetries: 3,
    retryBaseDelayMs: 10,
    fetch: async () => {
      attempts += 1;
      return jsonResponse({ detail: "Permanent maintenance" }, 503, {
        "x-should-retry": "false",
      });
    },
  });

  await assert.rejects(() => client.me(), (err) => {
    assert.ok(err instanceof FlyMyAIError);
    assert.equal(err.status, 503);
    assert.equal(err.shouldRetry, false);
    return true;
  });
  assert.equal(attempts, 1);
});

test("maps 401/402/404/409/429/400 to typed error classes and redacts secrets", async () => {
  const secretKey = "fly-super-secret-value-123456789";
  const cases = [
    [400, FlyMyAIValidationError],
    [401, FlyMyAIAuthError],
    [402, FlyMyAIBalanceError],
    [404, FlyMyAINotFoundError],
    [409, FlyMyAIConflictError],
    [429, FlyMyAIRateLimitError],
  ];

  for (const [status, ErrClass] of cases) {
    const client = new FlyMyAI({
      apiKey: secretKey,
      maxRetries: 0,
      fetch: async () =>
        jsonResponse({ detail: `Rejected request for ${secretKey}` }, status, {
          "x-request-id": "req_xyz",
        }),
    });

    await assert.rejects(
      () => client.me(),
      (err) => {
        assert.ok(err instanceof ErrClass, `Expected ${ErrClass.name} for HTTP ${status}`);
        assert.equal(err.status, status);
        assert.equal(err.requestId, "req_xyz");
        assert.ok(!err.message.includes(secretKey), "Secret API key leaked into error message");
        assert.ok(err.message.includes("[REDACTED]"));
        return true;
      },
    );
  }
  assert.equal(redactSecrets("Bearer abcdefghijklmnopqrstuvwxyz123456"), "[REDACTED]");
});

test("executions.wait polls until terminal status and fetches full detail", async () => {
  const statuses = ["queued", "running", "completed"];
  let idx = 0;
  const observed = [];

  const client = new FlyMyAI({
    apiKey: "fly-poll-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith("/status/")) {
        const s = statuses[Math.min(idx, statuses.length - 1)];
        idx += 1;
        return jsonResponse({ status: s });
      }
      if (u.endsWith("/executions/exec_99/")) {
        return jsonResponse({ id: "exec_99", status: "completed", agent_result: { answer: 42 } });
      }
      return jsonResponse({}, 404);
    },
  });

  const detail = await client.executions.wait("exec_99", {
    pollIntervalMs: 50,
    timeoutMs: 5000,
    onStatus: (s) => observed.push(s.status),
  });

  assert.equal(detail.status, "completed");
  assert.deepEqual(detail.agent_result, { answer: 42 });
  assert.deepEqual(observed, ["queued", "running", "completed"]);
});

test("executions.wait throws FlyMyAITimeoutError when deadline exceeded", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-timeout-key-1234567890",
    fetch: async () => jsonResponse({ status: "running" }),
  });

  await assert.rejects(
    () => client.executions.wait("exec_slow", { pollIntervalMs: 50, timeoutMs: 110 }),
    FlyMyAITimeoutError,
  );
});

test("executions.wait respects AbortSignal", async () => {
  const ac = new AbortController();
  let calls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-abort-key-1234567890",
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => ac.abort(new Error("user_cancelled")), 15);
      }
      return jsonResponse({ status: "running" });
    },
  });

  await assert.rejects(
    () => client.executions.wait("exec_abort", { pollIntervalMs: 100, signal: ac.signal }),
    /user_cancelled/,
  );
});

test("files.upload sends multipart FormData and handles 204 DELETE", async () => {
  let sawFormData = false;
  let sawDelete = false;
  const client = new FlyMyAI({
    apiKey: "fly-files-key-1234567890",
    fetch: async (url, init) => {
      if (String(url).endsWith("/api/v1/agents/files/")) {
        sawFormData = init.body instanceof FormData;
        return jsonResponse({ external_id: "file_123" }, 201);
      }
      if (init.method === "DELETE") {
        sawDelete = true;
        return new Response(null, { status: 204 });
      }
      return jsonResponse({}, 404);
    },
  });

  const uploaded = await client.files.upload(new TextEncoder().encode("hello"), "note.txt");
  assert.equal(sawFormData, true);
  assert.equal(uploaded.external_id, "file_123");

  const deleted = await client.mcpResourceSets.remove("rs_1");
  assert.equal(sawDelete, true);
  assert.equal(deleted, undefined);
});
