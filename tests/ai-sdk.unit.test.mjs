import assert from "node:assert/strict";
import test from "node:test";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import {
  BUILTIN_INSTANT_TOOL_KEYS,
  createFlyMyAIConnectHandler,
  createFlyMyAINextHandler,
  findMissingSlots,
  flymyaiInstantTool,
  flymyaiInstantTools,
  getFlyMyAIGatewayConfig,
  parseFlyMyCostHeader,
} from "../packages/ai-sdk/dist/index.js";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("flymyaiInstantTools builds AI SDK v4/v5/v6 compatible definitions and invokes custom-tools/call", async () => {
  const calls = [];
  const client = new FlyMyAI({
    apiKey: "fly-aisdk-key-1234567890",
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init.method, body: JSON.parse(String(init.body)) });
      return jsonResponse({ ok: true, items: ["linear.app"] });
    },
  });

  const tools = flymyaiInstantTools(client, ["keenable_search", "firecrawl_scrape", "dataforseo_serp"]);
  assert.equal(BUILTIN_INSTANT_TOOL_KEYS.length, 8);
  assert.deepEqual(tools.keenable_search.inputSchema, tools.keenable_search.parameters);
  assert.deepEqual(tools.firecrawl_scrape.inputSchema.required, ["url"]);

  await tools.dataforseo_serp.execute({ keyword: "issue tracker" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://backend.flymy.ai/api/v1/agents/custom-tools/call/");
  assert.deepEqual(calls[0].body, {
    tool: "dataforseo",
    action: "dataforseo_serp_google_organic_live",
    arguments: {
      keyword: "issue tracker",
      location_name: "United States",
      language_name: "English",
    },
  });

  const custom = flymyaiInstantTool(client, {
    name: "custom_pdf",
    toolkit: "text_to_pdf",
    action: "create_pdf",
    description: "Create PDF",
    inputSchema: { type: "object", properties: { markdown: { type: "string" } }, required: ["markdown"] },
    connectionId: "conn_1",
  });
  await custom.execute({ markdown: "# Hi" });
  assert.equal(calls[1].body.connection_id, "conn_1");
});

test("getFlyMyAIGatewayConfig builds exact OpenAI/Anthropic/Google URLs and parses cost header", () => {
  const openaiCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "openai",
  });
  assert.equal(openaiCfg.baseURL, "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/openai/v1");
  assert.equal(openaiCfg.headers["X-API-KEY"], "fly-gw-key-1234567890");

  const anthropicCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "anthropic",
  });
  assert.equal(anthropicCfg.baseURL, "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/anthropic");

  const googleCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/gemini-4-hydrogen",
    protocol: "google",
  });
  assert.equal(googleCfg.baseURL, "https://api.flymy.ai/api/v1/flymyai/gemini-4-hydrogen/google");

  assert.throws(() =>
    getFlyMyAIGatewayConfig({ apiKey: "fly-k", endpointId: "invalid-no-slash", protocol: "openai" }),
  );

  assert.equal(parseFlyMyCostHeader(new Headers({ "x-flymy-cost-usd": "0.00214" })), 0.00214);
  assert.equal(parseFlyMyCostHeader({ "x-flymy-cost-usd": "0.0" }), 0);
  assert.equal(parseFlyMyCostHeader({}), null);
});

test("findMissingSlots ignores optional and connectionless requirements", () => {
  const missing = findMissingSlots({
    deployment: {},
    active_version: null,
    candidate_version: null,
    requirements: [
      { slot: "gmail", toolkit_slug: "gmail", cardinality: "exactly_one", requires_connection: true },
      { slot: "slack", toolkit_slug: "slack", cardinality: "one_or_more", requires_connection: true },
      { slot: "optional_notion", toolkit_slug: "notion", cardinality: "zero_or_one", requires_connection: true },
      { slot: "platform_search", toolkit_slug: "keenable", cardinality: "exactly_one", requires_connection: false },
    ],
    principals: [],
    connections: [],
    bindings: [{ slot: "slack", connections: ["conn_slack_1"] }],
  });

  assert.deepEqual(missing, [{ slot: "gmail", toolkitSlug: "gmail", cardinality: "exactly_one" }]);
});

