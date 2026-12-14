import assert from "node:assert/strict";
import test from "node:test";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import { findMissingSlots, flymyaiInstantTools } from "../packages/ai-sdk/dist/index.js";
import {
  OPENAPI,
  validateRequestAgainstOpenAPI,
  validateResponseAgainstOpenAPI,
} from "./_openapi-validator.mjs";

test("all @flymyai/sdk and @flymyai/ai-sdk requests conform to committed OpenAPI 3.0.3 snapshot (227 paths)", async () => {
  assert.ok(Object.keys(OPENAPI.paths).length >= 200, "Expected full OpenAPI snapshot");

  const verifiedEndpoints = [];
  const seenUrls = [];
  const client = new FlyMyAI({
    apiKey: "fly-contract-test-key-123456",
    fetch: async (url, init) => {
      seenUrls.push(String(url));
      const template = validateRequestAgainstOpenAPI({
        method: init.method ?? "GET",
        url: String(url),
        headers: init.headers,
        body: init.body,
      });
      verifiedEndpoints.push(`${(init.method ?? "GET").toUpperCase()} ${template}`);
      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ id: "exec_1", public_id: "id_1", status: "completed", results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // Exercise every core SDK method against OpenAPI snapshot contract.
  await client.me({ authOnly: true });
  assert.ok(seenUrls[0].endsWith("/api/v1/agents/me/?auth_only=1"));

  await client.deployments.list({ cursor: "c1" });
  await client.deployments.get("dep_1");
  await client.deployments.create({ agent_task: "task-uuid", name: "Support Bot" });
  await client.deployments.preflight("dep_1", { publish_mode: "embedded" });
  await client.deployments.publish("dep_1", { publish_mode: "embedded", candidate_version: "ver_1" });
  await client.deployments.access("dep_1", { externalUserId: "cust_1" });
  await client.deployments.connectSession("dep_1", { external_user_id: "cust_1", slot: "gmail" });
  await client.deployments.run("dep_1", { external_user_id: "cust_1", variables: { domain: "linear.app" } });

  await client.compilations.list();
  await client.compilations.get(1001);
  await client.compilations.freezeInstruction("exec_1", { guidance: "Keep concise" });
  await client.compilations.setLive(1001);
  await client.compilations.runLive("task-uuid", { variables: { domain: "linear.app" } });
  await client.compilations.runVersion(1001, { variables: { domain: "linear.app" } });

  await client.executions.get("exec_1");
  await client.executions.status("exec_1", { view: "bounded_v1" });
  await client.executions.prices("exec_1", { costOptions: true });
  await client.executions.timeline("exec_1");
  await client.executions.appendMessage("exec_1", { text: "Follow up" });
  await client.executions.cancel("exec_1");

  await client.tools.list({ mcpTool: "firecrawl", alias: "default" });
  await client.tools.available();
  await client.tools.add({ mcp_tool: "firecrawl" });
  await client.tools.remove(9299);
  await client.tools.call({ tool: "keenable", action: "keenable_search", arguments: { query: "flymy" } });

  await client.mcpResourceSets.list();
  await client.mcpResourceSets.get("rs_1");
  await client.mcpResourceSets.create({ name: "ReadOnly" });
  await client.mcpResourceSets.replaceMembers("rs_1", {
    expected_revision: 1,
    members: [{ resource_type: "user_mcp_tool", resource_id: "123", allowed_actions: ["search"] }],
  });
  await client.mcpResourceSets.remove("rs_1");

  await client.models.listLlms();
  await client.models.listMedia();
  await client.models.listWebSearchEngines();
  await client.files.upload(new TextEncoder().encode("abc"), "test.txt");

  // Also verify @flymyai/ai-sdk instant tools conform to OpenAPI.
  const instant = flymyaiInstantTools(client, [
    "keenable_search",
    "keenable_fetch",
    "firecrawl_scrape",
    "elevenlabs_tts",
  ]);
  await instant.keenable_search.execute({ query: "vercel eve" });
  await instant.keenable_fetch.execute({ url: "https://flymy.ai/skill.md", max_chars: 2000 });
  await instant.firecrawl_scrape.execute({ url: "https://linear.app/pricing", only_main_content: true });
  await instant.elevenlabs_tts.execute({ text: "Hello world" });

  assert.equal(verifiedEndpoints.length, 39);
});

test("response schemas in committed OpenAPI snapshot match SDK access & deployment expectations", () => {
  const reqSchema = OPENAPI.components.schemas.AgentAccessRequirement;
  assert.ok("connection_required" in reqSchema.properties);
  assert.ok(reqSchema.required.includes("connection_required"));
  assert.ok(!("requires_connection" in reqSchema.properties));

  const oauthReq = {
    public_id: "11111111-1111-4111-8111-111111111111",
    agent_version: "22222222-2222-4222-8222-222222222222",
    slot: "gmail",
    toolkit_slug: "gmail",
    adapter_provider: "composio",
    connection_required: true,
    hosted_setup_supported: true,
    cardinality: "exactly_one",
    exact_actions: {},
    inferred_actions: {},
    risk_class: "read",
    policy: {},
    created_at: "2026-12-11T00:00:00Z",
    updated_at: "2026-12-11T00:00:00Z",
  };
  const platformReq = {
    ...oauthReq,
    public_id: "33333333-3333-4333-8333-333333333333",
    slot: "search",
    toolkit_slug: "keenable",
    adapter_provider: "platform",
    connection_required: false,
    hosted_setup_supported: false,
  };
  validateResponseAgainstOpenAPI("AgentAccessRequirement", oauthReq);
  validateResponseAgainstOpenAPI("AgentAccessRequirement", platformReq);

  const missing = findMissingSlots({
    deployment: { public_id: "dep_1" },
    active_version: { public_id: "22222222-2222-4222-8222-222222222222" },
    candidate_version: null,
    requirements: [oauthReq, platformReq],
    principals: [],
    connections: [],
    bindings: [],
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
