import {
  FlyMyAIValidationError,
  type FlyMyAI,
  type RequestOptions,
  type SandboxAppScope,
  type SandboxCommandResult,
  type SandboxConnectResult,
  type SandboxDesktopResult,
  type SandboxResizeResult,
  type SandboxSizeTier,
  type SandboxSnapshotResult,
  type SandboxSummary,
  type SandboxWriteFileResult,
} from "@flymyai/sdk";
import {
  toVercelAISchema,
  type InstantToolExecuteOptions,
  type JsonSchemaObject,
  type VercelAICompatibleSchema,
  type VercelAISchemaValidator,
} from "./instant-tools.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SNAPSHOT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;
const UTF8_ENCODER = new TextEncoder();

export interface FlyMyAISandboxToolDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> {
  readonly name: string;
  readonly description: string;
  readonly rawSchema: JsonSchemaObject;
  readonly inputSchema: VercelAICompatibleSchema<TInput>;
  readonly parameters: VercelAICompatibleSchema<TInput>;
  readonly execute: (input: TInput, options?: InstantToolExecuteOptions) => Promise<TOutput>;
}

export interface SandboxIdempotencyContext {
  readonly runId: string;
  readonly toolCallId: string;
  readonly action: string;
  readonly app: string;
  readonly resource: string;
}

export interface SandboxToolsOptions extends SandboxAppScope {
  /** Default TTL when the model omits `ttl_seconds` in `sandbox_create`. */
  defaultTtlSeconds?: number | undefined;
  /** Default Fluid ceiling applied to created sandboxes. */
  defaultFluidMaxRamGb?: number | undefined;
  /** Enable automatic OOM resize on `sandbox_run_command` by default. */
  autoResizeOnOOM?: boolean | undefined;
  /**
   * Explicit application-level permission for automatic command re-execution after OOM resize.
   * Defaults to `false` so a model cannot silently replay non-idempotent shell commands.
   */
  allowCommandReplayOnOOM?: boolean | undefined;
  /**
   * Wait until created sandboxes reach `running` by default inside `sandbox_create` (default `true`).
   * Set to `false` to return immediately and let the agent poll `sandbox_status` / `sandbox_wait_until_ready`.
   */
  waitUntilReadyByDefault?: boolean | undefined;
  /** Default bounded readiness timeout in ms when `sandbox_create` waits (default `30000`). */
  defaultReadyTimeoutMs?: number | undefined;
  /**
   * Stable run identifier used with `toolCallId` to derive deterministic idempotency keys across
   * worker restarts and replayed tool turns. Note: `toolCallId` alone is not globally unique across
   * independent agent runs; always supply a distinct `runId` per agent execution.
   */
  runId?: string | undefined;
  /** Optional custom idempotency key derivation hook for mutating tool calls. */
  idempotencyKeyFor?: ((context: SandboxIdempotencyContext) => string | Promise<string>) | undefined;
  /**
   * Emit OpenAI strict-mode compatible schemas (all properties listed in `required`, optional
   * fields typed as `[<type>, "null"]`, and `null` values normalized to `undefined` on execute).
   */
  strictSchemas?: boolean | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Pure portable 128-bit FNV-1a-derived hex digest for deterministic bounded idempotency keys. */
function deterministicKeyHash(parts: readonly string[]): string {
  const bytes = UTF8_ENCODER.encode(parts.join("\x1f"));
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b];
  let h0 = seeds[0]!;
  let h1 = seeds[1]!;
  let h2 = seeds[2]!;
  let h3 = seeds[3]!;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h0 = Math.imul(h0 ^ b, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ (b ^ 0x5a), 0xc2b2ae35) >>> 0;
    h3 = Math.imul(h3 ^ ((b * 31 + i) & 0xff), 0x27d4eb2d) >>> 0;
  }
  return (
    "fmsb-" +
    h0.toString(16).padStart(8, "0") +
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0")
  );
}

