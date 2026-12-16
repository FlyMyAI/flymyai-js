import type { CustomToolCallResponse, FlyMyAI, RequestOptions } from "@flymyai/sdk";

export const VERCEL_AI_SCHEMA_SYMBOL = Symbol.for("vercel.ai.schema");
export const VERCEL_AI_VALIDATOR_SYMBOL = Symbol.for("vercel.ai.validator");

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export type VercelAISchemaValidationResult<TInput> =
  | { readonly success: true; readonly value: TInput }
  | { readonly success: false; readonly error: Error };

export type VercelAISchemaValidator<TInput = Record<string, unknown>> = (
  value: unknown,
) => VercelAISchemaValidationResult<TInput>;

/**
 * Runtime schema wrapper recognized natively by Vercel AI SDK `asSchema()` across v4, v5, and v6
 * without requiring `ai` or `zod` as runtime dependencies.
 */
export interface VercelAISchema<TInput = Record<string, unknown>> {
  readonly [VERCEL_AI_SCHEMA_SYMBOL]: true;
  readonly [VERCEL_AI_VALIDATOR_SYMBOL]: true;
  readonly _type?: TInput | undefined;
  readonly jsonSchema: JsonSchemaObject;
  readonly validate?: VercelAISchemaValidator<TInput> | undefined;
}

/**
 * Compatibility alias for `inputSchema` / `parameters` on FlyMy.AI tool definitions.
 * Maps directly to the consuming Vercel AI SDK's `Schema<TInput>` (from `ai.jsonSchema<TInput>`)
 * so strict TypeScript preserves exact input types across AI SDK v4, v5, and v6 without collapsing to `any`.
 */
export type VercelAICompatibleSchema<TInput = Record<string, unknown>> = ReturnType<
  typeof import("ai").jsonSchema<TInput>
>;

export function toVercelAISchema<TInput = Record<string, unknown>>(
  jsonSchema: JsonSchemaObject,
  validate?: VercelAISchemaValidator<TInput>,
): VercelAICompatibleSchema<TInput> {
  const schema: VercelAISchema<TInput> = {
    [VERCEL_AI_SCHEMA_SYMBOL]: true,
    [VERCEL_AI_VALIDATOR_SYMBOL]: true,
    _type: undefined,
    jsonSchema,
    validate,
  };
  return schema as unknown as VercelAICompatibleSchema<TInput>;
}

/**
 * Execution options accepting either Vercel AI SDK's `ToolExecutionOptions` (`abortSignal`)
 * or `@flymyai/sdk`'s `RequestOptions` (`signal`, `idempotencyKey`, `timeoutMs`, `headers`).
 */
export interface InstantToolExecuteOptions extends RequestOptions {
  toolCallId?: string | undefined;
  messages?: unknown[] | undefined;
  abortSignal?: AbortSignal | undefined;
}

function normalizeExecuteOptions(options?: InstantToolExecuteOptions): RequestOptions | undefined {
  if (!options) {
    return undefined;
  }
  const signal = options.signal ?? options.abortSignal;
  const out: RequestOptions = {};
  if (signal !== undefined) {
    out.signal = signal;
  }
  if (options.idempotencyKey !== undefined) {
    out.idempotencyKey = options.idempotencyKey;
  }
  if (options.timeoutMs !== undefined) {
    out.timeoutMs = options.timeoutMs;
  }
  if (options.headers !== undefined) {
    out.headers = options.headers;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Portable tool definition compatible with Vercel AI SDK (v4, v5, v6).
 * Both `inputSchema` (AI SDK v5/v6) and `parameters` (AI SDK v4) carry a
 * `Symbol.for("vercel.ai.schema")`-tagged schema accepted directly by `generateText` / `streamText`.
 */
export interface FlyMyAIInstantToolDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly name: string;
  readonly toolkit: string;
  readonly action: string;
  readonly description: string;
  readonly rawSchema: JsonSchemaObject;
  readonly inputSchema: VercelAICompatibleSchema<TInput>;
  readonly parameters: VercelAICompatibleSchema<TInput>;
  readonly execute: (
    input: TInput,
    options?: InstantToolExecuteOptions,
  ) => Promise<CustomToolCallResponse>;
}

export type BuiltinInstantToolKey =
  | "keenable_search"
  | "keenable_fetch"
  | "firecrawl_scrape"
  | "firecrawl_search"
  | "tavily_search"
  | "dataforseo_serp"
  | "elevenlabs_tts"
  | "whisper_transcribe";

export interface InstantToolsOptions {
  /**
   * Optional per-toolkit or per-preset owner `UserMcpTool` UUIDs passed as `connection_id`
   * to `tools.call` (NOT embedded customer connection IDs). Keys may be either a preset key
   * (e.g. `"firecrawl_scrape"`) or a toolkit slug (e.g. `"firecrawl"`). Preset keys take
   * precedence over toolkit slugs.
   */
  connectionIds?: Partial<Record<string, string>> | undefined;
  /**
   * Shorthand owner `UserMcpTool` UUID when all requested presets belong to a single toolkit.
   * Throws a `TypeError` if passed with presets from multiple distinct toolkits; use
   * `connectionIds` instead so a connection ID is never sent to a mismatched toolkit.
   */
  connectionId?: string | undefined;
  /** Optional addressable execution ID passed through to `tools.call`. */
  executionId?: string | undefined;
}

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
        mode: { type: "string", enum: ["pro", "realtime"], description: "Retrieval mode." },
        max_results: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  keenable_fetch: {
    toolkit: "keenable",
    action: "keenable_fetch",
    description:
      "Read any webpage as clean Markdown via FlyMy.AI Instant Keenable MCP (no external API key required).",
    schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http/https URL to read." },
        max_chars: { type: "integer", minimum: 1, description: "Optional max characters to return." },
        live: { type: "boolean", description: "Fetch live from the origin instead of indexed copy." },
        prompt: {
          type: "string",
          maxLength: 2000,
          description: "Optional extraction prompt (max 2000 chars).",
        },
      },
      required: ["url"],
      additionalProperties: false,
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
        only_main_content: { type: "boolean", description: "Strip boilerplate nav/footer." },
      },
      required: ["url"],
      additionalProperties: false,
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
        location: { type: "string", description: "Optional geo location, e.g. 'Germany'." },
      },
      required: ["query"],
      additionalProperties: false,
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
      additionalProperties: false,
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
        target_domain: { type: "string", description: "Optional bare domain to check rank for." },
        location_name: { type: "string", description: "Location name, e.g. 'United States'." },
        language_name: { type: "string", description: "Language name, e.g. 'English'." },
        depth: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["keyword"],
      additionalProperties: false,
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
        output_format: { type: "string", description: "Output format, e.g. 'mp3_44100_128'." },
      },
      required: ["text"],
      additionalProperties: false,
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
        prompt: { type: "string", description: "Optional style or vocabulary hint." },
        task: { type: "string", enum: ["transcribe", "translate"] },
      },
      required: ["audio_url"],
      additionalProperties: false,
    },
  },
};

