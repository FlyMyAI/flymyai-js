import test from "node:test";
import assert from "node:assert/strict";
import { asSchema, generateText } from "ai";

import {
  FlyMyAI,
  FlyMyAIError,
  FlyMyAITimeoutError,
  FlyMyAIValidationError,
} from "../packages/sdk/dist/index.js";
import {
  VERCEL_AI_SCHEMA_SYMBOL,
  VERCEL_AI_VALIDATOR_SYMBOL,
  flymyaiSandboxTools,
} from "../packages/ai-sdk/dist/index.js";

function mockJsonResponse(body, status = 200) {
  // Real Django SandboxActionView wraps every 2xx action payload in { output: ... }.
  const wire = status >= 200 && status < 300 ? { output: body } : body;
  return new Response(JSON.stringify(wire), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("FlyMySandbox end-to-end Fluid CPU/GPU lifecycle, files, snapshots, desktop, and app connect", async () => {
  const calls = [];
  const leaseId = "11111111-2222-3333-4444-555555555555";
  let statusPolls = 0;

  const customFetch = async (url, init) => {
    const parsed = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const headers = new Headers(init?.headers);
    calls.push({ path: parsed.pathname, body, idempotencyKey: headers.get("Idempotency-Key") });

    if (parsed.pathname.endsWith("/sandbox_create/")) {
      return mockJsonResponse({ sandbox: leaseId, status: "starting", provider: "broker-sandbox" });
    }
    if (parsed.pathname.endsWith("/sandbox_status/")) {
      statusPolls += 1;
      return mockJsonResponse({ sandbox: leaseId, status: statusPolls >= 2 ? "running" : "starting" });
    }
    if (parsed.pathname.endsWith("/sandbox_command/")) {
      return mockJsonResponse({
        exitCode: 0,
        stdout: "trained ok\n",
        stderr: "",
        oomDetected: true,
        autoResized: true,
        resizedTo: { cpu: 4, ram_gb: 8, live: true },
      });
    }
    if (parsed.pathname.endsWith("/sandbox_write_file/")) {
      return mockJsonResponse({ path: body.input.path, size: 12, written: true });
    }
    if (parsed.pathname.endsWith("/sandbox_read_file/")) {
      return mockJsonResponse({
        path: body.input.path,
        encoding: "base64",
        content: Buffer.from("hello flymy\n").toString("base64"),
        size: 12,
      });
    }
    if (parsed.pathname.endsWith("/sandbox_resize/")) {
      return mockJsonResponse({ previous_cpu: 2, previous_ram_gb: 4, cpu: 8, ram_gb: 16, live: true });
    }
    if (parsed.pathname.endsWith("/sandbox_snapshot_create/")) {
      return mockJsonResponse({ id: "ckpt-1", ref: "vm/ckpt-1" });
    }
    if (parsed.pathname.endsWith("/sandbox_snapshot_list/")) {
      return mockJsonResponse({ snapshots: [{ id: "ckpt-1" }] });
    }
    if (parsed.pathname.endsWith("/sandbox_snapshot_restore/")) {
      return mockJsonResponse({ snapshot: "ckpt-1", restored: true });
    }
    if (parsed.pathname.endsWith("/sandbox_sleep/")) {
      return mockJsonResponse({ state: "sleeping" });
    }
    if (parsed.pathname.endsWith("/sandbox_resume/")) {
      return mockJsonResponse({ state: "running" });
    }
    if (parsed.pathname.endsWith("/sandbox_desktop/")) {
      return mockJsonResponse({ url: "https://desktop.flymy.ai/desktop/vm/?sig=abc", provisioning: false });
    }
    if (parsed.pathname.endsWith("/sandbox_connect/")) {
      return mockJsonResponse({
        connected: true,
        sdk_path: "/home/sandbox/.flymy/client.py",
        expires_at: "2026-12-16T18:00:00Z",
        calls: ["db", "cache", "agent"],
      });
    }
    if (parsed.pathname.endsWith("/sandbox_stop/")) {
      return mockJsonResponse({ sandbox: leaseId, status: "stopped" });
    }
    return mockJsonResponse({ error: "unexpected" }, 404);
  };

  const flymy = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: customFetch,
  });

  const sb = await flymy.sandboxes.create({
    app: "acme/studio",
    resource: "workspace.tool",
    ttlSeconds: 600,
    size: "small",
    gpu: { count: 1, memoryGb: 24 },
    fluidMaxRamGb: 16,
    idleSleepSeconds: 300,
    waitUntilReady: true,
    readyTimeoutMs: 5000,
  });
  assert.equal(sb.id, leaseId);
  assert.equal(calls[0].body.app, "acme/studio");
  assert.equal(calls[0].body.resource, "workspace.tool");
  assert.equal(calls[0].body.input.gpu_count, 1);
  assert.equal(calls[0].body.input.gpu_memory_gb, 24);
  assert.equal(calls[0].body.input.fluid_max_ram_gb, 16);
  assert.ok(calls[0].idempotencyKey, "write actions must auto-attach Idempotency-Key");

  const cmd = await sb.runCommand("python train.py", { autoResizeOnOOM: true, retryOnOOM: true });
  assert.equal(cmd.exitCode, 0);
  assert.equal(cmd.autoResized, true);

  await sb.writeFile("/workspace/hello.txt", "hello flymy\n");
  const rd = await sb.readFile("/workspace/hello.txt");
  assert.equal(rd.text(), "hello flymy\n");
  assert.equal(rd.size, 12);

  await assert.rejects(
    async () => sb.writeFile("/workspace/huge.bin", new Uint8Array(1024 * 1024 + 1)),
    FlyMyAIValidationError,
  );

  const resized = await sb.resize({ cpu: 8, ramGb: 16 });
  assert.equal(resized.ram_gb, 16);

  const snap = await sb.snapshot("ckpt-1");
  assert.equal(snap.id, "ckpt-1");
  assert.equal((await sb.listSnapshots()).snapshots.length, 1);
  assert.equal((await sb.restoreSnapshot("ckpt-1")).restored, true);

  assert.equal((await sb.sleep()).state, "sleeping");
  assert.equal((await sb.resume()).state, "running");
  assert.equal((await sb.desktop()).provisioning, false);
  const conn = await sb.connect();
  assert.equal(conn.connected, true);
  assert.deepEqual(conn.calls, ["db", "cache", "agent"]);
  assert.equal((await sb.stop()).status, "stopped");
});

