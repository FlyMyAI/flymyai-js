import assert from "node:assert/strict";
import test from "node:test";
import { asSchema, generateText, readUIMessageStream } from "ai";
import { FlyMyAI, FlyMyAIError } from "../packages/sdk/dist/index.js";
import {
  BUILTIN_INSTANT_TOOL_KEYS,
  VERCEL_AI_SCHEMA_SYMBOL,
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

/** Simulated verified server-side session store (never trusts visitor headers). */
const VERIFIED_SESSIONS = new Map([
  ["sess_tok_cust_7", "cust_7"],
  ["sess_tok_cust_88", "cust_88"],
  ["sess_tok_cust_99", "cust_99"],
]);

function resolveVerifiedSession(req) {
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(/__Host-session=([^;]+)/);
  if (!match) {
    return null;
  }
  return VERIFIED_SESSIONS.get(match[1]) ?? null;
}

test("flymyaiInstantTools works directly inside real Vercel AI SDK generateText() with asSchema() and abortSignal", async () => {
  const calls = [];
  const client = new FlyMyAI({
    apiKey: "fly-aisdk-key-1234567890",
    fetch: async (url, init) => {
      calls.push({
        url: String(url),
        method: init.method,
        body: JSON.parse(String(init.body)),
        hasSignal: init.signal instanceof AbortSignal,
      });
      return jsonResponse({ ok: true, items: ["linear.app"] });
    },
  });

  const tools = flymyaiInstantTools(client, BUILTIN_INSTANT_TOOL_KEYS);
  assert.equal(BUILTIN_INSTANT_TOOL_KEYS.length, 8);

  // Verify every preset uses Vercel AI schema symbol, additionalProperties: false, and real backend names.
  for (const key of BUILTIN_INSTANT_TOOL_KEYS) {
    const def = tools[key];
    assert.equal(def.inputSchema[VERCEL_AI_SCHEMA_SYMBOL], true);
    assert.equal(def.inputSchema, def.parameters);
    const resolved = asSchema(def.inputSchema);
    assert.equal(resolved.jsonSchema.additionalProperties, false, `Preset ${key} must forbid extras`);
  }
  assert.equal(tools.keenable_fetch.action, "keenable_fetch");
  assert.ok("only_main_content" in tools.firecrawl_scrape.rawSchema.properties);
  assert.ok(!("onlyMainContent" in tools.firecrawl_scrape.rawSchema.properties));
  assert.ok("url" in tools.keenable_fetch.rawSchema.properties);

  // Run a REAL Vercel AI SDK generateText() invocation that executes a tool call and passes abortSignal.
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
            toolCallId: "tc_1",
            toolName: "dataforseo_serp",
            input: JSON.stringify({ keyword: "issue tracker" }),
          },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      }),
    },
    prompt: "Check SERP",
    tools: { dataforseo_serp: tools.dataforseo_serp },
    abortSignal: ac.signal,
  });

  assert.equal(res.toolResults.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://backend.flymy.ai/api/v1/agents/custom-tools/call/");
  assert.equal(calls[0].hasSignal, true);
  assert.deepEqual(calls[0].body, {
    tool: "dataforseo",
    action: "dataforseo_serp_google_organic_live",
    arguments: {
      keyword: "issue tracker",
      location_name: "United States",
      language_name: "English",
    },
  });

  // Verify abortSignal cancels execute() immediately when already aborted.
  const aborted = new AbortController();
  aborted.abort(new Error("ai_sdk_cancelled"));
  await assert.rejects(
    () => tools.keenable_search.execute({ query: "cancel me" }, { abortSignal: aborted.signal }),
    /ai_sdk_cancelled/,
  );

  // Verify custom instant tool forwards connection_id and execution_id.
  const custom = flymyaiInstantTool(client, {
    name: "custom_pdf",
    toolkit: "text_to_pdf",
    action: "create_pdf",
    description: "Create PDF",
    inputSchema: {
      type: "object",
      properties: { markdown: { type: "string" } },
      required: ["markdown"],
      additionalProperties: false,
    },
    connectionId: "conn_1",
    executionId: "exec_1",
  });
  await custom.execute({ markdown: "# Hi" });
  assert.equal(calls[1].body.connection_id, "conn_1");
  assert.equal(calls[1].body.execution_id, "exec_1");
});

