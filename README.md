# FlyMy.AI JavaScript / TypeScript SDK Monorepo

Official TypeScript SDK monorepo for FlyMy.AI Serverless Agents, Instant MCP tools, Multi-Tenant Embedded Deployments, Vercel AI SDK / Next.js integration, and Model Inference.

## Packages

| Package | Directory | Purpose |
| --- | --- | --- |
| **`@flymyai/sdk`** | [`packages/sdk`](./packages/sdk) | Main zero-dependency TypeScript SDK for Agents, Deployments, Compilations (Freeze / `setLive`), Executions, Instant MCP tools, Scoped Resource Sets, Files, and Model Predictions (`predict`, `stream`, `predictAsync`, `openApiSchema`). |
| **`@flymyai/ai-sdk`** | [`packages/ai-sdk`](./packages/ai-sdk) | Drop-in adapters for Vercel AI SDK, Next.js App Router (`@flymyai/ai-sdk/next`), `flymyaiInstantTools()`, and 0%-markup Model Gateway pass-through. |
| **`flymyai-js-client`** | root (`.`) | Legacy model predictions client (`0.3.0`), preserved unchanged for existing consumers. |

---

## Quickstart: `@flymyai/sdk`

```ts
import { FlyMyAI } from "@flymyai/sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });

// 1. Run a zero-key Instant MCP tool
const res = await flymy.tools.call({
  tool: "keenable",
  action: "keenable_search",
  arguments: { query: "FlyMy.AI" },
});

// 2. Run a deployed multi-tenant agent and wait for completion
const run = await flymy.deployments.runAndWait(process.env.FLYMYAI_DEPLOYMENT_ID!, {
  external_user_id: "cust_42",
  variables: { domain: "linear.app" },
});

// 3. Run or stream a FlyMy.AI model prediction (replaces flymyai-js-client)
const prediction = await flymy.predictions.predict(
  { prompt: "Studio product shot on warm linen", height: 1024, width: 1024 },
  "flymyai/HiDream-I1-dev",
);

for await (const event of flymy.predictions.stream({ i_prompt: "Astronaut" }, "flymyai/SDTurboFMAAceleratedH100")) {
  console.log(event.output_data?.output?.[0] ?? "");
}
```

## Quickstart: `@flymyai/ai-sdk` (Vercel AI SDK & Next.js App Router)

```ts
import { FlyMyAI } from "@flymyai/sdk";
import { flymyaiInstantTools } from "@flymyai/ai-sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });
const tools = flymyaiInstantTools(flymy, [
  "keenable_search",
  "firecrawl_scrape",
  "dataforseo_serp",
  "elevenlabs_tts",
]);
```

```ts
// app/api/agent/route.ts
import { FlyMyAI } from "@flymyai/sdk";
import { createFlyMyAINextHandler } from "@flymyai/ai-sdk/next";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });

export const POST = createFlyMyAINextHandler({
  client: flymy,
  deploymentId: process.env.FLYMYAI_DEPLOYMENT_ID!,
  getExternalUserId: async (req) => req.headers.get("x-customer-id"),
});
```

---

## Retries and Stream Guarantees

Both `@flymyai/sdk` (`client.predictions` and Agents HTTP calls) and `flymyai-js-client` (`0.3.0`) follow OpenAI and Anthropic SDK retry rules:

- Retries happen only before an answer starts (connection error or timeout before headers, or status `408`, `409`, `429`, `>= 500`, up to `maxRetries`, default `2`). Statuses `400`, `401`, `404`, `422` are never retried.
- `x-should-retry: true|false` and JSON `"retry_safe": false` (or `idempotency_key_reused` / `tool_outcome_unknown`) override status defaults.
- `retry-after-ms` and `retry-after` are honoured up to 120 s; otherwise exponential backoff with jitter.
- A stream that has already delivered at least one event is never automatically resent: a cut connection throws `FlyMyAIStreamInterrupted` (`eventsReceived`), and an error event throws `FlyMyAIStreamError` (`data`).
- `predictions.asyncPredict` and `deployments.run` keep one stable `Idempotency-Key` across every retry attempt.

---

## Legacy `flymyai-js-client`

Existing installations of `flymyai-js-client` continue to work without changes:

```ts
import { FlyMyAI } from "flymyai-js-client";

const client = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });
const result = await client.predict({ prompt: "Funny cat" }, "flymyai/HiDream-I1-dev");
```

---

## Development & Verification

```bash
npm install
npm run build   # builds legacy flymyai-js-client (rollup)
npm test        # runs legacy Jest tests + workspace tsc, typecheck, lint, unit, OpenAPI contract, negative-control and perf tests
```
