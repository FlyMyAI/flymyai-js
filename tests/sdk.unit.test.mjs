import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import {
  FlyMyAI,
  FlyMyAIApprovalRequiredError,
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

test("API key is hidden in private fields and never leaks in inspect/keys/errors", async () => {
  const secretKey = "fly-hidden-private-key-987654321";
  const client = new FlyMyAI({
    apiKey: secretKey,
    maxRetries: 0,
    fetch: async () =>
      jsonResponse({ detail: `Bad token ${secretKey}`, nested: { raw: secretKey } }, 401),
  });

  assert.ok(!inspect(client, { depth: 5 }).includes(secretKey));
  assert.ok(!JSON.stringify(client).includes(secretKey));
  assert.equal("getGatewayAuthHeaders" in client, false);

  await assert.rejects(
    () => client.me(),
    (err) => {
      assert.ok(err instanceof FlyMyAIAuthError);
      assert.ok(!err.message.includes(secretKey));
      assert.ok(!JSON.stringify(err.details).includes(secretKey));
      return true;
    },
  );
});

test("deployments.run sends X-API-KEY, redirect: error, auto Idempotency-Key, and attaches key on error", async () => {
  const seen = [];
  const client = new FlyMyAI({
    apiKey: "fly-unit-secret-key-999999",
    maxRetries: 0,
    fetch: async (url, init) => {
      seen.push({ url: String(url), init });
      if (seen.length === 1) {
        return jsonResponse({ id: "exec_1", status: "running" }, 202);
      }
      return jsonResponse({ detail: "upstream boom" }, 503);
    },
  });

  const res = await client.deployments.run("dep_abc", {
    external_user_id: "cust_42",
    variables: { domain: "linear.app" },
  });

  assert.equal(res.id, "exec_1");
  assert.equal(seen[0].url, "https://backend.flymy.ai/api/v1/agents/deployments/dep_abc/run/");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.redirect, "error");
  const headers = new Headers(seen[0].init.headers);
  assert.equal(headers.get("x-api-key"), "fly-unit-secret-key-999999");
  assert.match(headers.get("idempotency-key") ?? "", /^fmts-/);

  // When an auto-generated Idempotency-Key request fails, err.idempotencyKey exposes the exact key sent.
  await assert.rejects(
    () => client.deployments.run("dep_abc", { external_user_id: "cust_42" }),
    (err) => {
      assert.ok(err instanceof FlyMyAIError);
      const sentKey = new Headers(seen[1].init.headers).get("idempotency-key");
      assert.ok(sentKey && sentKey.startsWith("fmts-"));
      assert.equal(err.idempotencyKey, sentKey);
      return true;
    },
  );
});

test("rejects path traversal segments and invalid Idempotency-Key", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-unit-key-1234567890",
    fetch: async () => jsonResponse({}),
  });
  for (const bad of ["", " ", ".", "..", "a/b", "a\\b"]) {
    assert.throws(() => client.deployments.get(bad), FlyMyAIError);
  }
  await assert.rejects(
    () =>
      client.tools.call(
        { tool: "keenable", action: "keenable_search", arguments: { query: "test" } },
        { idempotencyKey: "bad key with spaces" },
      ),
    FlyMyAIError,
  );
});

test("me({ authOnly: true }) sends auth_only=1 and retries on 429/503/409 respecting x-should-retry and retry-after-ms", async () => {
  let attempts = 0;
  const urls = [];
  const client = new FlyMyAI({
    apiKey: "fly-retry-key-1234567890",
    maxRetries: 3,
    retryBaseDelayMs: 10,
    retryMaxDelayMs: 15,
    fetch: async (url) => {
      urls.push(String(url));
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ detail: "Too many requests" }, 429, {
          "retry-after-ms": "25",
        });
      }
      if (attempts === 2) {
        return jsonResponse({ detail: "Transient conflict" }, 409);
      }
      if (attempts === 3) {
        return jsonResponse({ detail: "Explicit retry on 400" }, 400, {
          "x-should-retry": "true",
        });
      }
      return jsonResponse({ ok: true }, 200);
    },
  });

  const t0 = Date.now();
  const out = await client.me({ authOnly: true });
  const elapsed = Date.now() - t0;
  assert.deepEqual(out, { ok: true });
  assert.equal(attempts, 4);
  assert.ok(urls[0].endsWith("/api/v1/agents/me/?auth_only=1"));
  // retry-after-ms=25 was NOT clamped down to retryMaxDelayMs=15
  assert.ok(elapsed >= 20, `Expected retry-after-ms >= 25ms to be respected, elapsed=${elapsed}ms`);
});