test("getFlyMyAIGatewayConfig builds exact URLs without duplicate headers and rejects traversal", () => {
  const openaiCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "openai",
  });
  assert.deepEqual(openaiCfg, {
    baseURL: "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/openai/v1",
    apiKey: "fly-gw-key-1234567890",
  });
  assert.equal("headers" in openaiCfg, false);

  const anthropicCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "anthropic",
  });
  assert.equal(anthropicCfg.baseURL, "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/anthropic/v1");

  const googleCfg = getFlyMyAIGatewayConfig({
    apiKey: "fly-gw-key-1234567890",
    endpointId: "flymyai/gemini-4-hydrogen",
    protocol: "google",
  });
  assert.equal(googleCfg.baseURL, "https://api.flymy.ai/api/v1/flymyai/gemini-4-hydrogen/google");

  for (const badId of ["invalid-no-slash", "../secret", "flymyai/.."]) {
    assert.throws(() =>
      getFlyMyAIGatewayConfig({ apiKey: "fly-k", endpointId: badId, protocol: "openai" }),
    );
  }

  assert.equal(parseFlyMyCostHeader(new Headers({ "x-flymy-cost-usd": "0.00214" })), 0.00214);
  assert.equal(parseFlyMyCostHeader({ "x-flymy-cost-usd": "0.0" }), 0);
  assert.equal(parseFlyMyCostHeader({}), null);
});

// The getFlyMyAIGatewayConfig tests below are pure string and URL checks: no provider SDK is imported
// and nothing here reaches the network.
const GATEWAY_TEST_KEY = "fly-gw-key-1234567890";

test("getFlyMyAIGatewayConfig returns the exact baseURL and apiKey for each protocol", () => {
  const cases = [
    {
      protocol: "openai",
      endpointId: "flymyai/claude-haiku-5-5",
      baseURL: "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/openai/v1",
    },
    {
      protocol: "anthropic",
      endpointId: "flymyai/claude-haiku-5-5",
      baseURL: "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/anthropic/v1",
    },
    {
      protocol: "google",
      endpointId: "flymyai/gemini-4-hydrogen",
      baseURL: "https://api.flymy.ai/api/v1/flymyai/gemini-4-hydrogen/google",
    },
  ];
  for (const { protocol, endpointId, baseURL } of cases) {
    const cfg = getFlyMyAIGatewayConfig({ apiKey: GATEWAY_TEST_KEY, endpointId, protocol });
    assert.deepEqual(cfg, { baseURL, apiKey: GATEWAY_TEST_KEY }, protocol);
  }

  // The key is trimmed and nothing besides baseURL and apiKey is returned (no extra auth header).
  const padded = getFlyMyAIGatewayConfig({
    apiKey: `  ${GATEWAY_TEST_KEY}\n`,
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "anthropic",
  });
  assert.equal(padded.apiKey, GATEWAY_TEST_KEY);
  assert.deepEqual(Object.keys(padded).sort(), ["apiKey", "baseURL"]);
});

test("getFlyMyAIGatewayConfig honours a custom gatewayBaseUrl and strips trailing slashes and whitespace", () => {
  for (const gatewayBaseUrl of [
    "https://gateway.example.test",
    "https://gateway.example.test/",
    "https://gateway.example.test///",
    "  https://gateway.example.test/  ",
  ]) {
    const cfg = getFlyMyAIGatewayConfig({
      apiKey: GATEWAY_TEST_KEY,
      endpointId: "acme/model-1",
      protocol: "anthropic",
      gatewayBaseUrl,
    });
    assert.equal(
      cfg.baseURL,
      "https://gateway.example.test/api/v1/acme/model-1/anthropic/v1",
      `gatewayBaseUrl ${JSON.stringify(gatewayBaseUrl)}`,
    );
  }

  // A reverse-proxy path prefix is kept (only its trailing slash goes) for every protocol.
  const suffixes = { openai: "openai/v1", anthropic: "anthropic/v1", google: "google" };
  for (const [protocol, suffix] of Object.entries(suffixes)) {
    const cfg = getFlyMyAIGatewayConfig({
      apiKey: GATEWAY_TEST_KEY,
      endpointId: "acme/model-1",
      protocol,
      gatewayBaseUrl: "https://proxy.example.test/flymy/",
    });
    assert.equal(cfg.baseURL, `https://proxy.example.test/flymy/api/v1/acme/model-1/${suffix}`, protocol);
  }

  // An undefined gatewayBaseUrl falls back to the default gateway.
  const fallback = getFlyMyAIGatewayConfig({
    apiKey: GATEWAY_TEST_KEY,
    endpointId: "acme/model-1",
    protocol: "openai",
    gatewayBaseUrl: undefined,
  });
  assert.equal(fallback.baseURL, "https://api.flymy.ai/api/v1/acme/model-1/openai/v1");
});

