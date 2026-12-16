import test from "node:test";
import assert from "node:assert/strict";
import { asSchema, generateText } from "ai";

import { FlyMyAI, FlyMyAIValidationError } from "../packages/sdk/dist/index.js";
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
      return mockJsonResponse({ token: "fmsb1.scoped", calls: ["db", "cache", "agent"] });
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
  assert.equal((await sb.connect()).token, "fmsb1.scoped");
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
