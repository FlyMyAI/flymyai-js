import {
  FlyMyAI,
  FlyMyAIApprovalRequiredError,
  FlyMyAIError,
  type AgentAccessRequirement,
  type AgentExecutionDetail,
  type ConnectSessionResponse,
  type DeploymentAccessResponse,
  type ExecutionPriceResponse,
  type WaitOptions,
} from "@flymyai/sdk";

export interface MissingSlotInfo {
  slot: string;
  toolkitSlug: string;
  cardinality: string;
  hostedSetupSupported: boolean;
}

/**
 * Determines which required active-version access slots are not yet bound for an external user.
 * Uses the OpenAPI `connection_required` field (ignoring platform-key/connectionless slots)
 * and scopes requirements to `access.active_version.public_id` so staged candidate slots do not
 * break live traffic.
 */
export function findMissingSlots(access: DeploymentAccessResponse): MissingSlotInfo[] {
  const boundSlots = new Set<string>();
  for (const binding of access.bindings) {
    if (Array.isArray(binding.connections) && binding.connections.length > 0) {
      boundSlots.add(binding.slot);
    }
  }
  const activeVersionId =
    typeof access.active_version?.public_id === "string" && access.active_version.public_id.length > 0
      ? access.active_version.public_id
      : undefined;

  const missing: MissingSlotInfo[] = [];
  for (const req of access.requirements) {
    if (activeVersionId && req.agent_version && req.agent_version !== activeVersionId) {
      continue;
    }
    if (isSlotRequired(req) && !boundSlots.has(req.slot)) {
      missing.push({
        slot: req.slot,
        toolkitSlug: req.toolkit_slug,
        cardinality: req.cardinality ?? "exactly_one",
        hostedSetupSupported: req.hosted_setup_supported !== false,
      });
    }
  }
  return missing;
}

function isSlotRequired(req: AgentAccessRequirement): boolean {
  if (req.connection_required === false) {
    return false;
  }
  const cardinality = req.cardinality ?? "exactly_one";
  return cardinality === "exactly_one" || cardinality === "one_or_more";
}

function extractMissingSlotFromRunError(err: FlyMyAIError): string | null {
  if (err.status !== 400) {
    return null;
  }
  const pattern = /Access slot ['"]([^'"]+)['"] requires (?:exactly|at least) one connection/i;
  if (err.details && typeof err.details === "object" && !Array.isArray(err.details)) {
    const connections = (err.details as Record<string, unknown>)["connections"];
    const entries = Array.isArray(connections)
      ? connections
      : typeof connections === "string"
        ? [connections]
        : [];
    for (const entry of entries) {
      if (typeof entry === "string") {
        const match = entry.match(pattern);
        if (match?.[1]) {
          return match[1];
        }
      }
    }
  }
  const direct = err.message.match(pattern);
  if (direct?.[1]) {
    return direct[1];
  }
  return null;
}

function extractResultText(execution: AgentExecutionDetail): string {
  const result = execution.agent_result;
  if (typeof result === "string") {
    return result;
  }
  if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    if (typeof rec["response"] === "string") {
      return rec["response"];
    }
    if (typeof rec["result"] === "string") {
      return rec["result"];
    }
    return JSON.stringify(result);
  }
  if (Array.isArray(execution.messages) && execution.messages.length > 0) {
    for (let i = execution.messages.length - 1; i >= 0; i -= 1) {
      const msg = execution.messages[i];
      if (msg && typeof msg === "object") {
        const rec = msg as Record<string, unknown>;
        if (rec["role"] === "assistant" && typeof rec["content"] === "string") {
          return rec["content"];
        }
      }
    }
  }
  return "";
}

function buildSseResponse(events: readonly unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "x-vercel-ai-ui-message-stream": "v1",
    },
  });
}