test("getFlyMyAIGatewayConfig normalizes a valid endpointId and throws FlyMyAIError for invalid ones", () => {
  const withEndpoint = (endpointId) => ({ apiKey: GATEWAY_TEST_KEY, endpointId, protocol: "openai" });

  // Surrounding whitespace and leading or trailing slashes are tolerated.
  for (const endpointId of [
    "flymyai/claude-haiku-5-5",
    " flymyai/claude-haiku-5-5 ",
    "/flymyai/claude-haiku-5-5/",
    "//flymyai/claude-haiku-5-5//",
  ]) {
    assert.equal(
      getFlyMyAIGatewayConfig(withEndpoint(endpointId)).baseURL,
      "https://api.flymy.ai/api/v1/flymyai/claude-haiku-5-5/openai/v1",
      JSON.stringify(endpointId),
    );
  }
  // Dots, dashes and underscores inside a segment are valid; only the "." and ".." segments are not.
  assert.equal(
    getFlyMyAIGatewayConfig(withEndpoint("acme_co/model.v2-beta")).baseURL,
    "https://api.flymy.ai/api/v1/acme_co/model.v2-beta/openai/v1",
  );

  const invalid = [
    "", // empty
    "   ", // blank
    "/", // slashes only
    "flymyai", // no model segment
    "flymyai/", // empty model segment
    "/claude-haiku-5-5", // empty owner segment
    "a/b/c", // too many segments
    "../secret", // traversal in the owner
    "flymyai/..", // traversal in the model
    "./model",
    "flymyai/.",
    "flymyai/%2e%2e", // percent-encoded dots
    "fly myai/model", // whitespace inside a segment
    "flymyai/model?x=1", // query smuggling
    "flymyai/model#frag", // fragment smuggling
    "flymyai\\model", // backslash instead of slash
    "flymyai/modél", // non-ASCII
  ];
  for (const endpointId of invalid) {
    assert.throws(
      () => getFlyMyAIGatewayConfig(withEndpoint(endpointId)),
      (err) => {
        assert.ok(err instanceof FlyMyAIError, `${JSON.stringify(endpointId)} must throw FlyMyAIError`);
        assert.match(
          err.message,
          /^Invalid endpointId ".*"\. Expected "<owner>\/<model>", e\.g\. "flymyai\/claude-haiku-5-5"\.$/,
        );
        return true;
      },
      `endpointId ${JSON.stringify(endpointId)} must be rejected`,
    );
  }

  // The message names the offending id once surrounding whitespace and slashes are cleaned off.
  assert.throws(() => getFlyMyAIGatewayConfig(withEndpoint(" /../secret/ ")), {
    name: "FlyMyAIError",
    message: 'Invalid endpointId "../secret". Expected "<owner>/<model>", e.g. "flymyai/claude-haiku-5-5".',
  });
});

test("getFlyMyAIGatewayConfig rejects a missing or blank apiKey", () => {
  for (const apiKey of [undefined, "", "   ", "\n\t"]) {
    assert.throws(
      () =>
        getFlyMyAIGatewayConfig({ apiKey, endpointId: "flymyai/claude-haiku-5-5", protocol: "openai" }),
      { name: "FlyMyAIError", message: "Gateway config requires a non-empty apiKey." },
      `apiKey ${JSON.stringify(apiKey) ?? "undefined"} must be rejected`,
    );
  }
});

// Paths the official provider SDKs append to the `baseURL` we hand them. Confirmed on 2026-12-13 by running
// @ai-sdk/anthropic, @ai-sdk/openai and @ai-sdk/google (2.x, 3.x and 4.x lines) against a stub `fetch`:
//   anthropic: POST `${baseURL}/messages` (SDK default baseURL: https://api.anthropic.com/v1)
//   openai:    `openai.chat(...)` POST `${baseURL}/chat/completions`, default `openai(...)` POST `${baseURL}/responses`
//              (SDK default baseURL: https://api.openai.com/v1)
//   google:    POST `${baseURL}/models/<model>:generateContent` and `:streamGenerateContent?alt=sse`
//              (SDK default baseURL: https://generativelanguage.googleapis.com/v1beta)
const PROVIDER_SDK_REQUESTS = [
  {
    protocol: "anthropic",
    endpointId: "flymyai/claude-haiku-5-5",
    sdkPath: "/messages",
    route: "/anthropic/v1/messages",
  },
  {
    protocol: "openai",
    endpointId: "flymyai/claude-haiku-5-5",
    sdkPath: "/chat/completions",
    route: "/openai/v1/chat/completions",
  },
  {
    protocol: "openai",
    endpointId: "flymyai/claude-haiku-5-5",
    sdkPath: "/responses",
    route: "/openai/v1/responses",
  },
  {
    protocol: "google",
    endpointId: "flymyai/gemini-4-hydrogen",
    sdkPath: "/models/x:generateContent",
    route: "/google/models/x:generateContent",
  },
  {
    protocol: "google",
    endpointId: "flymyai/gemini-4-hydrogen",
    sdkPath: "/models/x:streamGenerateContent?alt=sse",
    route: "/google/models/x:streamGenerateContent",
  },
];