test("does NOT retry when x-should-retry: false, retry_safe: false, or final conflict code", async () => {
  for (const [status, body, headers] of [
    [503, { detail: "Permanent maintenance" }, { "x-should-retry": "false" }],
    [500, { detail: "Non-idempotent", retry_safe: false }, {}],
    [409, { detail: "Key reused", code: "idempotency_key_reused" }, {}],
    [409, { detail: "Outcome unknown", code: "tool_outcome_unknown" }, {}],
  ]) {
    let attempts = 0;
    const client = new FlyMyAI({
      apiKey: "fly-noretry-key-1234567890",
      maxRetries: 3,
      retryBaseDelayMs: 10,
      fetch: async () => {
        attempts += 1;
        return jsonResponse(body, status, headers);
      },
    });

    await assert.rejects(() => client.me(), (err) => {
      assert.ok(err instanceof FlyMyAIError);
      assert.equal(err.status, status);
      assert.equal(err.shouldRetry, false);
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test("maps 401/402/403(insufficient_funds)/404/409/429/400 to typed error classes and redacts secrets", async () => {
  const secretKey = "fly-super-secret-value-123456789";
  const cases = [
    [400, {}, FlyMyAIValidationError],
    [401, {}, FlyMyAIAuthError],
    [402, {}, FlyMyAIBalanceError],
    [403, { "x-flymy-error": "insufficient_funds" }, FlyMyAIBalanceError],
    [403, {}, FlyMyAIAuthError],
    [404, {}, FlyMyAINotFoundError],
    [409, {}, FlyMyAIConflictError],
    [429, {}, FlyMyAIRateLimitError],
  ];

  for (const [status, extraHeaders, ErrClass] of cases) {
    const client = new FlyMyAI({
      apiKey: secretKey,
      maxRetries: 0,
      fetch: async () =>
        jsonResponse({ detail: `Rejected request for ${secretKey}` }, status, {
          "x-request-id": "req_xyz",
          ...extraHeaders,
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

test("timeoutMs and signal remain active while reading a slow response body and never retry after 200", async () => {
  let calls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-body-timeout-1234567890",
    maxRetries: 2,
    timeoutMs: 120,
    fetch: async (_url, init) => {
      calls += 1;
      const stream = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener("abort", () => {
            controller.error(init.signal.reason ?? new Error("aborted"));
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  await assert.rejects(
    () => client.me(),
    (err) => err instanceof FlyMyAITimeoutError && err.shouldRetry === false,
  );
  assert.equal(calls, 1, "Must never retry after HTTP 200 headers arrived");
});

test("executions.wait polls with view=bounded_v1, handles archived/poll_complete, and separates waitTimeoutMs from timeoutMs", async () => {
  const urls = [];
  const statuses = [
    { status: "pending", is_settled: false, poll_complete: false },
    { status: "running", is_settled: false, poll_complete: true, control: { status: "awaiting_approval" } },
  ];
  let idx = 0;
  const observed = [];

  const client = new FlyMyAI({
    apiKey: "fly-poll-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("/status/")) {
        const s = statuses[Math.min(idx, statuses.length - 1)];
        idx += 1;
        return jsonResponse(s);
      }
      if (u.endsWith("/executions/exec_99/")) {
        return jsonResponse({ id: "exec_99", status: "running", agent_result: null });
      }
      return jsonResponse({}, 404);
    },
  });

  const detail = await client.executions.wait("exec_99", {
    pollIntervalMs: 50,
    waitTimeoutMs: 5000,
    timeoutMs: 1000,
    stopOnApprovalWait: true,
    onStatus: (s) => observed.push(s.status),
  });

  assert.equal(detail.id, "exec_99");
  assert.ok(urls[0].includes("view=bounded_v1"));
  assert.deepEqual(observed, ["pending", "running"]);

  // Default stopOnApprovalWait: false keeps waiting past owner-approval poll_complete until settled.
  let approvalPolls = 0;
  const approvalClient = new FlyMyAI({
    apiKey: "fly-poll-key-1234567890",
    fetch: async (url) => {
      if (String(url).includes("/status/")) {
        approvalPolls += 1;
        if (approvalPolls === 1) {
          return jsonResponse({ status: "running", is_settled: false, poll_complete: true });
        }
        return jsonResponse({ status: "completed", is_settled: true, poll_complete: true });
      }
      return jsonResponse({ id: "exec_appr", status: "completed", agent_result: { ok: true } });
    },
  });
  const settledAfterApproval = await approvalClient.executions.wait("exec_appr", {
    pollIntervalMs: 50,
  });
  assert.equal(approvalPolls, 2);
  assert.equal(settledAfterApproval.status, "completed");

  // Also verify archived status settles immediately.
  const archivedClient = new FlyMyAI({
    apiKey: "fly-poll-key-1234567890",
    fetch: async (url) => {
      if (String(url).includes("/status/")) {
        return jsonResponse({ status: "archived" });
      }
      return jsonResponse({ id: "exec_arch", status: "archived", agent_result: null });
    },
  });
  const arch = await archivedClient.executions.wait("exec_arch", { pollIntervalMs: 50 });
  assert.equal(arch.status, "archived");
});

test("executions.wait throws FlyMyAITimeoutError when waitTimeoutMs deadline exceeded", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-timeout-key-1234567890",
    fetch: async () => jsonResponse({ status: "running", is_settled: false, poll_complete: false }),
  });

  await assert.rejects(
    () => client.executions.wait("exec_slow", { pollIntervalMs: 50, waitTimeoutMs: 110 }),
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
      return jsonResponse({ status: "running", is_settled: false, poll_complete: false });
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

test("executions.wait fails fast on awaiting_approval and runAndWait timeout is non-retryable with executionId and idempotencyKey (N6)", async () => {
  // 1) awaiting_approval fails fast with FlyMyAIApprovalRequiredError (shouldRetry: false)
  let approvalPolls = 0;
  const approvalClient = new FlyMyAI({
    apiKey: "fly-n6-key-1234567890",
    fetch: async (url) => {
      if (String(url).includes("/status/")) {
        approvalPolls += 1;
        return jsonResponse({
          status: "running",
          is_settled: false,
          poll_complete: true,
          control: { status: "awaiting_approval", owner_review_path: "/approvals/1" },
        });
      }
      return jsonResponse({ id: "exec_appr_1", status: "running" });
    },
  });
  await assert.rejects(
    () =>
      approvalClient.executions.wait("exec_appr_1", {
        pollIntervalMs: 50,
        idempotencyKey: "key-appr-1",
      }),
    (err) => {
      assert.ok(err instanceof FlyMyAIApprovalRequiredError);
      assert.equal(err.shouldRetry, false);
      assert.equal(err.code, "awaiting_approval");
      assert.equal(err.executionId, "exec_appr_1");
      assert.equal(err.idempotencyKey, "key-appr-1");
      return true;
    },
  );
  assert.equal(approvalPolls, 1);

  // 2) runAndWait timeout sets shouldRetry: false and attaches both executionId and the run's Idempotency-Key.
  let submittedKey = "";
  const timeoutClient = new FlyMyAI({
    apiKey: "fly-n6-timeout-key-123456",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("/run/")) {
        submittedKey = new Headers(init.headers).get("Idempotency-Key") ?? "";
        return jsonResponse({ id: "exec_slow_9", status: "running" });
      }
      if (u.includes("/status/")) {
        return jsonResponse({ status: "running", is_settled: false, poll_complete: false });
      }
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () =>
      timeoutClient.deployments.runAndWait(
        "dep_slow",
        { external_user_id: "u1" },
        { pollIntervalMs: 50, waitTimeoutMs: 120 },
      ),
    (err) => {
      assert.ok(err instanceof FlyMyAITimeoutError);
      assert.equal(err.shouldRetry, false);
      assert.ok(submittedKey.startsWith("fmts-"));
      assert.equal(err.idempotencyKey, submittedKey);
      assert.equal(err.details.executionId, "exec_slow_9");
      return true;
    },
  );

  // 3) Invalid waitTimeoutMs rejected immediately.
  await assert.rejects(
    () => approvalClient.executions.wait("exec_appr_1", { waitTimeoutMs: Infinity }),
    FlyMyAIError,
  );
});