test("createFlyMyAINextHandler enforces fail-closed 401 and auto connect_required flow", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-next-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment: { public_id: "dep_1" },
          active_version: null,
          candidate_version: null,
          requirements: [{ slot: "gmail", toolkit_slug: "gmail", cardinality: "exactly_one", requires_connection: true }],
          principals: [],
          connections: [],
          bindings: [],
        });
      }
      if (u.includes("/connect-session/")) {
        return jsonResponse(
          { redirect_url: "https://app.flymy.ai/connect/tok_1", expires_at: "2026-12-11T21:00:00Z", provider: "composio" },
          201,
        );
      }
      return jsonResponse({}, 404);
    },
  });

  const handler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_1",
    getExternalUserId: (req) => req.headers.get("x-customer-id"),
  });

  const unauthRes = await handler(new Request("https://app.local/api/agent", { method: "POST", body: "{}" }));
  assert.equal(unauthRes.status, 401);

  const connectRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "x-customer-id": "cust_7", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "Summarize inbox" }),
    }),
  );
  assert.equal(connectRes.status, 200);
  const payload = await connectRes.json();
  assert.equal(payload.status, "connect_required");
  assert.equal(payload.connect_sessions.gmail.redirect_url, "https://app.flymy.ai/connect/tok_1");
});

test("createFlyMyAINextHandler returns JSON or Vercel AI SDK UI Stream v1 with itemized cost", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-stream-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment: { public_id: "dep_2" },
          active_version: null,
          candidate_version: null,
          requirements: [],
          principals: [],
          connections: [],
          bindings: [],
        });
      }
      if (u.endsWith("/run/")) {
        return jsonResponse({ id: "exec_77", status: "running" }, 202);
      }
      if (u.endsWith("/status/")) {
        return jsonResponse({ status: "completed" });
      }
      if (u.endsWith("/executions/exec_77/")) {
        return jsonResponse({
          id: "exec_77",
          status: "completed",
          agent_result: { response: "Linear plans start at $0, $10, and $16." },
        });
      }
      if (u.endsWith("/prices/")) {
        return jsonResponse({
          id: "exec_77",
          run_seq: 1,
          billing_settled: true,
          tool_calls: [],
          llm_usage: [],
          total_price: "0.0021",
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const handler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_2",
    getExternalUserId: () => "cust_88",
    waitOptions: { pollIntervalMs: 50 },
  });

  // 1) JSON mode
  const jsonRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain: "linear.app" }),
    }),
  );
  assert.equal(jsonRes.status, 200);
  const data = await jsonRes.json();
  assert.equal(data.execution_id, "exec_77");
  assert.equal(data.text, "Linear plans start at $0, $10, and $16.");
  assert.equal(data.prices.total_price, "0.0021");

  // 2) Vercel AI SDK UI Stream v1 mode
  const sseRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ domain: "linear.app", stream: true }),
    }),
  );
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const rawSse = await sseRes.text();
  const frames = rawSse
    .trim()
    .split("\n\n")
    .map((line) => line.replace(/^data:\s*/, ""));
  assert.equal(frames[frames.length - 1], "[DONE]");
  const parsed = frames.slice(0, -1).map((f) => JSON.parse(f));
  assert.deepEqual(
    parsed.map((e) => e.type),
    ["start", "start-step", "text-start", "text-delta", "text-end", "data-flymy-cost", "finish-step", "finish"],
  );
  assert.equal(parsed[3].delta, "Linear plans start at $0, $10, and $16.");
  assert.equal(parsed[5].data.totalPriceUsd, "0.0021");
});

test("createFlyMyAIConnectHandler validates auth and slot", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-connect-key-1234567890",
    fetch: async () =>
      jsonResponse({ redirect_url: "https://app.flymy.ai/connect/abc", expires_at: "2026-12-11T21:15:00Z", provider: "composio" }, 201),
  });

  const handler = createFlyMyAIConnectHandler({
    client,
    deploymentId: "dep_3",
    getExternalUserId: (req) => req.headers.get("x-customer-id"),
  });

  const r401 = await handler(new Request("https://app.local/api/connect", { method: "POST", body: "{}" }));
  assert.equal(r401.status, 401);

  const r400 = await handler(
    new Request("https://app.local/api/connect", {
      method: "POST",
      headers: { "x-customer-id": "cust_1", "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(r400.status, 400);

  const r201 = await handler(
    new Request("https://app.local/api/connect", {
      method: "POST",
      headers: { "x-customer-id": "cust_1", "content-type": "application/json" },
      body: JSON.stringify({ slot: "gmail", alias: "work" }),
    }),
  );
  assert.equal(r201.status, 201);
  const body = await r201.json();
  assert.equal(body.redirect_url, "https://app.flymy.ai/connect/abc");
});
