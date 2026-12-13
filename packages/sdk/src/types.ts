/**
 * TypeScript contract types aligned with FlyMy.AI Agents API OpenAPI 3.0.3.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  [key: string]: JsonValue;
}
export type JsonArray = JsonValue[];

export type ExecutionStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "archived"
  | (string & {});

export type DeploymentStatus = "draft" | "active" | "paused" | "archived" | (string & {});
export type DeploymentPublishMode = "private" | "embedded" | "public" | (string & {});

export interface PaginatedResponse<T> {
  next: string | null;
  previous: string | null;
  next_cursor?: string | null;
  previous_cursor?: string | null;
  results: T[];
}

export interface SubagentLimits {
  max_parallel?: number;
  max_total?: number;
  max_cost_usd?: number | string;
  allowed_agents?: string[];
  [key: string]: unknown;
}

export interface AgentDeployment {
  public_id: string;
  agent_task: string;
  active_version: string | null;
  candidate_version: string | null;
  name: string;
  status: DeploymentStatus;
  publish_mode: DeploymentPublishMode;
  public_config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface CreateDeploymentInput {
  agent_task: string;
  name: string;
  candidate_version?: string | null;
  publish_mode?: DeploymentPublishMode;
  status?: DeploymentStatus;
}

export interface PublishDeploymentInput {
  publish_mode: DeploymentPublishMode;
  candidate_version?: string;
  public?: Record<string, unknown>;
}

export interface DeploymentPreflightResponse {
  ready: boolean;
  issues?: unknown[];
  [key: string]: unknown;
}

export interface AgentAccessRequirement {
  public_id?: string;
  agent_version?: string;
  slot: string;
  toolkit_slug: string;
  adapter_provider?: string | null;
  connection_required: boolean;
  hosted_setup_supported?: boolean;
  cardinality?: string;
  exact_actions?: Record<string, unknown> | string[];
  inferred_actions?: Record<string, unknown> | string[];
  risk_class?: string;
  policy?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface ExternalPrincipal {
  public_id: string;
  external_user_id: string;
  status?: string;
  [key: string]: unknown;
}

export interface IntegrationConnection {
  public_id: string;
  toolkit_slug: string;
  provider: string;
  alias: string;
  status: string;
  [key: string]: unknown;
}

export interface ConnectionBinding {
  slot: string;
  connections: string[];
  [key: string]: unknown;
}

export interface DeploymentVersionSummary {
  public_id?: string;
  [key: string]: unknown;
}

export interface DeploymentAccessResponse {
  deployment: AgentDeployment;
  active_version: DeploymentVersionSummary | null;
  candidate_version: DeploymentVersionSummary | null;
  requirements: AgentAccessRequirement[];
  principals: ExternalPrincipal[];
  connections: IntegrationConnection[];
  bindings: ConnectionBinding[];
}

export interface ConnectSessionInput {
  external_user_id: string;
  slot: string;
  alias?: string;
}

export interface ConnectSessionResponse {
  redirect_url: string;
  expires_at: string;
  provider: string;
}

export interface DeploymentRunInput {
  external_user_id: string;
  variables?: Record<string, unknown>;
  subagent_limits?: SubagentLimits;
  agent_file_external_ids?: string[];
  connections?: Record<string, string | string[]>;
  resource_set_id?: string;
  resource_set_revision?: number;
}

export interface RunInstructionInput {
  variables?: Record<string, unknown>;
  subagent_limits?: SubagentLimits;
  agent_file_external_ids?: string[];
  external_user_id?: string;
  deployment_id?: string;
  connections?: Record<string, string | string[]>;
  resource_set_id?: string;
  resource_set_revision?: number;
}

export interface AgentExecutionDetail {
  id: string;
  status: ExecutionStatus;
  user_agent_task: string;
  user_agent_task_uuid: string;
  agent_script_compilation: number | null;
  run_seq: number;
  effort: string | null;
  model: string | null;
  engine: string | null;
  error: string | null;
  agent_result: unknown;
  original_prompt: string | null;
  variables: Record<string, unknown> | null;
  messages?: unknown[];
  tool_slugs?: string[];
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface ExecutionControlState {
  status?: string;
  retryable?: boolean;
  owner_review_path?: string;
  [key: string]: unknown;
}

export interface AgentExecutionStatus {
  id?: string;
  status: ExecutionStatus;
  run_seq?: number;
  is_settled?: boolean;
  poll_complete?: boolean;
  control?: ExecutionControlState;
  error?: string | null;
  agent_result?: unknown;
  [key: string]: unknown;
}

export interface AppendMessageInput {
  text: string;
  effort?: string;
  model?: string;
}

export interface AppendMessageResponse {
  id: string;
  status: ExecutionStatus;
  effort: string | null;
  model: string | null;
  run_seq: number;
  error: string | null;
  agent_result: unknown;
  chat_files: unknown[];
  wakes_run?: boolean;
}

export interface ExecutionPriceResponse {
  id: string;
  run_seq: number;
  billing_settled: boolean;
  tool_calls: unknown[];
  llm_usage: unknown[];
  total_price: string | number;
  model_inference?: unknown;
  total_with_inference?: string | number;
  cost_options?: unknown;
}

export interface RunTimelinePhase {
  kind: "lead_active" | "helper_wait" | "tool_wait" | "model_wait" | "queue" | "user_idle" | (string & {});
  start: string;
  end: string;
  duration_ms?: number;
  reason?: string | null;
  ref?: string | null;
  [key: string]: unknown;
}

export interface RunTimelineResponse {
  schema: "flymy.run-timeline.v1" | (string & {});
  execution_id: string;
  phases: RunTimelinePhase[];
  truncated: boolean;
  wakes: unknown[];
  totals: Record<string, unknown>;
}

export interface FreezeInstructionInput {
  guidance?: string;
  scope_hint?: string;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
}

export interface AgentScriptCompilation {
  id: number;
  execution: string;
  user_agent_task: string;
  user_agent_task_name: string;
  is_live: boolean;
  name: string | null;
  note: string | null;
  status: string;
  engine: string;
  instruction_md?: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface CustomToolCallInput {
  tool: string;
  action: string;
  arguments: Record<string, unknown>;
  execution_id?: string;
  connection_id?: string;
  user_config?: Record<string, unknown>;
}

export type CustomToolCallResponse = Record<string, unknown>;

export interface AvailableMcpTool {
  slug?: string;
  name?: string;
  description?: string;
  access?: string;
  [key: string]: unknown;
}

export interface UserMcpTool {
  id: number;
  public_id: string;
  mcp_tool: string;
  alias: string;
  is_configured: boolean;
  is_active?: boolean;
  connection_status: string;
  connect_url: string | null;
  redirect_url: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface CreateUserMcpToolInput {
  mcp_tool: string;
  alias?: string;
  user_config?: Record<string, unknown>;
}

export interface McpResourceSetMemberInput {
  resource_type: string;
  resource_id: string;
  slot?: string;
  allowed_actions?: string[];
}

export interface McpResourceSet {
  public_id: string;
  name: string;
  description?: string;
  status?: string;
  management_mode?: string;
  authority_type: string;
  principal_id?: string | null;
  revision: number;
  member_count: number;
  members: unknown[];
  created_at: string;
  updated_at: string;
}

export interface CreateMcpResourceSetInput {
  name: string;
  description?: string;
  management_mode?: string;
  principal_id?: string;
}

export interface ReplaceMcpResourceSetMembersInput {
  expected_revision: number;
  members: McpResourceSetMemberInput[];
}

export interface RequestOptions {
  /**
   * Caller-owned Idempotency-Key for mutating endpoints.
   * When omitted on endpoints requiring idempotency, the SDK generates one and
   * exposes it on any thrown `FlyMyAIError.idempotencyKey`.
   */
  idempotencyKey?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Per-HTTP-request timeout in milliseconds. */
  timeoutMs?: number | undefined;
  headers?: Record<string, string> | undefined;
}

