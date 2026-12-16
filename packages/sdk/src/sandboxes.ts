import { FlyMyAIError, FlyMyAITimeoutError, FlyMyAIValidationError } from "./errors.js";
import { HttpTransport, generateIdempotencyKey, validateTimeoutMs } from "./http.js";
import type { RequestOptions } from "./types.js";

const MAX_SANDBOX_FILE_BYTES = 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_WAIT_INTERVAL_MS = 1_000;

export type SandboxSizeTier = "micro" | "small" | "default" | "large";

export type SandboxActionName =
  | "sandbox_create"
  | "sandbox_list"
  | "sandbox_status"
  | "sandbox_command"
  | "sandbox_command_status"
  | "sandbox_read_file"
  | "sandbox_write_file"
  | "sandbox_desktop"
  | "sandbox_stop"
  | "sandbox_connect"
  | "sandbox_revoke"
  | "sandbox_resize"
  | "sandbox_sleep"
  | "sandbox_resume"
  | "sandbox_snapshot_create"
  | "sandbox_snapshot_list"
  | "sandbox_snapshot_restore"
  | "sandbox_snapshot_delete";

const READ_ACTIONS = new Set<SandboxActionName>([
  "sandbox_list",
  "sandbox_status",
  "sandbox_command_status",
  "sandbox_read_file",
  "sandbox_desktop",
  "sandbox_snapshot_list",
]);

export interface SandboxAppScope {
  /** Applied FlyMy.AI app slug (`owner/name`). */
  app: string;
  /** Declared `flymy/sandbox` resource in `flymy.yaml` (e.g. `workspace.tool`). */
  resource: string;
}

export interface CreateSandboxInput extends SandboxAppScope {
  ttlSeconds?: number | undefined;
  size?: SandboxSizeTier | undefined;
  gpu?: { count: number; memoryGb: number } | undefined;
  fromSnapshot?: string | undefined;
  fluidMaxCpu?: number | undefined;
  fluidMaxRamGb?: number | undefined;
  idleSleepSeconds?: number | undefined;
  /** When true (default false), polls `sandbox_status` until the lease reaches `running`. */
  waitUntilReady?: boolean | undefined;
  readyTimeoutMs?: number | undefined;
}

export interface SandboxSummary {
  sandbox: string;
  status: string;
  provider?: string | undefined;
  expires_at?: string | undefined;
  [key: string]: unknown;
}

export interface RunCommandOptions extends RequestOptions {
  timeoutSeconds?: number | undefined;
  detached?: boolean | undefined;
  autoResizeOnOOM?: boolean | undefined;
  retryOnOOM?: boolean | undefined;
}

export interface SandboxCommandResult {
  exitCode?: number | null | undefined;
  stdout?: string | undefined;
  stderr?: string | undefined;
  status?: string | undefined;
  processId?: number | undefined;
  oomDetected?: boolean | undefined;
  autoResized?: boolean | undefined;
  resizedTo?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface SandboxFileResult {
  path: string;
  encoding: string;
  content: string;
  size: number;
  bytes(): Uint8Array;
  text(): string;
}

export interface SandboxResizeInput {
  cpu?: number | undefined;
  ramGb?: number | undefined;
}

export interface SandboxResizeResult {
  previousCpu?: number | undefined;
  previousRamGb?: number | undefined;
  previous_cpu?: number | undefined;
  previous_ram_gb?: number | undefined;
  cpu?: number | undefined;
  ramGb?: number | undefined;
  ram_gb?: number | undefined;
  hotplugCount?: number | undefined;
  live?: boolean | undefined;
  [key: string]: unknown;
}

export interface SandboxSnapshotResult {
  id?: string | undefined;
  snapshot?: string | undefined;
  ref?: string | undefined;
  created_at?: string | undefined;
  [key: string]: unknown;
}

export interface SandboxDesktopResult {
  url?: string | null | undefined;
  provisioning: boolean;
}

export interface SandboxConnectResult {
  connected?: boolean | undefined;
  sdk_path?: string | undefined;
  expires_at?: string | undefined;
  token?: string | undefined;
  endpoint?: string | undefined;
  calls?: unknown[] | undefined;
  [key: string]: unknown;
}

export interface SandboxWaitOptions {
  timeoutMs?: number | undefined;
  intervalMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

function encodeBase64(data: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(data).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i] ?? 0);
  }
  return btoa(binary);
}

