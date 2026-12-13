# `@flymyai/sdk`

Zero-dependency TypeScript SDK for FlyMy.AI (Node.js >= 20):

- **Serverless Agents & Embedded Multi-Tenant Deployments** (`deployments`, `compilations`, `executions`, `mcpResourceSets`, `files`)
- **Zero-Key Instant MCP Tools** (`tools.call` for Keenable, Firecrawl, Tavily, DataForSEO, ElevenLabs, Whisper, and 1,000+ connectors)
- **Model Inference & Predictions** (`predictions.predict`, `predictions.stream`, `predictions.predictAsync`, `predictions.openApiSchema`)

## Installation

```bash
npm install @flymyai/sdk
```

## Quickstart

```ts
import { FlyMyAI, FlyMyAIError } from "@flymyai/sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });

// 1. Run a zero-key Instant MCP tool
const search = await flymy.tools.call({
  tool: "keenable",
  action: "keenable_search",
  arguments: { query: "FlyMy.AI agents" },
});

// 2. Run a deployed multi-tenant agent with a caller-owned Idempotency-Key
const run = await flymy.deployments.runAndWait(
  process.env.FLYMYAI_DEPLOYMENT_ID!,
  {
    external_user_id: "cust_42",
    variables: { domain: "linear.app" },
  },
  {
    idempotencyKey: "run-cust_42-2026-12-11-001",
    waitTimeoutMs: 120_000,
    timeoutMs: 30_000,
  },
);

// 3. Run or stream a FlyMy.AI model prediction
const img = await flymy.predictions.predict(
  { prompt: "Minimalist studio lighting portrait", height: 1024, width: 1024 },
  "flymyai/HiDream-I1-dev",
);
```

## Retries, Idempotency, and Stream Guarantees

- **Pre-header retries only**: transient connection errors, timeouts before response headers, and retryable statuses (`408`, `409`, `429`, `5xx`) are retried up to `maxRetries` (default `2`) for Agents API requests with an `Idempotency-Key` (or `GET`/`DELETE`) and for prediction requests before response headers arrive. Once HTTP 2xx headers arrive (including SSE streams), the SDK never resends the request.
- **Separate prediction timeouts**: `timeoutMs` (default `60,000 ms`) applies to Agents HTTP calls, while `predictTimeoutMs` (default `600,000 ms`) covers time-to-headers on `client.predictions` so long or queued model streams are never cut once headers arrive. Pass `predictStreamIdleTimeoutMs` to enable an optional per-chunk idle timeout, and pass `signal` to cancel any active stream immediately.
- **Server-controlled retry overrides**: `x-should-retry: true|false`, JSON `"retry_safe": false`, and terminal conflict codes (`idempotency_key_reused`, `tool_outcome_unknown`) always take precedence over status defaults.
- **Server backoff headers**: `retry-after-ms` and `retry-after` are honoured up to 120 seconds; otherwise exponential backoff with jitter.
- **Caller-owned idempotency keys**: pass `idempotencyKey` in `RequestOptions` for `deployments.run`, `compilations.runLive`, `compilations.runVersion`, `executions.appendMessage`, `tools.call`, `mcpResourceSets.create`, and `predictions.asyncPredict`. If omitted, the SDK generates one and attaches it to any thrown `FlyMyAIError` as `err.idempotencyKey` so you can safely retry the same key without starting a duplicate paid run.
- **Credential hardening**: the API key is stored in a JavaScript private field (`#apiKey`), automatically redacted from `err.message` and `err.details`, and never forwarded across HTTP redirects (`redirect: "error"`).