test("getFlyMyAIGatewayConfig baseURL plus the path each provider SDK appends lands on the gateway route", () => {
  for (const { protocol, endpointId, sdkPath, route } of PROVIDER_SDK_REQUESTS) {
    for (const gatewayBaseUrl of [undefined, "https://gateway.example.test/"]) {
      const label = `${protocol} ${sdkPath} via ${gatewayBaseUrl ?? "the default gateway"}`;
      const { baseURL } = getFlyMyAIGatewayConfig({
        apiKey: GATEWAY_TEST_KEY,
        endpointId,
        protocol,
        gatewayBaseUrl,
      });
      const url = new URL(`${baseURL}${sdkPath}`);
      assert.equal(
        url.origin,
        gatewayBaseUrl === undefined ? "https://api.flymy.ai" : "https://gateway.example.test",
        label,
      );
      assert.ok(url.pathname.endsWith(route), `${label}: ${url.pathname} must end with ${route}`);
      assert.equal(url.pathname, `/api/v1/${endpointId}${route}`, label);
      assert.ok(!url.pathname.includes("//"), `${label}: path must have no empty segments`);
    }
  }

  // Regression: the anthropic baseURL used to end in "/anthropic", so the SDK's "/messages" requested the
  // non-existent ".../anthropic/messages" (404) instead of ".../anthropic/v1/messages".
  const { baseURL } = getFlyMyAIGatewayConfig({
    apiKey: GATEWAY_TEST_KEY,
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "anthropic",
  });
  assert.ok(baseURL.endsWith("/anthropic/v1"));
  assert.ok(!`${baseURL}/messages`.endsWith("/anthropic/messages"));
});

test("findMissingSlots reads connection_required and filters to active_version only", () => {
  const missing = findMissingSlots({
    deployment: {},
    active_version: { public_id: "ver_active" },
    candidate_version: { public_id: "ver_staged" },
    requirements: [
      {
        agent_version: "ver_active",
        slot: "gmail",
        toolkit_slug: "gmail",
        cardinality: "exactly_one",
        connection_required: true,
        hosted_setup_supported: true,
      },
      {
        agent_version: "ver_active",
        slot: "slack",
        toolkit_slug: "slack",
        cardinality: "one_or_more",
        connection_required: true,
        hosted_setup_supported: true,
      },
      {
        agent_version: "ver_active",
        slot: "optional_notion",
        toolkit_slug: "notion",
        cardinality: "zero_or_one",
        connection_required: true,
      },
      {
        agent_version: "ver_active",
        slot: "platform_search",
        toolkit_slug: "keenable",
        cardinality: "exactly_one",
        connection_required: false,
        hosted_setup_supported: false,
      },
      {
        // Staged candidate requirement must NOT break live traffic
        agent_version: "ver_staged",
        slot: "future_linear",
        toolkit_slug: "linear",
        cardinality: "exactly_one",
        connection_required: true,
        hosted_setup_supported: true,
      },
    ],
    principals: [],
    connections: [],
    bindings: [{ slot: "slack", connections: ["conn_slack_1"] }],
  });

  assert.deepEqual(missing, [
    {
      slot: "gmail",
      toolkitSlug: "gmail",
      cardinality: "exactly_one",
      hostedSetupSupported: true,
    },
  ]);
});