function buildConnectRequiredResponse(
  deploymentId: string,
  missingSlots: readonly MissingSlotInfo[],
  connectSessions: Readonly<Record<string, ConnectSessionResponse>>,
  wantStream: boolean,
): Response {
  if (wantStream) {
    return buildSseResponse([
      { type: "start", messageId: `flymy_connect_${deploymentId}` },
      {
        type: "data-flymy-connect-required",
        data: {
          missingSlots,
          connectSessions,
        },
      },
      { type: "finish" },
    ]);
  }
  return Response.json(
    {
      status: "connect_required",
      missing_slots: missingSlots,
      connect_sessions: connectSessions,
    },
    { status: 200 },
  );
}

/**
 * Encodes a settled FlyMy.AI execution as Vercel AI SDK UI Message Stream Protocol v1
 * (`x-vercel-ai-ui-message-stream: v1`), directly consumable by Next.js `useChat()`
 * across Vercel AI SDK v5.0.0+, v5.x, and v6.x.
 *
 * Emits `{ type: "error", errorText }` when the execution status is `failed` or `cancelled`.
 * Note: the backend run API executes asynchronously and settles before chunks are framed here.
 */
export function encodeVercelAISDKStream(
  execution: AgentExecutionDetail,
  prices?: ExecutionPriceResponse | null,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const messageId = `flymy_${execution.id}`;

  if (execution.status === "failed" || execution.status === "cancelled") {
    const errorText =
      execution.status === "cancelled"
        ? "Agent execution was cancelled."
        : "Agent execution failed.";
    const events: unknown[] = [
      { type: "start", messageId },
      { type: "error", errorText },
      ...(prices
        ? [
            {
              type: "data-flymy-cost",
              data: {
                executionId: execution.id,
                totalPriceUsd: prices.total_price,
                billingSettled: prices.billing_settled,
              },
            },
          ]
        : []),
      { type: "finish" },
    ];
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const evt of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
  }

  const text = extractResultText(execution);
  const textPartId = `text_${execution.id}`;

  const events: unknown[] = [
    { type: "start", messageId },
    { type: "start-step" },
    { type: "text-start", id: textPartId },
  ];

  // Emit bounded text chunks so clients process incrementally without giant SSE frames.
  const chunkSize = 256;
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    events.push({
      type: "text-delta",
      id: textPartId,
      delta: text.slice(offset, offset + chunkSize),
    });
  }
  events.push({ type: "text-end", id: textPartId });

  if (prices) {
    events.push({
      type: "data-flymy-cost",
      data: {
        executionId: execution.id,
        totalPriceUsd: prices.total_price,
        billingSettled: prices.billing_settled,
      },
    });
  }

  events.push({ type: "finish-step" });
  events.push({ type: "finish" });

  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (!raw) {
    return false;
  }
  const mediaType = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

interface NormalizedAllowedOrigins {
  readonly configured: boolean;
  readonly origins: Set<string>;
  readonly invalid: string[];
}

