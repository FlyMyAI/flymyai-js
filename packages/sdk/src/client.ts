import {
  FlyMyAIApprovalRequiredError,
  FlyMyAIError,
  FlyMyAITimeoutError,
} from "./errors.js";
import { HttpTransport, generateIdempotencyKey, validateTimeoutMs } from "./http.js";
import { PredictionsResource } from "./predictions.js";
import { SandboxesResource } from "./sandboxes.js";
import type {
  AgentDeployment,
  AgentExecutionDetail,
  AgentExecutionStatus,
  AgentScriptCompilation,
  AppendMessageInput,
  AppendMessageResponse,
  AvailableMcpTool,
  ConnectSessionInput,
  ConnectSessionResponse,
  CreateDeploymentInput,
  CreateMcpResourceSetInput,
  CreateUserMcpToolInput,
  CustomToolCallInput,
  CustomToolCallResponse,
  DeploymentAccessResponse,
  DeploymentPreflightResponse,
  DeploymentRunInput,
  ExecutionPriceResponse,
  FlyMyAIClientOptions,
  FreezeInstructionInput,
  McpResourceSet,
  PaginatedResponse,
  PublishDeploymentInput,
  ReplaceMcpResourceSetMembersInput,
  RequestOptions,
  RunInstructionInput,
  RunTimelineResponse,
  UserMcpTool,
  WaitOptions,
} from "./types.js";

const TERMINAL_EXECUTION_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "archived",
]);

function encodeSegment(segment: string | number): string {
  const str = String(segment).trim();
  if (
    str.length === 0 ||
    str === "." ||
    str === ".." ||
    str.includes("/") ||
    str.includes("\\")
  ) {
    throw new FlyMyAIError("Path parameter must be a non-empty single path segment.");
  }
  return encodeURIComponent(str);
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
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

function buildPollRequestOptions(options: WaitOptions): RequestOptions | undefined {
  const out: RequestOptions = {};
  if (options.signal !== undefined) {
    out.signal = options.signal;
  }
  if (options.timeoutMs !== undefined) {
    out.timeoutMs = options.timeoutMs;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class DeploymentsResource {
  #http: HttpTransport;
  #executions: ExecutionsResource;

  constructor(http: HttpTransport, executions: ExecutionsResource) {
    this.#http = http;
    this.#executions = executions;
  }

  list(params?: { cursor?: string }, options?: RequestOptions): Promise<PaginatedResponse<AgentDeployment>> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/deployments/",
      query: params?.cursor !== undefined ? { cursor: params.cursor } : undefined,
      options,
    });
  }

  get(publicId: string, options?: RequestOptions): Promise<AgentDeployment> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/`,
      options,
    });
  }

  create(input: CreateDeploymentInput, options?: RequestOptions): Promise<AgentDeployment> {
    return this.#http.request({
      method: "POST",
      path: "/api/v1/agents/deployments/",
      body: input,
      options,
    });
  }

  preflight(
    publicId: string,
    input: PublishDeploymentInput,
    options?: RequestOptions,
  ): Promise<DeploymentPreflightResponse> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/preflight/`,
      body: input,
      options,
    });
  }

  publish(
    publicId: string,
    input: PublishDeploymentInput,
    options?: RequestOptions,
  ): Promise<AgentDeployment> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/publish/`,
      body: input,
      options,
    });
  }

  access(
    publicId: string,
    params?: { externalUserId?: string },
    options?: RequestOptions,
  ): Promise<DeploymentAccessResponse> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/access/`,
      query:
        params?.externalUserId !== undefined
          ? { external_user_id: params.externalUserId }
          : undefined,
      options,
    });
  }

  connectSession(
    publicId: string,
    input: ConnectSessionInput,
    options?: RequestOptions,
  ): Promise<ConnectSessionResponse> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/connect-session/`,
      body: input,
      options,
    });
  }

  run(
    publicId: string,
    input: DeploymentRunInput,
    options?: RequestOptions,
  ): Promise<AgentExecutionDetail> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/deployments/${encodeSegment(publicId)}/run/`,
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }

  async runAndWait(
    publicId: string,
    input: DeploymentRunInput,
    options?: RequestOptions & WaitOptions,
  ): Promise<AgentExecutionDetail> {
    const idempotencyKey = options?.idempotencyKey ?? generateIdempotencyKey("fmts");
    const started = await this.run(publicId, input, { ...options, idempotencyKey });
    return this.#executions.wait(started.id, { ...options, idempotencyKey });
  }
}

export class CompilationsResource {
  #http: HttpTransport;
  #executions: ExecutionsResource;

  constructor(http: HttpTransport, executions: ExecutionsResource) {
    this.#http = http;
    this.#executions = executions;
  }