test("createFlyMyAINextHandler enforces CSRF guards, verified session auth, and connect_required in JSON and SSE modes", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-next-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment: { public_id: "dep_1" },
          active_version: { public_id: "ver_1" },
          candidate_version: null,
          requirements: [
            {
              agent_version: "ver_1",
              slot: "gmail",
              toolkit_slug: "gmail",
              cardinality: "exactly_one",
              connection_required: true,
              hosted_setup_supported: true,
            },
            {
              agent_version: "ver_1",
              slot: "search",
              toolkit_slug: "keenable",
              cardinality: "exactly_one",
              connection_required: false,
              hosted_setup_supported: false,
            },
          ],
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
    getExternalUserId: resolveVerifiedSession,
    // Verify trailing slash and undefined entries are normalized safely.
    allowedOrigins: ["https://app.local/", undefined, ""],
  });

  // 1) Non-JSON content-type blocked (CSRF defense)
  const badCt = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://app.local" },
      body: "{}",
    }),
  );
  assert.equal(badCt.status, 415);

  // 2) Cross-site Sec-Fetch-Site blocked
  const crossSite = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        origin: "https://app.local",
      },
      body: "{}",
    }),
  );
  assert.equal(crossSite.status, 403);

  // 3) Disallowed Origin blocked
  const badOrigin = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: "{}",
    }),
  );
  assert.equal(badOrigin.status, 403);

  // 4) Unauthenticated request rejected fail-closed with 401
  const unauthRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.local" },
      body: "{}",
    }),
  );
  assert.equal(unauthRes.status, 401);

  // 5) Authenticated JSON connect_required
  const connectRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
        origin: "https://app.local",
      },
      body: JSON.stringify({ prompt: "Summarize inbox" }),
    }),
  );
  assert.equal(connectRes.status, 200);
  const payload = await connectRes.json();
  assert.equal(payload.status, "connect_required");
  assert.equal(payload.connect_sessions.gmail.redirect_url, "https://app.flymy.ai/connect/tok_1");

  // 6) Authenticated SSE stream mode returns UI Stream v1 data-flymy-connect-required frame
  const sseConnectRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
        accept: "text/event-stream",
        origin: "https://app.local",
      },
      body: JSON.stringify({ prompt: "Summarize inbox", stream: true }),
    }),
  );
  assert.equal(sseConnectRes.status, 200);
  assert.equal(sseConnectRes.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const rawSse = await sseConnectRes.text();
  const frames = rawSse
    .trim()
    .split("\n\n")
    .map((line) => line.replace(/^data:\s*/, ""));
  assert.equal(frames[frames.length - 1], "[DONE]");
  const events = frames.slice(0, -1).map((f) => JSON.parse(f));
  assert.deepEqual(
    events.map((e) => e.type),
    ["start", "data-flymy-connect-required", "finish"],
  );
});

test("createFlyMyAINextHandler hides prices by default, namespaces idempotency keys, ignores visitor resource_set_id, and validates SSE with real ai readUIMessageStream", async () => {
  const runRequests = [];
  const client = new FlyMyAI({
    apiKey: "fly-stream-key-1234567890",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment: { public_id: "dep_2" },
          active_version: { public_id: "ver_2" },
          candidate_version: null,
          requirements: [],
          principals: [],
          connections: [],
          bindings: [],
        });
      }
      if (u.endsWith("/run/")) {
        runRequests.push({
          body: JSON.parse(String(init.body)),
          idempotencyKey: new Headers(init.headers).get("idempotency-key"),
        });
        return jsonResponse({ id: "exec_77", status: "running" }, 202);
      }
      if (u.includes("/status/")) {
        return jsonResponse({ status: "completed", is_settled: true, poll_complete: true });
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

  // Default handler: includePrices is FALSE, visitor resource_set_id is IGNORED, server getResourceSet wins.
  const defaultHandler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_2",
    getExternalUserId: resolveVerifiedSession,
    mapVariables: (body) => ({ domain: String(body["domain"] ?? "") }),
    getResourceSet: () => ({ id: "rs_server_only", revision: 3 }),
    waitOptions: { pollIntervalMs: 50 },
  });

  const jsonRes = await defaultHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_88",
        "content-type": "application/json",
        "idempotency-key": "shared-client-key",
      },
      body: JSON.stringify({
        domain: "linear.app",
        resource_set_id: "rs_attacker_override",
        resource_set_revision: 999,
      }),
    }),
  );
  assert.equal(jsonRes.status, 200);
  const data = await jsonRes.json();
  assert.equal(data.execution_id, "exec_77");
  assert.equal(data.text, "Linear plans start at $0, $10, and $16.");
  assert.equal("prices" in data, false, "Prices must NOT leak by default");
  assert.equal(runRequests[0].body.resource_set_id, "rs_server_only");
  assert.equal(runRequests[0].body.resource_set_revision, 3);

  // Second tenant using the exact same visitor Idempotency-Key gets a different namespaced key!
  await defaultHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_99",
        "content-type": "application/json",
        "idempotency-key": "shared-client-key",
      },
      body: JSON.stringify({ domain: "linear.app" }),
    }),
  );
  assert.notEqual(runRequests[0].idempotencyKey, runRequests[1].idempotencyKey);
  assert.match(runRequests[0].idempotencyKey, /^next-[0-9a-f]{64}$/);

  // Handler with includePrices: true + beforeRun hook + real Vercel AI SDK readUIMessageStream validation.
  const streamHandler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_2",
    getExternalUserId: resolveVerifiedSession,
    includePrices: true,
    beforeRun: ({ variables }) => {
      if (variables["blocked"] === true) {
        return Response.json({ error: "Rate limit exceeded" }, { status: 429 });
      }
      return undefined;
    },
    waitOptions: { pollIntervalMs: 50 },
  });

  const blockedRes = await streamHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_88",
        "content-type": "application/json",
      },
      body: JSON.stringify({ blocked: true }),
    }),
  );
  assert.equal(blockedRes.status, 429);

  const sseRes = await streamHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_88",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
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
  assert.equal("finishReason" in parsed[parsed.length - 1], false);

  // Feed parsed UI chunks directly into real Vercel AI SDK `readUIMessageStream()`.
  const chunkStream = new ReadableStream({
    start(controller) {
      for (const evt of parsed) {
        controller.enqueue(evt);
      }
      controller.close();
    },
  });
  const messages = [];
  for await (const msg of readUIMessageStream({ stream: chunkStream })) {
    messages.push(msg);
  }
  const finalMsg = messages[messages.length - 1];
  assert.equal(finalMsg.id, "flymy_exec_77");
  assert.deepEqual(
    finalMsg.parts.map((p) => p.type),
    ["step-start", "text", "data-flymy-cost"],
  );
});

