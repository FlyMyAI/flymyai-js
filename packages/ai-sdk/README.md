# @flymyai/ai-sdk

Vercel AI SDK, Next.js App Router, and `eve` adapters for FlyMy.AI:

- `flymyaiInstantTools()` - attach zero-key FlyMy.AI Instant MCP tools (`keenable_search`, `firecrawl_scrape`, `dataforseo_serp`, `elevenlabs_tts`, ...) directly to Vercel AI SDK `generateText` / `streamText`
- `createFlyMyAINextHandler()` and `createFlyMyAIConnectHandler()` - multi-tenant Next.js App Router handlers (`@flymyai/ai-sdk/next`) with fail-closed auth and Vercel AI SDK UI Stream v1 output
- `getFlyMyAIGatewayConfig()` - 0%-markup OpenAI/Anthropic/Google Model Gateway configuration

## Quickstart

```ts
import { FlyMyAI } from "@flymyai/sdk";
import { flymyaiInstantTools } from "@flymyai/ai-sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });
const tools = flymyaiInstantTools(flymy, ["keenable_search", "firecrawl_scrape"]);
const scraped = await tools.firecrawl_scrape.execute({
  url: "https://linear.app/pricing",
  formats: ["markdown"],
});
```