function decodeBase64(encoded: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(encoded, "base64"));
  }
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function assertNonEmptyScope(app: string, resource: string): void {
  if (typeof app !== "string" || app.trim().length === 0) {
    throw new FlyMyAIValidationError("Sandbox app slug (owner/name) is required.", { status: 400 });
  }
  if (typeof resource !== "string" || resource.trim().length === 0) {
    throw new FlyMyAIValidationError("Sandbox resource name (e.g. workspace.tool) is required.", { status: 400 });
  }
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Wait aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Wait aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Bound handle to one FlyMy.AI Fluid CPU/GPU Sandbox lease inside an applied App.
 * Combines `@vercel/sandbox`-style ergonomics (`runCommand`, `readFile`, `writeFile`,
 * `snapshot`, `resize`, `sleep`, `resume`) with FlyMy's delegated App Call Plane (`connect()`),
 * allowing code inside the sandbox to safely call the app's SQL DB, Cache, Agents, and Artifacts.
 */
export class FlyMySandbox {
  readonly id: string;
  readonly app: string;
  readonly resource: string;
  #sandboxes: SandboxesResource;
  #lastSummary: SandboxSummary;

  constructor(
    sandboxes: SandboxesResource,
    app: string,
    resource: string,
    summary: SandboxSummary,
  ) {
    if (!summary.sandbox || typeof summary.sandbox !== "string") {
      throw new FlyMyAIError("Sandbox response is missing a valid lease UUID.");
    }
    this.#sandboxes = sandboxes;
    this.app = app;
    this.resource = resource;
    this.id = summary.sandbox;
    this.#lastSummary = summary;
  }

  get lastSummary(): SandboxSummary {
    return this.#lastSummary;
  }

  async status(options?: RequestOptions): Promise<SandboxSummary> {
    const res = await this.#sandboxes.callAction<SandboxSummary>(
      "sandbox_status",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
    this.#lastSummary = res;
    return res;
  }

  async waitUntilReady(options?: SandboxWaitOptions): Promise<SandboxSummary> {
    const timeoutMs = validateTimeoutMs(options?.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, "timeoutMs");
    const intervalMs = Math.max(100, options?.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const current = await this.status({ signal: options?.signal });
      const state = String(current.status ?? "").toLowerCase();
      if (state === "running") {
        return current;
      }
      if (state === "failed" || state === "stopped" || state === "deleted") {
        throw new FlyMyAIError(`Sandbox ${this.id} entered terminal state "${state}" before becoming ready.`);
      }
      if (Date.now() >= deadline) {
        throw new FlyMyAITimeoutError(`Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`);
      }
      await delayMs(Math.min(intervalMs, Math.max(50, deadline - Date.now())), options?.signal);
    }
  }

  runCommand(command: string, options?: RunCommandOptions): Promise<SandboxCommandResult> {
    const input: Record<string, unknown> = {
      sandbox: this.id,
      command,
      timeout_seconds: options?.timeoutSeconds ?? 20,
      detached: options?.detached ?? false,
    };
    if (options?.autoResizeOnOOM) {
      input.auto_resize_on_oom = true;
    }
    if (options?.retryOnOOM) {
      input.retry_on_oom = true;
    }
    return this.#sandboxes.callAction<SandboxCommandResult>(
      "sandbox_command",
      { app: this.app, resource: this.resource, input },
      options,
    );
  }

  commandStatus(processId: number, options?: RequestOptions): Promise<SandboxCommandResult> {
    return this.#sandboxes.callAction<SandboxCommandResult>(
      "sandbox_command_status",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, process_id: processId } },
      options,
    );
  }

  async readFile(path: string, options?: RequestOptions): Promise<SandboxFileResult> {
    const raw = await this.#sandboxes.callAction<{
      path: string;
      encoding: string;
      content: string;
      size: number;
    }>(
      "sandbox_read_file",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, path } },
      options,
    );
    const content = typeof raw.content === "string" ? raw.content : "";
    return {
      path: raw.path ?? path,
      encoding: raw.encoding ?? "base64",
      content,
      size: typeof raw.size === "number" ? raw.size : 0,
      bytes(): Uint8Array {
        return decodeBase64(content);
      },
      text(): string {
        return new TextDecoder().decode(decodeBase64(content));
      },
    };
  }

  writeFile(
    path: string,
    content: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<Record<string, unknown>> {
    const rawBytes =
      typeof content === "string" ? new TextEncoder().encode(content) : content;
    if (rawBytes.byteLength > MAX_SANDBOX_FILE_BYTES) {
      throw new FlyMyAIValidationError("Sandbox files are at most 1 MiB.", { status: 413 });
    }
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_write_file",
      {
        app: this.app,
        resource: this.resource,
        input: {
          sandbox: this.id,
          path,
          content_base64: encodeBase64(rawBytes),
        },
      },
      options,
    );
  }

  /** Live Fluid resize (QEMU CPU/RAM hotplug up or virtio-balloon shrink down). */
  resize(input: SandboxResizeInput, options?: RequestOptions): Promise<SandboxResizeResult> {
    if (input.cpu === undefined && input.ramGb === undefined) {
      throw new FlyMyAIValidationError("Specify cpu and/or ramGb for sandbox resize.", { status: 400 });
    }
    const payload: Record<string, unknown> = { sandbox: this.id };
    if (input.cpu !== undefined) {
      payload.cpu = input.cpu;
    }
    if (input.ramGb !== undefined) {
      payload.ram_gb = input.ramGb;
    }
    return this.#sandboxes.callAction<SandboxResizeResult>(
      "sandbox_resize",
      { app: this.app, resource: this.resource, input: payload },
      options,
    );
  }

  sleep(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_sleep",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  resume(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_resume",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  snapshot(name?: string, options?: RequestOptions): Promise<SandboxSnapshotResult> {
    const input: Record<string, unknown> = { sandbox: this.id };
    if (name !== undefined && name.length > 0) {
      input.name = name;
    }
    return this.#sandboxes.callAction<SandboxSnapshotResult>(
      "sandbox_snapshot_create",
      { app: this.app, resource: this.resource, input },
      options,
    );
  }

  listSnapshots(options?: RequestOptions): Promise<{ snapshots: SandboxSnapshotResult[] }> {
    return this.#sandboxes.callAction<{ snapshots: SandboxSnapshotResult[] }>(
      "sandbox_snapshot_list",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  restoreSnapshot(snapshot: string, options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_snapshot_restore",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, snapshot } },
      options,
    );
  }

  deleteSnapshot(snapshot: string, options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_snapshot_delete",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, snapshot } },
      options,
    );
  }

  desktop(options?: RequestOptions): Promise<SandboxDesktopResult> {
    return this.#sandboxes.callAction<SandboxDesktopResult>(
      "sandbox_desktop",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  /**
   * Mints a finite, lease-scoped `fmsb1` delegation credential allowing code inside
   * the sandbox to invoke this FlyMy App's SQL DB, KV/Cache, Artifacts, and Agents
   * without exposing owner API keys or database credentials.
   */
  connect(options?: RequestOptions): Promise<SandboxConnectResult> {
    return this.#sandboxes.callAction<SandboxConnectResult>(
      "sandbox_connect",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  revoke(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#sandboxes.callAction<Record<string, unknown>>(
      "sandbox_revoke",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async stop(options?: RequestOptions): Promise<SandboxSummary> {
    const res = await this.#sandboxes.callAction<SandboxSummary>(
      "sandbox_stop",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
    this.#lastSummary = res;
    return res;
  }
}

export class SandboxesResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  async callAction<T = Record<string, unknown>>(
    action: SandboxActionName,
    params: SandboxAppScope & { input?: Record<string, unknown> | undefined },
    options?: RequestOptions,
  ): Promise<T> {
    assertNonEmptyScope(params.app, params.resource);
    const effectiveOptions: RequestOptions = { ...(options ?? {}) };
    if (!READ_ACTIONS.has(action) && !effectiveOptions.idempotencyKey) {
      effectiveOptions.idempotencyKey = generateIdempotencyKey();
    }
    const envelope = await this.#http.request<T | { output: T }>({
      method: "POST",
      path: `/api/v1/agents/apps/sandbox/${encodeURIComponent(action)}/`,
      body: {
        app: params.app,
        resource: params.resource,
        input: params.input ?? {},
      },
      options: effectiveOptions,
    });
    if (
      envelope !== null &&
      typeof envelope === "object" &&
      "output" in envelope &&
      envelope.output !== undefined
    ) {
      return envelope.output as T;
    }
    return envelope as T;
  }

  async create(input: CreateSandboxInput, options?: RequestOptions): Promise<FlyMySandbox> {
    assertNonEmptyScope(input.app, input.resource);
    const args: Record<string, unknown> = {
      ttl_seconds: input.ttlSeconds ?? 300,
    };
    if (input.size !== undefined) {
      args.size = input.size;
    }
    if (input.gpu !== undefined) {
      args.gpu_count = input.gpu.count;
      args.gpu_memory_gb = input.gpu.memoryGb;
    }
    if (input.fromSnapshot !== undefined) {
      args.from_snapshot = input.fromSnapshot;
    }
    if (input.fluidMaxCpu !== undefined) {
      args.fluid_max_cpu = input.fluidMaxCpu;
    }
    if (input.fluidMaxRamGb !== undefined) {
      args.fluid_max_ram_gb = input.fluidMaxRamGb;
    }
    if (input.idleSleepSeconds !== undefined) {
      args.idle_sleep_seconds = input.idleSleepSeconds;
    }

    const summary = await this.callAction<SandboxSummary>(
      "sandbox_create",
      { app: input.app, resource: input.resource, input: args },
      options,
    );
    const sb = new FlyMySandbox(this, input.app, input.resource, summary);
    if (input.waitUntilReady) {
      await sb.waitUntilReady({
        timeoutMs: input.readyTimeoutMs,
        signal: options?.signal,
      });
    }
    return sb;
  }

  get(app: string, resource: string, sandboxId: string): FlyMySandbox {
    assertNonEmptyScope(app, resource);
    return new FlyMySandbox(this, app, resource, { sandbox: sandboxId, status: "unknown" });
  }

  async list(
    scope: SandboxAppScope,
    options?: RequestOptions,
  ): Promise<SandboxSummary[]> {
    const res = await this.callAction<{ sandboxes?: SandboxSummary[] } | SandboxSummary[]>(
      "sandbox_list",
      { app: scope.app, resource: scope.resource, input: {} },
      options,
    );
    if (Array.isArray(res)) {
      return res;
    }
    return Array.isArray(res.sandboxes) ? res.sandboxes : [];
  }
}