test("createFlyMyAINextHandler handles staged-release fallback connect_required, beforeRun ordering, 409 mapping, and failed SSE error chunk", async () => {
  const events = [];
  const client = new FlyMyAI({
    apiKey: "fly-staged-key-1234567890",
    maxRetries: 0,
    fetch: async (url) => {
      const u = String(url);
      events.push(u);
      if (u.includes("/access/")) {
        // Real backend behavior during staged release: access returns ONLY candidate requirements.
        return jsonResponse({
          deployment: { public_id: "dep_staged" },
          active_version: { public_id: "ver_active" },
          candidate_version: { public_id: "ver_candidate" },
          requirements: [
            {
              agent_version: "ver_candidate",
              slot: "linear",
              toolkit_slug: "linear",
              cardinality: "exactly_one",
              connection_required: true,
              hosted_setup_supported: true,
            },
          ],
          principals: [],
          connections: [],
          bindings: [],
        });
      }
      if (u.endsWith("/run/")) {
        return jsonResponse(
          { connections: ["Access slot 'gmail' requires exactly one connection."] },
          400,
        );
      }
      if (u.includes("/connect-session/")) {
        return jsonResponse(
          { redirect_url: "https://app.flymy.ai/connect/staged_gmail", expires_at: "2026-12-12T00:00:00Z", provider: "composio" },
          201,
        );
      }
      return jsonResponse({}, 404);
    },
  });

  // 1) beforeRun runs BEFORE access / connect-session so rate limits protect connect sessions too.
  const rateLimitedHandler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_staged",
    getExternalUserId: resolveVerifiedSession,
    beforeRun: () => Response.json({ error: "Too fast" }, { status: 429 }),
  });
  const rlRes = await rateLimitedHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { cookie: "__Host-session=sess_tok_cust_7", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    }),
  );
  assert.equal(rlRes.status, 429);
  assert.equal(events.length, 0, "beforeRun must run before /access/ or /connect-session/");

  // 2) Staged release run 400 missing-slot falls back cleanly to hosted connect_required.
  const stagedHandler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_staged",
    getExternalUserId: resolveVerifiedSession,
  });
  const stagedRes = await stagedHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { cookie: "__Host-session=sess_tok_cust_7", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    }),
  );
  assert.equal(stagedRes.status, 200);
  const stagedBody = await stagedRes.json();
  assert.equal(stagedBody.status, "connect_required");
  assert.equal(stagedBody.connect_sessions.gmail.redirect_url, "https://app.flymy.ai/connect/staged_gmail");

  // 3) 409 idempotency_key_reused maps to HTTP 409 (not 502).
  const conflictClient = new FlyMyAI({
    apiKey: "fly-conflict-key-1234567890",
    maxRetries: 0,
    fetch: async () => jsonResponse({ code: "idempotency_key_reused", detail: "reused" }, 409),
  });
  const conflictHandler = createFlyMyAINextHandler({
    client: conflictClient,
    deploymentId: "dep_c",
    getExternalUserId: resolveVerifiedSession,
    autoConnectCheck: false,
  });
  const cRes = await conflictHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: { cookie: "__Host-session=sess_tok_cust_7", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    }),
  );
  assert.equal(cRes.status, 409);

  // 4) Failed run emits { type: "error", errorText } chunk in UI Stream v1.
  const failClient = new FlyMyAI({
    apiKey: "fly-fail-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith("/run/")) return jsonResponse({ id: "exec_fail", status: "running" }, 202);
      if (u.includes("/status/")) return jsonResponse({ status: "failed", is_settled: true });
      return jsonResponse({ id: "exec_fail", status: "failed", error: "upstream error", agent_result: null });
    },
  });
  const failHandler = createFlyMyAINextHandler({
    client: failClient,
    deploymentId: "dep_fail",
    getExternalUserId: resolveVerifiedSession,
    autoConnectCheck: false,
    waitOptions: { pollIntervalMs: 50 },
  });
  const fRes = await failHandler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ prompt: "hi", stream: true }),
    }),
  );
  const fFrames = (await fRes.text())
    .trim()
    .split("\n\n")
    .slice(0, -1)
    .map((l) => JSON.parse(l.replace(/^data:\s*/, "")));
  assert.deepEqual(
    fFrames.map((e) => e.type),
    ["start", "error", "finish"],
  );
});