function toStrictSchema(schema: JsonSchemaObject): JsonSchemaObject {
  const requiredSet = new Set(schema.required ?? []);
  const strictProps: Record<string, Record<string, unknown>> = {};
  const allKeys = Object.keys(schema.properties);
  for (const key of allKeys) {
    const prop = schema.properties[key]!;
    if (requiredSet.has(key)) {
      strictProps[key] = { ...prop };
      continue;
    }
    const copy: Record<string, unknown> = { ...prop };
    const t = copy.type;
    if (typeof t === "string") {
      copy.type = [t, "null"];
    } else if (Array.isArray(t) && !t.includes("null")) {
      copy.type = [...t, "null"];
    }
    if (Array.isArray(copy.enum) && !copy.enum.includes(null)) {
      copy.enum = [...copy.enum, null];
    }
    strictProps[key] = copy;
  }
  return {
    type: "object",
    properties: strictProps,
    required: allKeys,
    additionalProperties: false,
  };
}

function validateAgainstObjectSchema<TInput extends Record<string, unknown>>(
  baseSchema: JsonSchemaObject,
  rawValue: unknown,
  allowNullableOptional: boolean,
  extraCheck?: (normalized: TInput) => string | undefined,
): { success: true; value: TInput } | { success: false; error: Error } {
  const fail = (message: string): { success: false; error: Error } => ({
    success: false,
    error: new FlyMyAIValidationError(message, { status: 400 }),
  });

  if (!isPlainRecord(rawValue)) {
    return fail("Tool input must be a JSON object.");
  }

  const allowedKeys = new Set(Object.keys(baseSchema.properties));
  if (baseSchema.additionalProperties === false) {
    for (const key of Object.keys(rawValue)) {
      if (!allowedKeys.has(key)) {
        return fail(`Unexpected property "${key}".`);
      }
    }
  }

  const requiredKeys = new Set(baseSchema.required ?? []);
  const normalized: Record<string, unknown> = {};

  for (const [key, prop] of Object.entries(baseSchema.properties)) {
    const val = rawValue[key];
    if (val === undefined) {
      if (requiredKeys.has(key)) {
        return fail(`Missing required property "${key}".`);
      }
      continue;
    }
    if (val === null) {
      if (allowNullableOptional && !requiredKeys.has(key)) {
        continue;
      }
      return fail(`Property "${key}" must not be null.`);
    }

    const expectedType = prop.type;
    if (expectedType === "string") {
      if (typeof val !== "string" || val.includes("\0")) {
        return fail(`Property "${key}" must be a valid string.`);
      }
      if (prop.minLength !== undefined && val.length < Number(prop.minLength)) {
        return fail(`Property "${key}" must not be empty.`);
      }
      if (prop.maxLength !== undefined && UTF8_ENCODER.encode(val).byteLength > Number(prop.maxLength)) {
        return fail(`Property "${key}" exceeds maximum length of ${prop.maxLength} bytes.`);
      }
    } else if (expectedType === "boolean") {
      if (typeof val !== "boolean") {
        return fail(`Property "${key}" must be a boolean.`);
      }
    } else if (expectedType === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
        return fail(`Property "${key}" must be a finite integer.`);
      }
      if (prop.minimum !== undefined && val < Number(prop.minimum)) {
        return fail(`Property "${key}" must be >= ${prop.minimum}.`);
      }
      if (prop.maximum !== undefined && val > Number(prop.maximum)) {
        return fail(`Property "${key}" must be <= ${prop.maximum}.`);
      }
    } else if (expectedType === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return fail(`Property "${key}" must be a finite number.`);
      }
      if (prop.minimum !== undefined && val < Number(prop.minimum)) {
        return fail(`Property "${key}" must be >= ${prop.minimum}.`);
      }
      if (prop.maximum !== undefined && val > Number(prop.maximum)) {
        return fail(`Property "${key}" must be <= ${prop.maximum}.`);
      }
    }

    if (Array.isArray(prop.enum) && !prop.enum.includes(val)) {
      return fail(`Property "${key}" must be one of: ${prop.enum.join(", ")}.`);
    }

    if (key === "sandbox" && (typeof val !== "string" || !UUID_RE.test(val))) {
      return fail(`Property "sandbox" must be a valid lease UUID.`);
    }

    normalized[key] = val;
  }

  const typed = normalized as TInput;
  if (extraCheck) {
    const extraError = extraCheck(typed);
    if (extraError) {
      return fail(extraError);
    }
  }
  return { success: true, value: typed };
}