export interface WaitOptions {
  pollIntervalMs?: number | undefined;
  maxPollIntervalMs?: number | undefined;
  /**
   * Total polling deadline in milliseconds (default 300,000 ms).
   * Separate from per-request HTTP `timeoutMs` on `RequestOptions`.
   */
  waitTimeoutMs?: number | undefined;
  /** Per-HTTP-request timeout in milliseconds for each status/detail poll. */
  timeoutMs?: number | undefined;
  /**
   * When true, returns as soon as the backend signals `poll_complete: true` (including
   * when the run is paused awaiting owner approval while status stays `running`).
   * Defaults to `false`.
   */
  stopOnApprovalWait?: boolean | undefined;
  /**
   * When true, keeps polling past `control.status === "awaiting_approval"` until the run
   * settles or `waitTimeoutMs` elapses. When false (default, unless `stopOnApprovalWait`
   * is true), `wait()` fails fast with `FlyMyAIApprovalRequiredError` instead of holding
   * a request open for the full wait window.
   */
  waitForApproval?: boolean | undefined;
  /**
   * Optional idempotency key associated with the run; surfaced on `FlyMyAITimeoutError`
   * and `FlyMyAIApprovalRequiredError` so callers can safely inspect or resume without
   * accidentally submitting a duplicate run.
   */
  idempotencyKey?: string | undefined;
  signal?: AbortSignal | undefined;
  onStatus?: ((status: AgentExecutionStatus) => void) | undefined;
}

export interface PredictionResult {
  output_data?: {
    output?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AsyncPredictionResult {
  inference_responses?: Array<{
    infer_details?: {
      status?: number;
      inference_time?: number;
      [key: string]: unknown;
    };
    response?: {
      detail?: string;
      [key: string]: unknown;
    };
    error?: string;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface AsyncPredictionOptions {
  intervalMs?: number | undefined;
  signal?: AbortSignal | undefined;
  idempotencyKey?: string | undefined;
}

export interface OpenAPISchemaResponse {
  status: number;
  openapi_schema: Record<string, unknown>;
  exc_history?: unknown[] | undefined;
  [key: string]: unknown;
}

export interface FlyMyAIClientOptions {
  apiKey: string;
  baseUrl?: string | undefined;
  gatewayBaseUrl?: string | undefined;
  predictBaseUrl?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  retryMaxDelayMs?: number | undefined;
  /** Per-request HTTP timeout in milliseconds for Agents API calls (default 60,000 ms). */
  timeoutMs?: number | undefined;
  /**
   * Headers timeout in milliseconds for `client.predictions` calls (default 600,000 ms).
   * Separate from Agents `timeoutMs` so short agent HTTP timeouts never cut queued model jobs.
   */
  predictTimeoutMs?: number | undefined;
  /**
   * Optional per-chunk idle timeout in milliseconds for `predictions.predict` / `stream`.
   * Resets on every chunk received; when unset (default), active streams are never cut by an
   * idle timer while caller `AbortSignal` remains active for the full stream lifetime.
   */
  predictStreamIdleTimeoutMs?: number | undefined;
  userAgent?: string | undefined;
}
