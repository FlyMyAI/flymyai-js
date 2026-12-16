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

type IsAny<T> = 0 extends 1 & T ? true : false;
type AssertFalse<T extends false> = T;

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
    runId: "run-typecheck-1",
  });

  // P2-09: inputSchema and parameters must NEVER collapse to `any`.
  const _notAnySandboxInput: AssertFalse<IsAny<typeof sandboxTools.sandbox_run_command.inputSchema>> = false;
  const _notAnySandboxParams: AssertFalse<IsAny<typeof sandboxTools.sandbox_run_command.parameters>> = false;
  const _notAnyInstantInput: AssertFalse<IsAny<typeof tools.keenable_search.inputSchema>> = false;
  void _notAnySandboxInput;
  void _notAnySandboxParams;
  void _notAnyInstantInput;

  // P2-10: Concrete return types on AI tools and typed SandboxActionMap on callAction().
  const createdSummary = await sandboxTools.sandbox_create.execute({ size: "small" });
  const _leaseId: string = createdSummary.sandbox;
  const cmdOut = await sandboxTools.sandbox_run_command.execute({
    sandbox: _leaseId,
    command: "echo hi",
  });
  const _exitCode: number | null | undefined = cmdOut.exitCode;
  void _exitCode;

  // @ts-expect-error callAction no longer accepts arbitrary unconstrained generic result types
  const _badGeneric = flymy.sandboxes.callAction<number>("sandbox_list", {
    app: "acme/data-studio",
    resource: "workspace.tool",
  });
  void _badGeneric;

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