test("createFlyMyAINextHandler sanitizes upstream errors by default", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-err-key-1234567890",
    maxRetries: 0,
    fetch: async () => jsonResponse({ detail: "Internal SQL error: table secret_billing" }, 500),
  });
  const handler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_err",
    getExternalUserId: resolveVerifiedSession,
    autoConnectCheck: false,
  });

  const res = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hi" }),
    }),
  );
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, "Upstream request failed.");
  assert.ok(!JSON.stringify(body).includes("secret_billing"));
});

test("createFlyMyAIConnectHandler validates CSRF, verified session auth, and slot", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-connect-key-1234567890",
    fetch: async () =>
      jsonResponse({ redirect_url: "https://app.flymy.ai/connect/abc", expires_at: "2026-12-11T21:15:00Z", provider: "composio" }, 201),
  });

  const handler = createFlyMyAIConnectHandler({
    client,
    deploymentId: "dep_3",
    getExternalUserId: resolveVerifiedSession,
  });

  const r415 = await handler(new Request("https://app.local/api/connect", { method: "POST", body: "{}" }));
  assert.equal(r415.status, 415);

  const r401 = await handler(
    new Request("https://app.local/api/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(r401.status, 401);

  const r400 = await handler(
    new Request("https://app.local/api/connect", {
      method: "POST",
      headers: { cookie: "__Host-session=sess_tok_cust_7", "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(r400.status, 400);

  const r201 = await handler(
    new Request("https://app.local/api/connect", {
      method: "POST",
      headers: { cookie: "__Host-session=sess_tok_cust_7", "content-type": "application/json" },
      body: JSON.stringify({ slot: "gmail", alias: "work" }),
    }),
  );
  assert.equal(r201.status, 201);
  const body = await r201.json();
  assert.equal(body.redirect_url, "https://app.flymy.ai/connect/abc");
});

test("createFlyMyAINextHandler fails closed on misconfigured allowedOrigins (N1)", async () => {
  let upstreamCalls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-n1-key-1234567890",
    fetch: async () => {
      upstreamCalls += 1;
      return jsonResponse({ id: "exec_should_not_run", status: "completed", is_settled: true });
    },
  });

  const misconfiguredCases = [
    [],
    [undefined],
    [""],
    ["app.example.com"],
    ["localhost:3000"],
    ["https://good.local", "not-a-valid-origin"],
    ["javascript:alert(1)"],
  ];

  for (const allowedOrigins of misconfiguredCases) {
    const handler = createFlyMyAINextHandler({
      client,
      deploymentId: "dep_n1",
      getExternalUserId: resolveVerifiedSession,
      allowCrossSite: true,
      allowedOrigins,
    });
    const res = await handler(
      new Request("https://app.local/api/agent", {
        method: "POST",
        headers: {
          cookie: "__Host-session=sess_tok_cust_7",
          "content-type": "application/json",
          "sec-fetch-site": "same-site",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ prompt: "hi" }),
      }),
    );
    assert.equal(res.status, 403, `Expected 403 for allowedOrigins=${JSON.stringify(allowedOrigins)}`);
    const payload = await res.json();
    assert.match(payload.error, /misconfigured/i);
  }
  assert.equal(upstreamCalls, 0);
});

test("createFlyMyAINextHandler auto-streams default useChat payloads and respects opt-out (N2)", async () => {
  const client = new FlyMyAI({
    apiKey: "fly-n2-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment_id: "dep_n2",
          active_version: { public_id: "ver_1", version: 1 },
          requirements: [],
          bindings: [],
        });
      }
      if (u.includes("/run/")) {
        return jsonResponse({ id: "exec_chat_1", status: "pending" });
      }
      if (u.includes("/status/")) {
        return jsonResponse({ status: "completed", is_settled: true, poll_complete: true });
      }
      if (u.endsWith("/executions/exec_chat_1/")) {
        return jsonResponse({
          id: "exec_chat_1",
          status: "completed",
          agent_result: { response: "Streamed answer for default useChat." },
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const handler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_n2",
    getExternalUserId: resolveVerifiedSession,
    waitOptions: { pollIntervalMs: 50 },
  });

  // Default AI SDK v5/v6 useChat transport sends Content-Type: application/json with NO stream:true or Accept: text/event-stream.
  const defaultChatRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "chat_1",
        messages: [
          { id: "m1", role: "user", parts: [{ type: "text", text: "Hello from useChat" }] },
        ],
        trigger: "submit-message",
      }),
    }),
  );
  assert.equal(defaultChatRes.status, 200);
  assert.equal(defaultChatRes.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  assert.match(defaultChatRes.headers.get("content-type") ?? "", /text\/event-stream/);
  const sseText = await defaultChatRes.text();
  assert.ok(sseText.includes("Streamed answer for default useChat."));
  assert.ok(sseText.includes('"type":"finish"'));

  // Explicit Accept: application/json or stream: false forces JSON response.
  const jsonOptOutRes = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Hello" }],
      }),
    }),
  );
  assert.equal(jsonOptOutRes.status, 200);
  assert.match(jsonOptOutRes.headers.get("content-type") ?? "", /application\/json/);
  const jsonPayload = await jsonOptOutRes.json();
  assert.equal(jsonPayload.text, "Streamed answer for default useChat.");
});