async function resolveExecuteOpts(
  action: string,
  isMutating: boolean,
  toolOptions: SandboxToolsOptions,
  execOpts?: InstantToolExecuteOptions,
): Promise<RequestOptions | undefined> {
  const out: RequestOptions = {};
  const signal = execOpts?.signal ?? execOpts?.abortSignal;
  if (signal !== undefined) {
    out.signal = signal;
  }
  if (execOpts?.timeoutMs !== undefined) {
    out.timeoutMs = execOpts.timeoutMs;
  }
  if (execOpts?.headers !== undefined) {
    out.headers = execOpts.headers;
  }
  if (execOpts?.idempotencyKey !== undefined) {
    out.idempotencyKey = execOpts.idempotencyKey;
  } else if (isMutating && execOpts?.toolCallId) {
    const runId = toolOptions.runId;
    if (toolOptions.idempotencyKeyFor && runId !== undefined) {
      out.idempotencyKey = await toolOptions.idempotencyKeyFor({
        runId,
        toolCallId: execOpts.toolCallId,
        action,
        app: toolOptions.app,
        resource: toolOptions.resource,
      });
    } else if (runId !== undefined && runId.trim().length > 0) {
      out.idempotencyKey = deterministicKeyHash([
        runId,
        toolOptions.app,
        toolOptions.resource,
        action,
        execOpts.toolCallId,
      ]);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function makeValidatedTool<TInput extends Record<string, unknown>, TOutput>(
  name: string,
  description: string,
  baseSchema: JsonSchemaObject,
  strictSchemas: boolean,
  extraCheck: ((input: TInput) => string | undefined) | undefined,
  handler: (input: TInput, options?: InstantToolExecuteOptions) => Promise<TOutput>,
): FlyMyAISandboxToolDefinition<TInput, TOutput> {
  const wireSchema = strictSchemas ? toStrictSchema(baseSchema) : baseSchema;
  const validator: VercelAISchemaValidator<TInput> = (value: unknown) =>
    validateAgainstObjectSchema<TInput>(baseSchema, value, strictSchemas, extraCheck);
  const vercelSchema = toVercelAISchema<TInput>(wireSchema, validator);
  return {
    name,
    description,
    rawSchema: wireSchema,
    inputSchema: vercelSchema,
    parameters: vercelSchema,
    execute: async (input: TInput, options?: InstantToolExecuteOptions): Promise<TOutput> => {
      const checked = validator(input);
      if (!checked.success) {
        throw checked.error;
      }
      return handler(checked.value, options);
    },
  };
}

/**
 * Returns a ready-to-drop set of Vercel AI SDK (v4, v5, v6) tools bound to one
 * declared `flymy/sandbox` resource in a FlyMy.AI App (`flymy.yaml`).
 *
 * Composes directly alongside `flymyaiInstantTools()` inside `generateText` / `streamText`
 * so agents can spin up Fluid CPU or GPU sandboxes, wait for readiness, run foreground or
 * detached commands with safe OOM auto-resize, read/write files, snapshot/restore workspaces,
 * open a GUI desktop, and connect to the app's SQL DB, Cache, and Agents through scoped `fmsb1` handles.
 */
export function flymyaiSandboxTools(client: FlyMyAI, options: SandboxToolsOptions) {
  const { app, resource } = options;
  const strict = options.strictSchemas === true;
  const waitByDefault = options.waitUntilReadyByDefault ?? true;
  const defaultReadyTimeoutMs = options.defaultReadyTimeoutMs ?? 30_000;
  const allowReplayOnOOM = options.allowCommandReplayOnOOM === true;

  const sandbox_create = makeValidatedTool<
    {
      ttl_seconds?: number | undefined;
      size?: SandboxSizeTier | undefined;
      gpu_count?: number | undefined;
      gpu_memory_gb?: number | undefined;
      from_snapshot?: string | undefined;
      fluid_max_cpu?: number | undefined;
      fluid_max_ram_gb?: number | undefined;
      idle_sleep_seconds?: number | undefined;
      wait_until_ready?: boolean | undefined;
      ready_timeout_ms?: number | undefined;
    },
    SandboxSummary
  >(
    "sandbox_create",
    "Create an isolated Fluid CPU or GPU Linux sandbox inside the FlyMy App (supports Docker, browser, desktop, snapshots, and live RAM/CPU hotplug).",
    {
      type: "object",
      properties: {
        ttl_seconds: { type: "integer", minimum: 60, maximum: 900, description: "Lease duration in seconds." },
        size: { type: "string", enum: ["micro", "small", "default", "large"], description: "Initial CPU/RAM tier." },
        gpu_count: { type: "integer", minimum: 0, maximum: 8, description: "Optional GPU count (0 for CPU)." },
        gpu_memory_gb: { type: "integer", minimum: 0, maximum: 4096, description: "Optional per-GPU VRAM in GiB (requires gpu_count > 0)." },
        from_snapshot: { type: "string", minLength: 1, maxLength: 128, description: "Optional qualified snapshot reference '<instance>/<snapshot>' (Incus) or snapshot ID to clone from." },
        fluid_max_cpu: { type: "integer", minimum: 1, maximum: 32, description: "Fluid live vCPU hotplug ceiling." },
        fluid_max_ram_gb: { type: "integer", minimum: 1, maximum: 64, description: "Fluid live RAM hotplug ceiling in GiB." },
        idle_sleep_seconds: { type: "integer", minimum: 60, maximum: 86400, description: "Optional auto-sleep timeout when idle." },
        wait_until_ready: { type: "boolean", description: "Wait until sandbox reaches running before returning." },
        ready_timeout_ms: { type: "integer", minimum: 100, maximum: 300000, description: "Max ms to wait for readiness." },
      },
      additionalProperties: false,
    },
    strict,
    (input) => {
      const gpus = input.gpu_count ?? 0;
      const vram = input.gpu_memory_gb ?? 0;
      if (gpus === 0 && vram > 0) {
        return "gpu_memory_gb requires gpu_count > 0.";
      }
      if (gpus > 0 && input.gpu_memory_gb !== undefined && vram <= 0) {
        return "gpu_memory_gb must be > 0 when gpu_count > 0.";
      }
      return undefined;
    },
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_create", true, options, execOpts);
      const shouldWait = input.wait_until_ready !== undefined ? input.wait_until_ready : waitByDefault;
      const sb = await client.sandboxes.create(
        {
          app,
          resource,
          ttlSeconds: input.ttl_seconds ?? options.defaultTtlSeconds ?? 300,
          size: input.size,
          gpu:
            input.gpu_count !== undefined && input.gpu_count > 0
              ? { count: input.gpu_count, memoryGb: input.gpu_memory_gb ?? 24 }
              : undefined,
          fromSnapshot: input.from_snapshot,
          fluidMaxCpu: input.fluid_max_cpu,
          fluidMaxRamGb: input.fluid_max_ram_gb ?? options.defaultFluidMaxRamGb,
          idleSleepSeconds: input.idle_sleep_seconds,
          waitUntilReady: shouldWait,
          readyTimeoutMs: shouldWait ? (input.ready_timeout_ms ?? defaultReadyTimeoutMs) : undefined,
        },
        reqOpts,
      );
      return sb.lastSummary;
    },
  );

  const sandbox_status = makeValidatedTool<{ sandbox: string }, SandboxSummary>(
    "sandbox_status",
    "Check the current lifecycle status, billing summary, and capabilities of a sandbox lease.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_status", false, options, execOpts);
      return client.sandboxes.get(app, resource, input.sandbox).status(reqOpts);
    },
  );

  const sandbox_wait_until_ready = makeValidatedTool<
    { sandbox: string; timeout_ms?: number | undefined },
    SandboxSummary
  >(
    "sandbox_wait_until_ready",
    "Poll a pending or starting sandbox until it reaches the running state (or fails/times out).",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        timeout_ms: { type: "integer", minimum: 100, maximum: 300000, description: "Max wait duration in ms." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_status", false, options, execOpts);
      return client.sandboxes.get(app, resource, input.sandbox).waitUntilReady({
        timeoutMs: input.timeout_ms ?? defaultReadyTimeoutMs,
        requestTimeoutMs: reqOpts?.timeoutMs,
        headers: reqOpts?.headers,
        signal: reqOpts?.signal,
      });
    },
  );

  const sandbox_run_command = makeValidatedTool<
    {
      sandbox: string;
      command: string;
      timeout_seconds?: number | undefined;
      detached?: boolean | undefined;
      auto_resize_on_oom?: boolean | undefined;
      retry_on_oom?: boolean | undefined;
    },
    SandboxCommandResult
  >(
    "sandbox_run_command",
    "Execute a shell command inside a running sandbox. Supports detached processes and automatic Fluid RAM resize on confirmed OOM (exit 137).",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        command: { type: "string", minLength: 1, maxLength: 32768, description: "Shell command to execute." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 20 },
        detached: { type: "boolean" },
        auto_resize_on_oom: { type: "boolean", description: "Live hotplug 2x RAM/CPU if command hits OOM (137)." },
        retry_on_oom: { type: "boolean", description: "Re-run once automatically after live OOM resize (requires allowCommandReplayOnOOM)." },
      },
      required: ["sandbox", "command"],
      additionalProperties: false,
    },
    strict,
    (input) => {
      const detached = input.detached === true;
      const autoResize =
        input.auto_resize_on_oom !== undefined
          ? input.auto_resize_on_oom === true
          : !detached && options.autoResizeOnOOM === true;
      const retry = input.retry_on_oom === true;
      if (detached && (autoResize || retry)) {
        return "auto_resize_on_oom and retry_on_oom cannot be used with detached: true.";
      }
      if (retry && !allowReplayOnOOM) {
        return "retry_on_oom is disabled by default; set SandboxToolsOptions.allowCommandReplayOnOOM = true to allow automatic command replay.";
      }
      if (retry && !autoResize) {
        return "retry_on_oom requires auto_resize_on_oom: true.";
      }
      return undefined;
    },
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_command", true, options, execOpts);
      const detached = input.detached === true;
      const autoResize =
        input.auto_resize_on_oom !== undefined
          ? input.auto_resize_on_oom === true
          : !detached && options.autoResizeOnOOM === true;
      const retry = input.retry_on_oom === true;
      return client.sandboxes.get(app, resource, input.sandbox).runCommand(input.command, {
        ...reqOpts,
        timeoutSeconds: input.timeout_seconds,
        detached,
        autoResizeOnOOM: autoResize,
        retryOnOOM: retry,
      });
    },
  );

  const sandbox_command_status = makeValidatedTool<
    { sandbox: string; process_id: number },
    SandboxCommandResult
  >(
    "sandbox_command_status",
    "Poll status and stdout/stderr output of a detached command started with sandbox_run_command(detached: true).",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        process_id: { type: "integer", minimum: 1, maximum: 2147483647, description: "Detached process ID." },
      },
      required: ["sandbox", "process_id"],
      additionalProperties: false,
    },
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_command_status", false, options, execOpts);
      return client.sandboxes
        .get(app, resource, input.sandbox)
        .commandStatus(input.process_id, reqOpts);
    },
  );

  const sandbox_read_file = makeValidatedTool<
    { sandbox: string; path: string },
    { path: string; size: number; text: string }
  >(
    "sandbox_read_file",
    "Read a UTF-8 file (up to 1 MiB) from the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        path: { type: "string", minLength: 1, maxLength: 512, description: "Absolute file path inside the sandbox." },
      },
      required: ["sandbox", "path"],
      additionalProperties: false,
    },
    strict,
    (input) =>
      !input.path.startsWith("/") || input.path.split("/").some((s) => s === "..")
        ? "path must be an absolute path without '..' segments."
        : undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_read_file", false, options, execOpts);
      const file = await client.sandboxes
        .get(app, resource, input.sandbox)
        .readFile(input.path, reqOpts);
      return { path: file.path, size: file.size, text: file.text() };
    },
  );

  const sandbox_write_file = makeValidatedTool<
    { sandbox: string; path: string; content: string },
    SandboxWriteFileResult
  >(
    "sandbox_write_file",
    "Write a UTF-8 text file (up to 1 MiB) into the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        path: { type: "string", minLength: 1, maxLength: 512, description: "Absolute file path inside the sandbox." },
        content: { type: "string", description: "UTF-8 file content to write." },
      },
      required: ["sandbox", "path", "content"],
      additionalProperties: false,
    },
    strict,
    (input) => {
      if (!input.path.startsWith("/") || input.path.split("/").some((s) => s === "..")) {
        return "path must be an absolute path without '..' segments.";
      }
      if (UTF8_ENCODER.encode(input.content).byteLength > 1024 * 1024) {
        return "content exceeds 1 MiB sandbox file limit.";
      }
      return undefined;
    },
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_write_file", true, options, execOpts);
      return client.sandboxes
        .get(app, resource, input.sandbox)
        .writeFile(input.path, input.content, reqOpts);
    },
  );

  const sandbox_resize = makeValidatedTool<
    { sandbox: string; cpu?: number | undefined; ram_gb?: number | undefined },
    SandboxResizeResult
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
    strict,
    (input) =>
      input.cpu === undefined && input.ram_gb === undefined
        ? "Specify at least one of cpu or ram_gb."
        : undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_resize", true, options, execOpts);
      return client.sandboxes
        .get(app, resource, input.sandbox)
        .resize({ cpu: input.cpu, ramGb: input.ram_gb }, reqOpts);
    },
  );

  const sandbox_snapshot = makeValidatedTool<
    { sandbox: string; name?: string | undefined },
    SandboxSnapshotResult
  >(
    "sandbox_snapshot",
    "Capture an instant copy-on-write snapshot of the sandbox filesystem.",
    {
      type: "object",
      properties: {
        sandbox: { type: "string", description: "Sandbox lease UUID." },
        name: { type: "string", minLength: 1, maxLength: 63, description: "Optional snapshot name ([a-zA-Z0-9._-], max 63 chars)." },
      },
      required: ["sandbox"],
      additionalProperties: false,
    },
    strict,
    (input) =>
      input.name !== undefined && !SNAPSHOT_NAME_RE.test(input.name)
        ? "name must start with an alphanumeric character and match [a-zA-Z0-9._-] (max 63 chars)."
        : undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_snapshot_create", true, options, execOpts);
      return client.sandboxes
        .get(app, resource, input.sandbox)
        .snapshot(input.name, reqOpts);
    },
  );

  const sandbox_desktop = makeValidatedTool<{ sandbox: string }, SandboxDesktopResult>(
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
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_desktop", false, options, execOpts);
      return client.sandboxes.get(app, resource, input.sandbox).desktop(reqOpts);
    },
  );

  const sandbox_connect = makeValidatedTool<{ sandbox: string }, SandboxConnectResult>(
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
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_connect", true, options, execOpts);
      return client.sandboxes.get(app, resource, input.sandbox).connect(reqOpts);
    },
  );

  const sandbox_stop = makeValidatedTool<{ sandbox: string }, SandboxSummary>(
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
    strict,
    undefined,
    async (input, execOpts) => {
      const reqOpts = await resolveExecuteOpts("sandbox_stop", true, options, execOpts);
      return client.sandboxes.get(app, resource, input.sandbox).stop(reqOpts);
    },
  );

  return {
    sandbox_create,
    sandbox_status,
    sandbox_wait_until_ready,
    sandbox_run_command,
    sandbox_command_status,
    sandbox_read_file,
    sandbox_write_file,
    sandbox_resize,
    sandbox_snapshot,
    sandbox_desktop,
    sandbox_connect,
    sandbox_stop,
  };
}