  list(options?: RequestOptions): Promise<AgentScriptCompilation[] | PaginatedResponse<AgentScriptCompilation>> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/compilations/",
      options,
    });
  }

  get(id: number | string, options?: RequestOptions): Promise<AgentScriptCompilation> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/compilations/${encodeSegment(id)}/`,
      options,
    });
  }

  freezeInstruction(
    executionId: string,
    input: FreezeInstructionInput = {},
    options?: RequestOptions,
  ): Promise<AgentScriptCompilation> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/compilations/freeze-instruction/${encodeSegment(executionId)}/`,
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }

  setLive(id: number | string, options?: RequestOptions): Promise<AgentScriptCompilation> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/compilations/${encodeSegment(id)}/set-live/`,
      body: {},
      options,
    });
  }

  runLive(
    agentId: string,
    input: RunInstructionInput = {},
    options?: RequestOptions,
  ): Promise<AgentExecutionDetail> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/compilations/live/${encodeSegment(agentId)}/run-instruction/`,
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }

  async runLiveAndWait(
    agentId: string,
    input: RunInstructionInput = {},
    options?: RequestOptions & WaitOptions,
  ): Promise<AgentExecutionDetail> {
    const started = await this.runLive(agentId, input, options);
    return this.#executions.wait(started.id, options);
  }

  runVersion(
    compilationId: number | string,
    input: RunInstructionInput = {},
    options?: RequestOptions,
  ): Promise<AgentExecutionDetail> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/compilations/${encodeSegment(compilationId)}/run-instruction/`,
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }
}

export class ExecutionsResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  get(publicId: string, options?: RequestOptions): Promise<AgentExecutionDetail> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/`,
      options,
    });
  }

  status(
    publicId: string,
    params?: { view?: string },
    options?: RequestOptions,
  ): Promise<AgentExecutionStatus> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/status/`,
      query: params?.view !== undefined ? { view: params.view } : undefined,
      options,
    });
  }

  async wait(publicId: string, options: WaitOptions = {}): Promise<AgentExecutionDetail> {
    const initialInterval = Math.max(50, options.pollIntervalMs ?? 500);
    const maxInterval = Math.max(initialInterval, options.maxPollIntervalMs ?? 3000);
    const waitTimeoutMs = validateTimeoutMs(options.waitTimeoutMs, 300_000, "waitTimeoutMs");
    const deadline = Date.now() + waitTimeoutMs;
    const reqOpts = buildPollRequestOptions(options);

    let interval = initialInterval;
    for (;;) {
      const current = await this.status(publicId, { view: "bounded_v1" }, reqOpts);
      options.onStatus?.(current);

      const isSettled =
        current.is_settled === true || TERMINAL_EXECUTION_STATUSES.has(current.status);
      if (isSettled) {
        return this.get(publicId, reqOpts);
      }
      if (options.stopOnApprovalWait === true && current.poll_complete === true) {
        return this.get(publicId, reqOpts);
      }
      if (current.control?.status === "awaiting_approval" && options.waitForApproval !== true) {
        throw new FlyMyAIApprovalRequiredError(publicId, {
          idempotencyKey: options.idempotencyKey,
          details: {
            executionId: publicId,
            status: current.status,
            control: current.control,
          },
        });
      }
      if (Date.now() >= deadline) {
        throw new FlyMyAITimeoutError(
          `Execution ${publicId} did not reach a settled status within ${waitTimeoutMs} ms (last status: ${current.status})`,
          {
            shouldRetry: false,
            idempotencyKey: options.idempotencyKey,
            details: {
              executionId: publicId,
              status: current.status,
              controlStatus: current.control?.status,
            },
          },
        );
      }
      const remaining = deadline - Date.now();
      await waitDelay(Math.min(interval, Math.max(10, remaining)), options.signal);
      interval = Math.min(Math.round(interval * 1.4), maxInterval);
    }
  }

  prices(
    publicId: string,
    params?: { costOptions?: boolean },
    options?: RequestOptions,
  ): Promise<ExecutionPriceResponse> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/prices/`,
      query: params?.costOptions !== undefined ? { cost_options: params.costOptions } : undefined,
      options,
    });
  }

  timeline(publicId: string, options?: RequestOptions): Promise<RunTimelineResponse> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/timeline/`,
      options,
    });
  }

  appendMessage(
    publicId: string,
    input: AppendMessageInput,
    options?: RequestOptions,
  ): Promise<AppendMessageResponse> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/append-message/`,
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }

  cancel(publicId: string, options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/executions/${encodeSegment(publicId)}/cancel/`,
      body: {},
      options,
    });
  }
}

export class ToolsResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  list(
    params?: { mcpTool?: string; alias?: string; cursor?: string },
    options?: RequestOptions,
  ): Promise<UserMcpTool[] | PaginatedResponse<UserMcpTool>> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/tools/",
      query: {
        mcp_tool: params?.mcpTool,
        alias: params?.alias,
        cursor: params?.cursor,
      },
      options,
    });
  }

  available(options?: RequestOptions): Promise<AvailableMcpTool[]> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/tools/available/",
      options,
    });
  }

  add(input: CreateUserMcpToolInput, options?: RequestOptions): Promise<UserMcpTool> {
    return this.#http.request({
      method: "POST",
      path: "/api/v1/agents/tools/",
      body: input,
      options,
    });
  }

  remove(toolId: number | string, options?: RequestOptions): Promise<void> {
    return this.#http.request({
      method: "DELETE",
      path: `/api/v1/agents/tools/${encodeSegment(toolId)}/`,
      options,
    });
  }

  call(input: CustomToolCallInput, options?: RequestOptions): Promise<CustomToolCallResponse> {
    return this.#http.request({
      method: "POST",
      path: "/api/v1/agents/custom-tools/call/",
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }
}

export class McpResourceSetsResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  list(params?: { cursor?: string }, options?: RequestOptions): Promise<PaginatedResponse<McpResourceSet>> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/mcp-resource-sets/",
      query: params?.cursor !== undefined ? { cursor: params.cursor } : undefined,
      options,
    });
  }

  get(publicId: string, options?: RequestOptions): Promise<McpResourceSet> {
    return this.#http.request({
      method: "GET",
      path: `/api/v1/agents/mcp-resource-sets/${encodeSegment(publicId)}/`,
      options,
    });
  }

  create(input: CreateMcpResourceSetInput, options?: RequestOptions): Promise<McpResourceSet> {
    return this.#http.request({
      method: "POST",
      path: "/api/v1/agents/mcp-resource-sets/",
      body: input,
      requireIdempotencyKey: true,
      options,
    });
  }

  replaceMembers(
    publicId: string,
    input: ReplaceMcpResourceSetMembersInput,
    options?: RequestOptions,
  ): Promise<McpResourceSet> {
    return this.#http.request({
      method: "POST",
      path: `/api/v1/agents/mcp-resource-sets/${encodeSegment(publicId)}/replace-members/`,
      body: input,
      options,
    });
  }

  remove(publicId: string, options?: RequestOptions): Promise<void> {
    return this.#http.request({
      method: "DELETE",
      path: `/api/v1/agents/mcp-resource-sets/${encodeSegment(publicId)}/`,
      options,
    });
  }
}

export class ModelsResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  listLlms(options?: RequestOptions): Promise<Record<string, unknown> | unknown[]> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/llm-models/",
      options,
    });
  }

  listMedia(options?: RequestOptions): Promise<Record<string, unknown> | unknown[]> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/media-models/",
      options,
    });
  }

  listWebSearchEngines(options?: RequestOptions): Promise<Record<string, unknown> | unknown[]> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/web-search-engines/",
      options,
    });
  }
}

export class FilesResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  upload(
    file: Blob | Uint8Array,
    filename: string,
    options?: RequestOptions,
  ): Promise<Record<string, unknown>> {
    const form = new FormData();
    const blob =
      file instanceof Blob
        ? file
        : new Blob([Uint8Array.from(file)], { type: "application/octet-stream" });
    form.append("file", blob, filename);
    return this.#http.request({
      method: "POST",
      path: "/api/v1/agents/files/",
      formData: form,
      options,
    });
  }
}

export class FlyMyAI {
  readonly baseUrl: string;
  readonly gatewayBaseUrl: string;
  readonly predictBaseUrl: string;
  readonly deployments: DeploymentsResource;
  readonly compilations: CompilationsResource;
  readonly executions: ExecutionsResource;
  readonly tools: ToolsResource;
  readonly mcpResourceSets: McpResourceSetsResource;
  readonly models: ModelsResource;
  readonly predictions: PredictionsResource;
  readonly files: FilesResource;
  readonly sandboxes: SandboxesResource;
  #http: HttpTransport;

  constructor(options: FlyMyAIClientOptions) {
    this.#http = new HttpTransport(options);
    this.baseUrl = this.#http.baseUrl;
    this.gatewayBaseUrl = this.#http.gatewayBaseUrl;
    this.executions = new ExecutionsResource(this.#http);
    this.deployments = new DeploymentsResource(this.#http, this.executions);
    this.compilations = new CompilationsResource(this.#http, this.executions);
    this.tools = new ToolsResource(this.#http);
    this.mcpResourceSets = new McpResourceSetsResource(this.#http);
    this.models = new ModelsResource(this.#http);
    this.predictions = new PredictionsResource(options, this.gatewayBaseUrl);
    this.predictBaseUrl = this.predictions.baseUrl;
    this.files = new FilesResource(this.#http);
    this.sandboxes = new SandboxesResource(this.#http);
  }

  me(params?: { authOnly?: boolean }, options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#http.request({
      method: "GET",
      path: "/api/v1/agents/me/",
      query: params?.authOnly ? { auth_only: "1" } : undefined,
      options,
    });
  }
}
