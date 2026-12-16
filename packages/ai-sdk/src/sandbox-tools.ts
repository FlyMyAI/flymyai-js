import type {
  FlyMyAI,
  RequestOptions,
  SandboxAppScope,
  SandboxSizeTier,
} from "@flymyai/sdk";
import {
  toVercelAISchema,
  type InstantToolExecuteOptions,
  type JsonSchemaObject,
  type VercelAICompatibleSchema,
} from "./instant-tools.js";

export interface FlyMyAISandboxToolDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> {
  readonly name: string;
  readonly description: string;
  readonly rawSchema: JsonSchemaObject;
  readonly inputSchema: VercelAICompatibleSchema<TInput>;
  readonly parameters: VercelAICompatibleSchema<TInput>;
  execute(input: TInput, options?: InstantToolExecuteOptions): Promise<TOutput>;
}

export interface SandboxToolsOptions extends SandboxAppScope {
  /** Default TTL when the model omits `ttl_seconds` in `sandbox_create`. */
  defaultTtlSeconds?: number | undefined;
  /** Default Fluid ceiling applied to created sandboxes. */
  defaultFluidMaxRamGb?: number | undefined;
  /** Enable automatic OOM resize on `sandbox_run_command` by default. */
  autoResizeOnOOM?: boolean | undefined;
}