test("flymyaiInstantTools scopes connectionIds per toolkit/preset and rejects multi-toolkit connectionId (N4)", async () => {
  const sent = [];
  const client = new FlyMyAI({
    apiKey: "fly-n4-key-1234567890",
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      return jsonResponse({ tool: "ok", action: "ok", output: { ok: true } });
    },
  });

  // Single connectionId across multiple toolkits throws immediately to prevent backend 400.
  assert.throws(
    () =>
      flymyaiInstantTools(client, ["keenable_search", "firecrawl_scrape"], {
        connectionId: "user-mcp-uuid-firecrawl",
      }),
    TypeError,
  );

  // Scoped connectionIds sends connection_id only to the matching toolkit/preset.
  const tools = flymyaiInstantTools(
    client,
    ["keenable_search", "firecrawl_scrape", "firecrawl_search"],
    {
      connectionIds: {
        firecrawl: "fc-toolkit-uuid",
        firecrawl_search: "fc-search-override-uuid",
      },
    },
  );
  await tools.keenable_search.execute({ query: "ai" });
  await tools.firecrawl_scrape.execute({ url: "https://example.com" });
  await tools.firecrawl_search.execute({ query: "ai" });

  assert.equal("connection_id" in sent[0], false);
  assert.equal(sent[1].connection_id, "fc-toolkit-uuid");
  assert.equal(sent[2].connection_id, "fc-search-override-uuid");
});

test("createFlyMyAINextHandler fails fast with 409 when run awaits owner approval (N6)", async () => {
  let statusPolls = 0;
  const client = new FlyMyAI({
    apiKey: "fly-n6-next-key-1234567890",
    fetch: async (url) => {
      const u = String(url);
      if (u.includes("/access/")) {
        return jsonResponse({
          deployment_id: "dep_n6",
          active_version: { public_id: "ver_1", version: 1 },
          requirements: [],
          bindings: [],
        });
      }
      if (u.includes("/run/")) {
        return jsonResponse({ id: "exec_appr_next", status: "running" });
      }
      if (u.includes("/status/")) {
        statusPolls += 1;
        return jsonResponse({
          status: "running",
          is_settled: false,
          poll_complete: true,
          control: { status: "awaiting_approval" },
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const handler = createFlyMyAINextHandler({
    client,
    deploymentId: "dep_n6",
    getExternalUserId: resolveVerifiedSession,
  });

  const res = await handler(
    new Request("https://app.local/api/agent", {
      method: "POST",
      headers: {
        cookie: "__Host-session=sess_tok_cust_7",
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "send wire transfer" }),
    }),
  );
  assert.equal(res.status, 409);
  assert.equal(statusPolls, 1);
  const body = await res.json();
  assert.equal(body.code, "awaiting_approval");
  assert.equal(body.execution_id, "exec_appr_next");
});