export interface CustomInstantToolSpec {
  name: string;
  toolkit: string;
  action: string;
  description: string;
  inputSchema: JsonSchemaObject;
  connectionId?: string | undefined;
  executionId?: string | undefined;
}

export function flymyaiInstantTool(
  client: FlyMyAI,
  spec: CustomInstantToolSpec,
): FlyMyAIInstantToolDefinition {
  const schema = toVercelAISchema(spec.inputSchema) as VercelAICompatibleSchema;
  return {
    name: spec.name,
    toolkit: spec.toolkit,
    action: spec.action,
    description: spec.description,
    rawSchema: spec.inputSchema,
    inputSchema: schema,
    parameters: schema,
    execute: (input, options) =>
      client.tools.call(
        {
          tool: spec.toolkit,
          action: spec.action,
          arguments: input,
          ...(spec.connectionId !== undefined ? { connection_id: spec.connectionId } : {}),
          ...(spec.executionId !== undefined ? { execution_id: spec.executionId } : {}),
        },
        normalizeExecuteOptions(options),
      ),
  };
}

export function flymyaiInstantTools<K extends BuiltinInstantToolKey>(
  client: FlyMyAI,
  keys: readonly K[],
  toolOptions?: InstantToolsOptions,
): Record<K, FlyMyAIInstantToolDefinition> {
  if (toolOptions?.connectionId !== undefined) {
    const toolkits = new Set(keys.map((k) => PRESETS[k].toolkit));
    if (toolkits.size > 1) {
      throw new TypeError(
        `InstantToolsOptions.connectionId cannot be shared across multiple toolkits (${Array.from(toolkits).join(", ")}). ` +
          "Pass `connectionIds: { [toolkitOrPreset]: userMcpToolUuid }` instead.",
      );
    }
  }
  const out = {} as Record<K, FlyMyAIInstantToolDefinition>;
  for (const key of keys) {
    const preset = PRESETS[key];
    const schema = toVercelAISchema(preset.schema);
    const resolvedConnectionId =
      toolOptions?.connectionIds?.[key] ??
      toolOptions?.connectionIds?.[preset.toolkit] ??
      toolOptions?.connectionId;
    out[key] = {
      name: key,
      toolkit: preset.toolkit,
      action: preset.action,
      description: preset.description,
      rawSchema: preset.schema,
      inputSchema: schema,
      parameters: schema,
      execute: (input, options) => {
        const mapped = preset.mapArgs ? preset.mapArgs(input) : input;
        return client.tools.call(
          {
            tool: preset.toolkit,
            action: preset.action,
            arguments: mapped,
            ...(resolvedConnectionId !== undefined
              ? { connection_id: resolvedConnectionId }
              : {}),
            ...(toolOptions?.executionId !== undefined
              ? { execution_id: toolOptions.executionId }
              : {}),
          },
          normalizeExecuteOptions(options),
        );
      },
    };
  }
  return out;
}

export const BUILTIN_INSTANT_TOOL_KEYS: readonly BuiltinInstantToolKey[] = Object.keys(
  PRESETS,
) as BuiltinInstantToolKey[];
