import type { CustomToolCallResponse, FlyMyAI, RequestOptions } from "@flymyai/sdk";

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

/**
 * Portable tool definition compatible with Vercel AI SDK (v4/v5/v6) and eve tools.
 * Both `inputSchema` (AI SDK v5/v6) and `parameters` (AI SDK v4 / OpenAI) carry
 * the exact JSON Schema object.
 */
export interface FlyMyAIInstantToolDefinition<TInput extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  readonly toolkit: string;
  readonly action: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly parameters: JsonSchemaObject;
  execute(input: TInput, options?: RequestOptions): Promise<CustomToolCallResponse>;
}

export type BuiltinInstantToolKey =
  | "keenable_search"
  | "firecrawl_scrape"
  | "firecrawl_search"
  | "tavily_search"
  | "dataforseo_serp"
  | "elevenlabs_tts"
  | "whisper_transcribe"
  | "browser_use_run";

interface InstantToolPreset {
  readonly toolkit: string;
  readonly action: string;
  readonly description: string;
  readonly schema: JsonSchemaObject;
  readonly mapArgs?: (input: Record<string, unknown>) => Record<string, unknown>;
}

const PRESETS: Record<BuiltinInstantToolKey, InstantToolPreset> = {
  keenable_search: {
    toolkit: "keenable",
    action: "keenable_search",
    description:
      "Fast, low-cost web search via FlyMy.AI Instant Keenable MCP (no external API key required).",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string." },
      },
      required: ["query"],
      additionalProperties: true,
    },
  },
  firecrawl_scrape: {
    toolkit: "firecrawl",
    action: "firecrawl_scrape",
    description:
      "Scrape any webpage into clean Markdown via FlyMy.AI Instant Firecrawl MCP (no Firecrawl account needed).",
    schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public HTTP/HTTPS URL to scrape." },
        formats: {
          type: "array",
          items: { type: "string" },
          description: "Output formats, e.g. ['markdown'].",
        },
        onlyMainContent: { type: "boolean", description: "Strip boilerplate nav/footer." },
      },
      required: ["url"],
      additionalProperties: true,
    },
  },
  firecrawl_search: {
    toolkit: "firecrawl",
    action: "firecrawl_search",
    description:
      "Search the web and scrape top pages via FlyMy.AI Instant Firecrawl MCP (no external key).",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        limit: { type: "integer", description: "Maximum number of results." },
      },
      required: ["query"],
      additionalProperties: true,
    },
  },
  tavily_search: {
    toolkit: "tavily",
    action: "tavily_search",
    description:
      "Search the web with AI-ready snippets via FlyMy.AI Instant Tavily MCP (no Tavily key required).",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        search_depth: { type: "string", enum: ["basic", "advanced"] },
        max_results: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["query"],
      additionalProperties: true,
    },
  },
  dataforseo_serp: {
    toolkit: "dataforseo",
    action: "dataforseo_serp_google_organic_live",
    description:
      "Fetch live Google Organic SERP rankings via FlyMy.AI Instant DataForSEO MCP (0 external credentials).",
    schema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "Keyword to look up in Google SERP." },
        location_name: { type: "string", description: "Location name, e.g. 'United States'." },
        language_name: { type: "string", description: "Language name, e.g. 'English'." },
        depth: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["keyword"],
      additionalProperties: true,
    },
    mapArgs: (input) => ({
      location_name: "United States",
      language_name: "English",
      ...input,
    }),
  },
  elevenlabs_tts: {
    toolkit: "elevenlabs",
    action: "text_to_speech",
    description:
      "Generate studio-grade speech MP3 audio via FlyMy.AI Instant ElevenLabs MCP (no ElevenLabs key needed).",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to speak." },
        voice_id: { type: "string", description: "Optional ElevenLabs voice ID." },
        model_id: { type: "string", description: "Optional ElevenLabs model ID." },
      },
      required: ["text"],
      additionalProperties: true,
    },
  },
  whisper_transcribe: {
    toolkit: "whisper",
    action: "transcribe_audio",
    description:
      "Transcribe an audio or video URL to text via FlyMy.AI Instant Whisper MCP (no external key).",
    schema: {
      type: "object",
      properties: {
        audio_url: { type: "string", description: "URL of the audio file to transcribe." },
        language: { type: "string", description: "Optional ISO language hint." },
      },
      required: ["audio_url"],
      additionalProperties: true,
    },
  },
  browser_use_run: {
    toolkit: "browser_use",
    action: "run_task",
    description:
      "Execute a managed cloud browser automation task via FlyMy.AI Instant Browser Use MCP (no Browserbase account).",
    schema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Natural-language instructions for the cloud browser." },
        profile_id: { type: "string", description: "Optional Saved Browser Profile ID for authenticated sites." },
      },
      required: ["task"],
      additionalProperties: true,
    },
  },
};

export interface CustomInstantToolSpec {
  name: string;
  toolkit: string;
  action: string;
  description: string;
  inputSchema: JsonSchemaObject;
  connectionId?: string;
}

export function flymyaiInstantTool(
  client: FlyMyAI,
  spec: CustomInstantToolSpec,
): FlyMyAIInstantToolDefinition {
  return {
    name: spec.name,
    toolkit: spec.toolkit,
    action: spec.action,
    description: spec.description,
    inputSchema: spec.inputSchema,
    parameters: spec.inputSchema,
    execute: (input, options) =>
      client.tools.call(
        spec.connectionId !== undefined
          ? {
              tool: spec.toolkit,
              action: spec.action,
              arguments: input,
              connection_id: spec.connectionId,
            }
          : {
              tool: spec.toolkit,
              action: spec.action,
              arguments: input,
            },
        options,
      ),
  };
}

export function flymyaiInstantTools<K extends BuiltinInstantToolKey>(
  client: FlyMyAI,
  keys: readonly K[],
): Record<K, FlyMyAIInstantToolDefinition> {
  const out = {} as Record<K, FlyMyAIInstantToolDefinition>;
  for (const key of keys) {
    const preset = PRESETS[key];
    out[key] = {
      name: key,
      toolkit: preset.toolkit,
      action: preset.action,
      description: preset.description,
      inputSchema: preset.schema,
      parameters: preset.schema,
      execute: (input, options) => {
        const mapped = preset.mapArgs ? preset.mapArgs(input) : input;
        return client.tools.call(
          {
            tool: preset.toolkit,
            action: preset.action,
            arguments: mapped,
          },
          options,
        );
      },
    };
  }
  return out;
}

export const BUILTIN_INSTANT_TOOL_KEYS: readonly BuiltinInstantToolKey[] = Object.keys(
  PRESETS,
) as BuiltinInstantToolKey[];
