import assert from "node:assert/strict";
import test from "node:test";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import { flymyaiInstantTools } from "../packages/ai-sdk/dist/index.js";
import { OPENAPI, validateRequestAgainstOpenAPI } from "./_openapi-validator.mjs";

test("all @flymyai/sdk and @flymyai/ai-sdk requests conform to live OpenAPI 3.0.3 schema (227 paths)", async () => {
  assert.ok(Object.keys(OPENAPI.paths).length >= 200, "Expected full live OpenAPI schema");

  const verifiedEndpoints = [];
  const client = new FlyMyAI({
    apiKey: "fly-contract-test-key-123456",
    fetch: async (url, init) => {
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

  // Exercise every core SDK method against live OpenAPI contract.
  await client.me({ authOnly: true });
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
  const instant = flymyaiInstantTools(client, ["keenable_search", "firecrawl_scrape", "elevenlabs_tts"]);
  await instant.keenable_search.execute({ query: "vercel eve" });
  await instant.firecrawl_scrape.execute({ url: "https://linear.app/pricing" });
  await instant.elevenlabs_tts.execute({ text: "Hello world" });

  assert.equal(verifiedEndpoints.length, 38);
});