test("flymyaiSandboxTools exposes Vercel AI SDK v4/v5/v6 compatible tools bound to an app", async () => {
  const leaseId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const seen = [];
  const flymy = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async (url, init) => {
      const parsed = new URL(String(url));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      seen.push({ path: parsed.pathname, body });
      if (parsed.pathname.endsWith("/sandbox_create/")) {
        return mockJsonResponse({ sandbox: leaseId, status: "running" });
      }
      if (parsed.pathname.endsWith("/sandbox_command/")) {
        return mockJsonResponse({ exitCode: 0, stdout: "ok" });
      }
      if (parsed.pathname.endsWith("/sandbox_read_file/")) {
        return mockJsonResponse({
          path: "/workspace/a.txt",
          encoding: "base64",
          content: Buffer.from("abc").toString("base64"),
          size: 3,
        });
      }
      return mockJsonResponse({ ok: true });
    },
  });

  const tools = flymyaiSandboxTools(flymy, {
    app: "acme/big-app",
    resource: "computer.tool",
    defaultFluidMaxRamGb: 16,
    autoResizeOnOOM: true,
  });

  for (const tool of Object.values(tools)) {
    assert.equal(tool.inputSchema[VERCEL_AI_SCHEMA_SYMBOL], true);
    assert.equal(tool.inputSchema[VERCEL_AI_VALIDATOR_SYMBOL], true);
    assert.equal(tool.parameters[VERCEL_AI_SCHEMA_SYMBOL], true);
  }

  const created = await tools.sandbox_create.execute({ size: "small" });
  assert.equal(created.sandbox, leaseId);
  assert.equal(seen[0].body.input.fluid_max_ram_gb, 16);

  const ran = await tools.sandbox_run_command.execute({ sandbox: leaseId, command: "ls" });
  assert.equal(ran.exitCode, 0);
  assert.equal(seen[1].body.input.auto_resize_on_oom, true);

  const readRes = await tools.sandbox_read_file.execute({ sandbox: leaseId, path: "/workspace/a.txt" });
  assert.equal(readRes.text, "abc");

  // Verify every tool schema resolves cleanly via real Vercel AI SDK asSchema()
  for (const [name, toolDef] of Object.entries(tools)) {
    const resolved = asSchema(toolDef.inputSchema);
    assert.equal(resolved.jsonSchema.additionalProperties, false, `${name} must forbid extra keys`);
  }

  // Run a REAL Vercel AI SDK generateText() loop executing sandbox_run_command with abortSignal
  const ac = new AbortController();
  const res = await generateText({
    model: {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-v3",
      supportedUrls: {},
      doGenerate: async () => ({
        content: [
          {
            type: "tool-call",
            toolCallId: "tc_sb_1",
            toolName: "sandbox_run_command",
            input: JSON.stringify({ sandbox: leaseId, command: "pytest -q" }),
          },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 8, text: 8, reasoning: 0 },
        },
        warnings: [],
      }),
    },
    prompt: "Run tests in the app sandbox",
    tools: { sandbox_run_command: tools.sandbox_run_command },
    abortSignal: ac.signal,
  });

  assert.equal(res.toolResults.length, 1);
  assert.equal(seen[seen.length - 1].path, "/api/v1/agents/apps/sandbox/sandbox_command/");
  assert.equal(seen[seen.length - 1].body.input.command, "pytest -q");
  assert.equal(seen[seen.length - 1].body.input.auto_resize_on_oom, true);
});

