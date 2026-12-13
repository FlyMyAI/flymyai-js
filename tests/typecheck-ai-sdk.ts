/**
 * Compile-time TypeScript verification that `flymyaiInstantTools` integrates directly
 * with Vercel AI SDK `generateText({ tools })` under strict mode with zero casts.
 */
import { generateText } from "ai";
import { FlyMyAI } from "../packages/sdk/dist/index.js";
import { flymyaiInstantTools } from "../packages/ai-sdk/dist/index.js";

export async function verifyAiSdkTypes(
  model: Parameters<typeof generateText>[0]["model"],
): Promise<void> {
  const flymy = new FlyMyAI({ apiKey: "fly-typecheck-example-123456" });
  const tools = flymyaiInstantTools(flymy, [
    "keenable_search",
    "keenable_fetch",
    "firecrawl_scrape",
    "dataforseo_serp",
    "elevenlabs_tts",
  ]);
  await generateText({
    model,
    prompt: "Scrape https://linear.app/pricing and summarize the plans.",
    tools,
  });
}