function normalizeAllowedOrigins(
  allowedOrigins?: readonly (string | undefined | null)[],
): NormalizedAllowedOrigins {
  if (allowedOrigins === undefined) {
    return { configured: false, origins: new Set<string>(), invalid: [] };
  }
  const origins = new Set<string>();
  const invalid: string[] = [];
  for (const item of allowedOrigins) {
    if (item === undefined || item === null) {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const origin = normalizeOrigin(trimmed);
    if (origin) {
      origins.add(origin);
    } else {
      invalid.push(trimmed);
    }
  }
  return { configured: true, origins, invalid };
}

function checkCsrfGuards(
  request: Request,
  allowCrossSite: boolean,
  normalizedAllowedOrigins: NormalizedAllowedOrigins,
): Response | null {
  if (!isJsonContentType(request)) {
    return Response.json(
      { error: "Content-Type must be application/json." },
      { status: 415 },
    );
  }
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (!allowCrossSite && secFetchSite === "cross-site") {
    return Response.json({ error: "Cross-site requests are not allowed." }, { status: 403 });
  }
  if (normalizedAllowedOrigins.configured) {
    if (normalizedAllowedOrigins.invalid.length > 0) {
      return Response.json(
        {
          error:
            "Origin allowlist is misconfigured: every allowedOrigins entry must be a valid http:// or https:// origin.",
        },
        { status: 403 },
      );
    }
    if (normalizedAllowedOrigins.origins.size === 0) {
      return Response.json(
        {
          error:
            "Origin allowlist is misconfigured: allowedOrigins contains no valid origins.",
        },
        { status: 403 },
      );
    }
    const origin = normalizeOrigin(request.headers.get("origin"));
    if (!origin || !normalizedAllowedOrigins.origins.has(origin)) {
      return Response.json({ error: "Origin is not allowed." }, { status: 403 });
    }
  }
  return null;
}

async function namespaceIdempotencyKey(
  externalUserId: string,
  visitorKey: string | null,
): Promise<string | undefined> {
  if (!visitorKey) {
    return undefined;
  }
  const trimmed = visitorKey.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const data = new TextEncoder().encode(`${externalUserId}\0${trimmed}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `next-${hex}`;
}

function formatHandlerError(err: FlyMyAIError, exposeDetails: boolean): Response {
  if (err instanceof FlyMyAIApprovalRequiredError) {
    return Response.json(
      {
        error: "Execution is awaiting owner approval.",
        code: err.code ?? "awaiting_approval",
        execution_id: err.executionId,
      },
      { status: 409 },
    );
  }
  if (exposeDetails) {
    return Response.json(
      {
        error: err.message,
        code: err.code,
        request_id: err.requestId,
      },
      { status: err.status ?? 502 },
    );
  }
  const safeStatus =
    err.status === 400 || err.status === 422
      ? 400
      : err.status === 409
        ? 409
        : err.status === 429
          ? 429
          : 502;
  const safeMessage =
    safeStatus === 429
      ? "Too many requests."
      : safeStatus === 409
        ? "Request conflict."
        : "Upstream request failed.";
  return Response.json(
    {
      error: safeMessage,
      request_id: err.requestId,
    },
    { status: safeStatus },
  );
}

export interface NextResourceSetSelection {
  id: string;
  revision?: number | undefined;
}

export interface NextBeforeRunContext {
  request: Request;
  externalUserId: string;
  variables: Record<string, unknown>;
}

export interface NextAgentHandlerOptions {
  client: FlyMyAI;
  deploymentId: string;
  /**
   * Resolves the authenticated customer ID from your verified server-side session or JWT
   * (for example NextAuth `auth()`, Clerk `auth()`, or a verified session cookie).
   *
   * SECURITY: Never derive this from visitor-controlled headers (such as `x-customer-id`),
   * query params, or the request body; doing so lets any caller impersonate another tenant
   * and run agents with that tenant's OAuth connections.
   *
   * Return `null` or an empty string to reject with HTTP 401 (fail-closed).
   */
  getExternalUserId: (request: Request) => Promise<string | null> | string | null;
  /**
   * Maps and allowlists the incoming JSON request body into FlyMy.AI deployment `variables`.
   * Strongly recommended in production so visitors cannot inject arbitrary variable keys.
   */
  mapVariables?: ((body: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /**
   * Optional server-side selector for an MCP resource set to scope this run.
   * Visitor-supplied `resource_set_id` / `resource_set_revision` fields in the request body
   * are ignored.
   */
  getResourceSet?:
    | ((request: Request, externalUserId: string) => Promise<NextResourceSetSelection | null> | NextResourceSetSelection | null)
    | undefined;
  /**
   * Optional server-side hook invoked BEFORE `autoConnectCheck` and run submission
   * (for example to enforce per-tenant rate limits or cost caps across both connect sessions
   * and agent runs). Returning a `Response` short-circuits the request.
   */
  beforeRun?:
    | ((ctx: NextBeforeRunContext) => Promise<Response | void> | Response | void)
    | undefined;
  /**
   * When true (default), checks customer OAuth access before running and returns
   * hosted 15-minute connect-session URLs for any missing required active-version slots
   * (including fallback from staged-release run 400 missing-slot errors).
   */
  autoConnectCheck?: boolean | undefined;
  /**
   * When true, fetches itemized `/prices/` USD receipt after completion and includes it
   * in the response. Defaults to `false` to avoid exposing your cost basis to end users.
   */
  includePrices?: boolean | undefined;
  /**
   * When true, forwards upstream `FlyMyAIError` messages and codes directly to the client.
   * Defaults to `false` (sanitized error responses).
   */
  exposeErrorDetails?: boolean | undefined;
  /**
   * Allow `Sec-Fetch-Site: cross-site` requests. Defaults to `false` (CSRF defense).
   */
  allowCrossSite?: boolean | undefined;
  /**
   * Optional `Origin` allowlist normalized via `new URL(o).origin` (trailing slashes and
   * blank/undefined entries are handled safely).
   */
  allowedOrigins?: readonly (string | undefined | null)[] | undefined;
  /**
   * Default wait/polling options passed to `client.deployments.runAndWait`.
   */
  waitOptions?: WaitOptions | undefined;
}

export function createFlyMyAINextHandler(
  options: NextAgentHandlerOptions,
): (request: Request) => Promise<Response> {
  const autoConnectCheck = options.autoConnectCheck ?? true;
  const includePrices = options.includePrices ?? false;
  const exposeErrorDetails = options.exposeErrorDetails ?? false;
  const allowCrossSite = options.allowCrossSite ?? false;
  const normalizedAllowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);

  return async (request: Request): Promise<Response> => {
    try {
      const csrfError = checkCsrfGuards(request, allowCrossSite, normalizedAllowedOrigins);
      if (csrfError) {
        return csrfError;
      }

      const externalUserId = (await options.getExternalUserId(request))?.trim();
      if (!externalUserId) {
        return Response.json({ error: "Authentication required." }, { status: 401 });
      }

      const rawBody: unknown = await request.json().catch(() => null);
      if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return Response.json({ error: "Request body must be a JSON object." }, { status: 400 });
      }
      const body = rawBody as Record<string, unknown>;

      const acceptHeader = (request.headers.get("accept") ?? "").toLowerCase();
      const isUseChatBody =
        Array.isArray(body["messages"]) || typeof body["trigger"] === "string";
      const wantStream =
        body["stream"] === true ||
        acceptHeader.includes("text/event-stream") ||
        (body["stream"] !== false &&
          isUseChatBody &&
          !acceptHeader.includes("application/json"));

      const variables = options.mapVariables
        ? options.mapVariables(body)
        : body["variables"] &&
            typeof body["variables"] === "object" &&
            !Array.isArray(body["variables"])
          ? (body["variables"] as Record<string, unknown>)
          : body;

      // Invoke beforeRun BEFORE autoConnectCheck so rate limits/quotas cover connect sessions too.
      if (options.beforeRun) {
        const shortCircuit = await options.beforeRun({ request, externalUserId, variables });
        if (shortCircuit instanceof Response) {
          return shortCircuit;
        }
      }

      if (autoConnectCheck) {
        const access = await options.client.deployments.access(options.deploymentId, {
          externalUserId,
        });
        const missingSlots = findMissingSlots(access);
        if (missingSlots.length > 0) {
          const connectSessions: Record<string, ConnectSessionResponse> = {};
          for (const slot of missingSlots) {
            if (slot.hostedSetupSupported) {
              connectSessions[slot.slot] = await options.client.deployments.connectSession(
                options.deploymentId,
                {
                  external_user_id: externalUserId,
                  slot: slot.slot,
                },
              );
            }
          }
          return buildConnectRequiredResponse(
            options.deploymentId,
            missingSlots,
            connectSessions,
            wantStream,
          );
        }
      }

      const resourceSet = options.getResourceSet
        ? await options.getResourceSet(request, externalUserId)
        : null;

      const idempotencyKey = await namespaceIdempotencyKey(
        externalUserId,
        request.headers.get("idempotency-key"),
      );
      let execution: AgentExecutionDetail;
      try {
        execution = await options.client.deployments.runAndWait(
          options.deploymentId,
          {
            external_user_id: externalUserId,
            variables,
            ...(resourceSet?.id ? { resource_set_id: resourceSet.id } : {}),
            ...(resourceSet?.revision !== undefined
              ? { resource_set_revision: resourceSet.revision }
              : {}),
          },
          {
            ...options.waitOptions,
            idempotencyKey,
            signal: request.signal,
          },
        );
      } catch (runErr) {
        // Fallback for staged releases where `/access/` returned only candidate requirements:
        // map active-version missing-slot 400 errors directly to a hosted connect session.
        if (autoConnectCheck && runErr instanceof FlyMyAIError) {
          const missingSlotName = extractMissingSlotFromRunError(runErr);
          if (missingSlotName) {
            const session = await options.client.deployments.connectSession(
              options.deploymentId,
              {
                external_user_id: externalUserId,
                slot: missingSlotName,
              },
            );
            const fallbackSlot: MissingSlotInfo = {
              slot: missingSlotName,
              toolkitSlug: missingSlotName,
              cardinality: "exactly_one",
              hostedSetupSupported: true,
            };
            return buildConnectRequiredResponse(
              options.deploymentId,
              [fallbackSlot],
              { [missingSlotName]: session },
              wantStream,
            );
          }
        }
        throw runErr;
      }

      let prices: ExecutionPriceResponse | null = null;
      if (includePrices) {
        prices = await options.client.executions.prices(execution.id).catch(() => null);
      }

      if (wantStream) {
        const stream = encodeVercelAISDKStream(execution, prices);
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "x-vercel-ai-ui-message-stream": "v1",
          },
        });
      }

      return Response.json({
        execution_id: execution.id,
        status: execution.status,
        result: execution.agent_result,
        text: extractResultText(execution),
        ...(includePrices ? { prices } : {}),
      });
    } catch (err) {
      if (err instanceof FlyMyAIError) {
        return formatHandlerError(err, exposeErrorDetails);
      }
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  };
}

export interface NextConnectHandlerOptions {
  client: FlyMyAI;
  deploymentId: string;
  /**
   * Resolves the authenticated customer ID from your verified server-side session or JWT.
   *
   * SECURITY: Never derive this from visitor-controlled headers or the request body;
   * an attacker could otherwise bind their own OAuth account onto another tenant's slot.
   */
  getExternalUserId: (request: Request) => Promise<string | null> | string | null;
  exposeErrorDetails?: boolean | undefined;
  allowCrossSite?: boolean | undefined;
  allowedOrigins?: readonly (string | undefined | null)[] | undefined;
}

export function createFlyMyAIConnectHandler(
  options: NextConnectHandlerOptions,
): (request: Request) => Promise<Response> {
  const exposeErrorDetails = options.exposeErrorDetails ?? false;
  const allowCrossSite = options.allowCrossSite ?? false;
  const normalizedAllowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);

  return async (request: Request): Promise<Response> => {
    try {
      const csrfError = checkCsrfGuards(request, allowCrossSite, normalizedAllowedOrigins);
      if (csrfError) {
        return csrfError;
      }

      const externalUserId = (await options.getExternalUserId(request))?.trim();
      if (!externalUserId) {
        return Response.json({ error: "Authentication required." }, { status: 401 });
      }
      const rawBody: unknown = await request.json().catch(() => null);
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null;
      const slot = typeof body?.["slot"] === "string" ? body["slot"].trim() : "";
      if (!slot) {
        return Response.json({ error: "Field 'slot' is required." }, { status: 400 });
      }
      const alias = typeof body?.["alias"] === "string" ? body["alias"].trim() : undefined;
      const session = await options.client.deployments.connectSession(options.deploymentId, {
        external_user_id: externalUserId,
        slot,
        ...(alias ? { alias } : {}),
      });
      return Response.json(session, { status: 201 });
    } catch (err) {
      if (err instanceof FlyMyAIError) {
        return formatHandlerError(err, exposeErrorDetails);
      }
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  };
}