test("P1-01/02/03/04/05/06/07 & P2/P3 audit regressions in SDK + Vercel AI tools", async () => {
  const leaseId = "22222222-3333-4444-5555-666666666666";

  // 1. P1-01: String-valued booleans ("false") rejected by runtime validator with ZERO HTTP requests.
  let httpCalls = 0;
  const zeroHttpClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async () => {
      httpCalls += 1;
      return mockJsonResponse({});
    },
  });
  const strictTools = flymyaiSandboxTools(zeroHttpClient, {
    app: "acme/app",
    resource: "workspace.tool",
    runId: "run-1",
    strictSchemas: true,
  });

  // Strict schema mode marks all properties required and nullable for optional ones.
  assert.deepEqual(
    strictTools.sandbox_run_command.rawSchema.required,
    Object.keys(strictTools.sandbox_run_command.rawSchema.properties),
  );

  // Direct execute rejects string "false" for boolean.
  await assert.rejects(
    async () =>
      strictTools.sandbox_run_command.execute({
        sandbox: leaseId,
        command: "rm -rf /tmp/x",
        auto_resize_on_oom: "false",
        retry_on_oom: "false",
      }),
    FlyMyAIValidationError,
  );
  // Direct execute rejects retry_on_oom: true when allowCommandReplayOnOOM is not enabled.
  await assert.rejects(
    async () =>
      strictTools.sandbox_run_command.execute({
        sandbox: leaseId,
        command: "python train.py",
        auto_resize_on_oom: true,
        retry_on_oom: true,
      }),
    FlyMyAIValidationError,
  );
  // generateText with malformed boolean input from model produces ZERO HTTP calls
  // (AI SDK v6 catches schema validation errors into invalid tool calls without calling execute; v4/v5 reject).
  try {
    const genRes = await generateText({
      model: {
        specificationVersion: "v3",
        provider: "mock",
        modelId: "mock-v3",
        supportedUrls: {},
        doGenerate: async () => ({
          content: [
            {
              type: "tool-call",
              toolCallId: "tc_bad_bool",
              toolName: "sandbox_run_command",
              input: JSON.stringify({
                sandbox: leaseId,
                command: "echo hi",
                retry_on_oom: "false",
              }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_use" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
      },
      prompt: "run",
      tools: { sandbox_run_command: strictTools.sandbox_run_command },
    });
    assert.equal(genRes.toolResults.length, 0, "Malformed input must not produce a tool execution result");
  } catch {
    // Rejecting is also acceptable behavior across AI SDK versions.
  }
  assert.equal(httpCalls, 0, "Malformed model tool arguments must never reach HTTP transport");

  // 2. P1-02: call_outcome_unknown and nested details.retry_safe=false stop retries immediately (1 attempt).
  let conflictAttempts = 0;
  const conflictClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    maxRetries: 2,
    retryBaseDelayMs: 10,
    fetch: async () => {
      conflictAttempts += 1;
      return new Response(
        JSON.stringify({ code: "call_outcome_unknown", details: { retry_safe: false } }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    },
  });
  await assert.rejects(
    () => conflictClient.sandboxes.get("acme/app", "workspace.tool", leaseId).runCommand("echo 1"),
    (err) => err instanceof FlyMyAIError && err.shouldRetry === false && err.code === "call_outcome_unknown",
  );
  assert.equal(conflictAttempts, 1);

  // 3. P1-03: Deterministic idempotency key across replayed tool calls with same (runId, toolCallId).
  const seenKeys = [];
  const replayClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async (_url, init) => {
      seenKeys.push(new Headers(init?.headers).get("Idempotency-Key"));
      return mockJsonResponse({ exitCode: 0, stdout: "ok" });
    },
  });
  const replayToolsA = flymyaiSandboxTools(replayClient, { app: "acme/app", resource: "workspace.tool", runId: "run-42" });
  const replayToolsB = flymyaiSandboxTools(replayClient, { app: "acme/app", resource: "workspace.tool", runId: "run-99" });
  await replayToolsA.sandbox_run_command.execute({ sandbox: leaseId, command: "ls" }, { toolCallId: "tc-1" });
  await replayToolsA.sandbox_run_command.execute({ sandbox: leaseId, command: "ls" }, { toolCallId: "tc-1" });
  await replayToolsB.sandbox_run_command.execute({ sandbox: leaseId, command: "ls" }, { toolCallId: "tc-1" });
  assert.equal(seenKeys[0], seenKeys[1], "Replaying same (runId, toolCallId) must reuse identical key");
  assert.notEqual(seenKeys[0], seenKeys[2], "Different runId must derive distinct key");

  // 4. P1-04: Reject empty idempotencyKey and duplicate case-insensitive header vs option.
  await assert.rejects(
    () => replayClient.sandboxes.get("acme/app", "workspace.tool", leaseId).runCommand("ls", { idempotencyKey: "" }),
    FlyMyAIValidationError,
  );
  await assert.rejects(
    () =>
      replayClient.sandboxes.get("acme/app", "workspace.tool", leaseId).runCommand("ls", {
        idempotencyKey: "k1",
        headers: { "idempotency-key": "k2" },
      }),
    FlyMyAIValidationError,
  );

  // 5. P1-05 & P2-01: create({ waitUntilReady: true }) validates readyTimeoutMs pre-create AND
  // preserves lease ID + create key + shouldRetry:false on readiness timeout.
  let createCalls = 0;
  const timeoutClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p.endsWith("/sandbox_create/")) {
        createCalls += 1;
        return mockJsonResponse({ sandbox: leaseId, status: "pending" });
      }
      await new Promise((r) => setTimeout(r, 30));
      return mockJsonResponse({ sandbox: leaseId, status: "starting" });
    },
  });
  await assert.rejects(
    () =>
      timeoutClient.sandboxes.create({
        app: "acme/app",
        resource: "workspace.tool",
        waitUntilReady: true,
        readyTimeoutMs: 10,
      }),
    FlyMyAIError,
  );
  assert.equal(createCalls, 0, "Invalid readyTimeoutMs must fail BEFORE sandbox_create");

  await assert.rejects(
    () =>
      timeoutClient.sandboxes.create(
        {
          app: "acme/app",
          resource: "workspace.tool",
          waitUntilReady: true,
          readyTimeoutMs: 120,
          readyIntervalMs: 50,
        },
        { idempotencyKey: "create-key-1" },
      ),
    (err) =>
      err instanceof FlyMyAITimeoutError &&
      err.shouldRetry === false &&
      err.idempotencyKey === "create-key-1" &&
      err.details?.sandbox === leaseId,
  );

  // 6. P1-06 & P2-05: Malformed 2xx JSON / invalid base64 / mismatched size throw non-retryable FlyMyAIError.
  const badRespClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async (url) => {
      if (String(url).includes("sandbox_read_file")) {
        return mockJsonResponse({ path: "/a", encoding: "base64", content: "!!!not-base64!!!", size: 5 });
      }
      return new Response("not json", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await assert.rejects(
    () => badRespClient.sandboxes.get("acme/app", "workspace.tool", leaseId).runCommand("echo 1"),
    (err) => err instanceof FlyMyAIError && err.code === "invalid_sandbox_response" && err.shouldRetry === false,
  );
  await assert.rejects(
    () => badRespClient.sandboxes.get("acme/app", "workspace.tool", leaseId).readFile("/a"),
    (err) => err instanceof FlyMyAIError && err.code === "invalid_sandbox_response" && err.shouldRetry === false,
  );

  // 7. P1-07 & P2-02: pending -> starting -> running AI tool lifecycle + status/wait/command_status tools + read retry on 503.
  let statusHits = 0;
  const lifecycleClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    maxRetries: 2,
    retryBaseDelayMs: 10,
    fetch: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p.endsWith("/sandbox_create/")) {
        return mockJsonResponse({ sandbox: leaseId, status: "pending" });
      }
      if (p.endsWith("/sandbox_status/")) {
        statusHits += 1;
        if (statusHits === 1) {
          return new Response(JSON.stringify({ detail: "transient" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return mockJsonResponse({ sandbox: leaseId, status: statusHits >= 3 ? "running" : "starting" });
      }
      if (p.endsWith("/sandbox_command_status/")) {
        return mockJsonResponse({ processId: 77, status: "exited", exitCode: 0, stdout: "done" });
      }
      return mockJsonResponse({ exitCode: 0, stdout: "ok" });
    },
  });
  const lifecycleTools = flymyaiSandboxTools(lifecycleClient, {
    app: "acme/app",
    resource: "workspace.tool",
    defaultReadyTimeoutMs: 5000,
  });
  const readySummary = await lifecycleTools.sandbox_create.execute({ size: "small" });
  assert.equal(readySummary.status, "running");
  assert.ok(statusHits >= 3, "Status poll must retry transient 503 and wait through starting -> running");
  const procRes = await lifecycleTools.sandbox_command_status.execute({ sandbox: leaseId, process_id: 77 });
  assert.equal(procRes.exitCode, 0);

  // 8. P2-03: Interrupted 409 body with x-should-retry: false never retries.
  let interruptedHits = 0;
  const interruptedClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    maxRetries: 2,
    retryBaseDelayMs: 10,
    fetch: async () => {
      interruptedHits += 1;
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.error(new Error("socket reset mid-body"));
        },
      });
      return new Response(body, {
        status: 409,
        headers: { "content-type": "application/json", "x-should-retry": "false" },
      });
    },
  });
  await assert.rejects(
    () => interruptedClient.sandboxes.get("acme/app", "workspace.tool", leaseId).status(),
    (err) => err instanceof FlyMyAIError && err.status === 409 && err.shouldRetry === false,
  );
  assert.equal(interruptedHits, 1);

  // 9. P3-01 & P3-02: writeFile/resize return rejected Promises (not sync throw) & lastSummary is immutable.
  const sbHandle = lifecycleClient.sandboxes.get("acme/app", "workspace.tool", leaseId);
  const pResize = sbHandle.resize({});
  assert.ok(pResize instanceof Promise);
  await assert.rejects(pResize, FlyMyAIValidationError);
  const snapSum = sbHandle.lastSummary;
  assert.throws(() => {
    snapSum.status = "hacked";
  }, TypeError);

  // 10. Real AbortController cancellation stops polling immediately.
  const abortClient = new FlyMyAI({
    apiKey: "fly-test-key-0123456789abcdef",
    fetch: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
      }),
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("user cancelled")), 25);
  await assert.rejects(
    () => abortClient.sandboxes.get("acme/app", "workspace.tool", leaseId).waitUntilReady({ signal: ac.signal }),
    /user cancelled/,
  );
});
