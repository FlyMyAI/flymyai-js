# @flymyai/sdk

Zero-dependency TypeScript SDK for FlyMy.AI:

- **Serverless Agents & Embedded Multi-Tenant Deployments** (`deployments`, `compilations`, `executions`, `mcpResourceSets`, `files`)
- **Zero-Key Instant MCP Tools** (`tools.call` for Keenable, Firecrawl, DataForSEO, ElevenLabs, Whisper, and 1,000+ connectors)
- **Model Inference & Predictions** (`predictions.predict`, `predictions.stream`, `predictions.predictAsync`, `predictions.openApiSchema`) with OpenAI/Anthropic-compatible retries and stream-interruption guarantees

## Quickstart

```ts
import { FlyMyAI } from "@flymyai/sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });

// Instant MCP tool call
const search = await flymy.tools.call({
  tool: "keenable",
  action: "keenable_search",
  arguments: { query: "FlyMy.AI agents" },
});

// Model prediction
const img = await flymy.predictions.predict(
  { prompt: "Minimalist studio lighting portrait", height: 1024, width: 1024 },
  "flymyai/HiDream-I1-dev",
);
```
