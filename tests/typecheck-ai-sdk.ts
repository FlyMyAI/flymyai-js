/**
 * Compile-time TypeScript verification that `flymyaiInstantTools` integrates directly
 * with Vercel AI SDK `generateText({ tools })` under strict mode with zero casts.
 */
import { generateText } from "ai";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import {
  flymyaiInstantTools,
  flymyaiSandboxTools,
  toVercelAISchema,
} from "../packages/ai-sdk/dist/index.js";

export async function verifyAiSdkTypes(
  model: Parameters<typeof generateText>[0]["model"],
): Promise<void> {
  const flymy = new FlyMyAI({ apiKey: "fly-typecheck-example-123456" });
  const tools = flymyaiInstantTools(
    flymy,
    [
      "keenable_search",
      "keenable_fetch",
      "firecrawl_scrape",
      "dataforseo_serp",
      "elevenlabs_tts",
    ],
    { connectionIds: { firecrawl: "00000000-0000-0000-0000-000000000001" } },
  );
  const sandboxTools = flymyaiSandboxTools(flymy, {
    app: "acme/data-studio",
    resource: "workspace.tool",
    defaultFluidMaxRamGb: 16,
    autoResizeOnOOM: true,
  });
  const customSchema = toVercelAISchema<{ query: string }>({
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  });
  await generateText({
    model,
    prompt: "Scrape https://linear.app/pricing and summarize the plans.",
    tools: {
      ...tools,
      ...sandboxTools,
      custom_direct: {
        description: "Direct custom tool using toVercelAISchema",
        inputSchema: customSchema,
        parameters: customSchema,
        execute: async ({ query }: { query: string }) => ({ query }),
      },
    },
  });
}