function normalizeOpts(options?: InstantToolExecuteOptions): RequestOptions | undefined {
  if (!options) {
    return undefined;
  }
  const out: RequestOptions = {};
  const signal = options.signal ?? options.abortSignal;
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

function makeTool<TInput extends Record<string, unknown>, TOutput>(
  name: string,
  description: string,
  schema: JsonSchemaObject,
  execute: (input: TInput, options?: InstantToolExecuteOptions) => Promise<TOutput>,
): FlyMyAISandboxToolDefinition<TInput, TOutput> {
  const vercelSchema = toVercelAISchema<TInput>(schema);
  return {
    name,
    description,
    rawSchema: schema,
    inputSchema: vercelSchema,
    parameters: vercelSchema,
    execute,
  };
}

/**
 * Returns a ready-to-drop set of Vercel AI SDK (v4, v5, v6) tools bound to one
 * declared `flymy/sandbox` resource in a FlyMy.AI App (`flymy.yaml`).
 *
 * Composes directly alongside `flymyaiInstantTools()` inside `generateText` / `streamText`
 * so agents can spin up Fluid CPU or GPU sandboxes, run commands with OOM auto-resize,
 * read/write files, snapshot/restore workspaces, open a GUI desktop, and connect to
 * the app's SQL DB, Cache, and Agents through scoped `fmsb1` handles.
 */
export function flymyaiSandboxTools(client: FlyMyAI, options: SandboxToolsOptions) {
  const { app, resource } = options;

  const sandbox_create = makeTool<
    {
      ttl_seconds?: number | undefined;
      size?: SandboxSizeTier | undefined;
      gpu_count?: number | undefined;
      gpu_memory_gb?: number | undefined;
      from_snapshot?: string | undefined;
      fluid_max_ram_gb?: number | undefined;
      idle_sleep_seconds?: number | undefined;
    },
    Record<string, unknown>
  >(
    "sandbox_create",
    "Create an isolated Fluid CPU or GPU Linux sandbox inside the FlyMy App (supports Docker, browser, desktop, snapshots, and live RAM/CPU hotplug).",
    {
      type: "object",
      properties: {
        ttl_seconds: { type: "integer", minimum: 60, maximum: 900, description: "Lease duration in seconds." },
        size: { type: "string", enum: ["micro", "small", "default", "large"], description: "Initial CPU/RAM tier." },
        gpu_count: { type: "integer", minimum: 0, maximum: 8, description: "Optional GPU count (0 for CPU)." },
        gpu_memory_gb: { type: "integer", minimum: 0, maximum: 4096, description: "Optional per-GPU VRAM in GiB." },
        from_snapshot: { type: "string", description: "Optional snapshot ID to clone from." },
        fluid_max_ram_gb: { type: "integer", minimum: 1, maximum: 64, description: "Fluid live RAM hotplug ceiling in GiB." },
        idle_sleep_seconds: { type: "integer", minimum: 60, maximum: 86400, description: "Optional auto-sleep timeout when idle." },
      },
      additionalProperties: false,
    },
    async (input, execOpts) => {
      const sb = await client.sandboxes.create(
        {
          app,
          resource,
          ttlSeconds: input.ttl_seconds ?? options.defaultTtlSeconds ?? 300,
          size: input.size,
          gpu:
            input.gpu_count && input.gpu_count > 0
              ? { count: input.gpu_count, memoryGb: input.gpu_memory_gb ?? 24 }
              : undefined,
          fromSnapshot: input.from_snapshot,
          fluidMaxRamGb: input.fluid_max_ram_gb ?? options.defaultFluidMaxRamGb,
          idleSleepSeconds: input.idle_sleep_seconds,
        },
        normalizeOpts(execOpts),
      );
      return sb.lastSummary;
    },
  );

  const sandbox_run_command = makeTool<
    {
      sandbox: string;
      command: string;
      timeout_seconds?: number | undefined;
      detached?: boolean | undefined;
      auto_resize_on_oom?: boolean | undefined;
      retry_on_oom?: boolean | undefined;
    },
    Record<string, unknown>
  >(
    "sandbox_run_command",
    "Execute a shell command inside a running sandbox. Supports detached processes and automatic Fluid RAM resize on OOM (exit 137).",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        command: { type: "string", description: "Shell command to execute." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 20 },
        detached: { type: "boolean" },
        auto_resize_on_oom: { type: "boolean", description: "Live hotplug 2x RAM/CPU if command hits OOM (137)." },
        retry_on_oom: { type: "boolean", description: "Re-run once automatically after live OOM resize (idempotent commands only)." },
      },
      required: ["sandbox", "command"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes.get(app, resource, input.sandbox).runCommand(input.command, {
        ...normalizeOpts(execOpts),
        timeoutSeconds: input.timeout_seconds,
        detached: input.detached,
        autoResizeOnOOM: input.auto_resize_on_oom ?? options.autoResizeOnOOM,
        retryOnOOM: input.retry_on_oom,
      }),
  );

  const sandbox_read_file = makeTool<
    { sandbox: string; path: string },
    { path: string; size: number; text: string }
  >(
    "sandbox_read_file",
    "Read a UTF-8 file (up to 1 MiB) from the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        path: { type: "string", description: "Absolute file path inside the sandbox." },
      },
      required: ["sandbox", "path"],
      additionalProperties: false,
    },
    async (input, execOpts) => {
      const file = await client.sandboxes
        .get(app, resource, input.sandbox)
        .readFile(input.path, normalizeOpts(execOpts));
      return { path: file.path, size: file.size, text: file.text() };
    },
  );

  const sandbox_write_file = makeTool<
    { sandbox: string; path: string; content: string },
    Record<string, unknown>
  >(
    "sandbox_write_file",
    "Write a UTF-8 text file (up to 1 MiB) into the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        path: { type: "string", description: "Absolute file path inside the sandbox." },
        content: { type: "string", description: "UTF-8 file content to write." },
      },
      required: ["sandbox", "path", "content"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes
        .get(app, resource, input.sandbox)
        .writeFile(input.path, input.content, normalizeOpts(execOpts)),
  );

  const sandbox_resize = makeTool<
    { sandbox: string; cpu?: number | undefined; ram_gb?: number | undefined },
    Record<string, unknown>
  >(
    "sandbox_resize",
    "Live-resize a Fluid sandbox VM's CPU and/or RAM without stopping running processes.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        cpu: { type: "integer", minimum: 1, maximum: 32 },
        ram_gb: { type: "integer", minimum: 1, maximum: 64 },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes
        .get(app, resource, input.sandbox)
        .resize({ cpu: input.cpu, ramGb: input.ram_gb }, normalizeOpts(execOpts)),
  );

  const sandbox_snapshot = makeTool<
    { sandbox: string; name?: string | undefined },
    Record<string, unknown>
  >(
    "sandbox_snapshot",
    "Capture an instant copy-on-write snapshot of the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        name: { type: "string", description: "Optional snapshot name." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes
        .get(app, resource, input.sandbox)
        .snapshot(input.name, normalizeOpts(execOpts)),
  );

  const sandbox_desktop = makeTool<
    { sandbox: string },
    { url?: string | null | undefined; provisioning: boolean }
  >(
    "sandbox_desktop",
    "Get a short-lived signed WebRTC/noVNC GUI desktop URL for browser or computer-use workflows.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes.get(app, resource, input.sandbox).desktop(normalizeOpts(execOpts)),
  );

  const sandbox_connect = makeTool<
    { sandbox: string },
    Record<string, unknown>
  >(
    "sandbox_connect",
    "Mint a scoped App Call Plane delegation handle so code in the sandbox can securely access this app's SQL DB, Cache, Agents, and Artifacts.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes.get(app, resource, input.sandbox).connect(normalizeOpts(execOpts)),
  );

  const sandbox_stop = makeTool<
    { sandbox: string },
    Record<string, unknown>
  >(
    "sandbox_stop",
    "Stop and release a sandbox lease.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    (input, execOpts) =>
      client.sandboxes.get(app, resource, input.sandbox).stop(normalizeOpts(execOpts)),
  );

  return {
    sandbox_create,
    sandbox_run_command,
    sandbox_read_file,
    sandbox_write_file,
    sandbox_resize,
    sandbox_snapshot,
    sandbox_desktop,
    sandbox_connect,
    sandbox_stop,
  };
}
