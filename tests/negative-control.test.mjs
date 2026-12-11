import assert from "node:assert/strict";
import test from "node:test";
import {
  validateRequestAgainstOpenAPI,
  validateResponseAgainstOpenAPI,
} from "./_openapi-validator.mjs";

test("negative control: contract validator catches unknown path", () => {
  assert.throws(
    () =>
      validateRequestAgainstOpenAPI({
        method: "GET",
        url: "https://backend.flymy.ai/api/v1/agents/does-not-exist/",
        headers: { "X-API-KEY": "fly-test" },
      }),
    /not found in snapshot schema/,
  );
});

test("negative control: contract validator catches wrong HTTP method (PUT on replace-members)", () => {
  assert.throws(
    () =>
      validateRequestAgainstOpenAPI({
        method: "PUT",
        url: "https://backend.flymy.ai/api/v1/agents/mcp-resource-sets/rs_1/replace-members/",
        headers: { "X-API-KEY": "fly-test" },
        body: JSON.stringify({ expected_revision: 1, members: [] }),
      }),
    /method PUT not allowed/,
  );
});

test("negative control: contract validator catches missing required Idempotency-Key", () => {
  assert.throws(
    () =>
      validateRequestAgainstOpenAPI({
        method: "POST",
        url: "https://backend.flymy.ai/api/v1/agents/deployments/dep_1/run/",
        headers: { "X-API-KEY": "fly-test" },
        body: JSON.stringify({ external_user_id: "cust_1" }),
      }),
    /missing required header 'Idempotency-Key'/,
  );
});

test("negative control: contract validator catches missing required body field", () => {
  assert.throws(
    () =>
      validateRequestAgainstOpenAPI({
        method: "POST",
        url: "https://backend.flymy.ai/api/v1/agents/deployments/dep_1/run/",
        headers: { "X-API-KEY": "fly-test", "Idempotency-Key": "k-1" },
        body: JSON.stringify({ variables: { x: 1 } }),
      }),
    /missing required body field 'external_user_id'/,
  );
});

test("negative control: contract validator catches unknown/typo body field", () => {
  assert.throws(
    () =>
      validateRequestAgainstOpenAPI({
        method: "POST",
        url: "https://backend.flymy.ai/api/v1/agents/deployments/dep_1/run/",
        headers: { "X-API-KEY": "fly-test", "Idempotency-Key": "k-1" },
        body: JSON.stringify({ external_user_id: "cust_1", external_uid_typo: "bad" }),
      }),
    /unknown body field 'external_uid_typo'/,
  );
});

test("negative control: response validator rejects non-existent requires_connection field", () => {
  assert.throws(
    () =>
      validateResponseAgainstOpenAPI("AgentAccessRequirement", {
        public_id: "11111111-1111-4111-8111-111111111111",
        agent_version: "22222222-2222-4222-8222-222222222222",
        slot: "gmail",
        toolkit_slug: "gmail",
        adapter_provider: "composio",
        requires_connection: true,
        hosted_setup_supported: true,
        policy: {},
        created_at: "2026-12-11T00:00:00Z",
        updated_at: "2026-12-11T00:00:00Z",
      }),
    /missing required response field 'connection_required'/,
  );
});
