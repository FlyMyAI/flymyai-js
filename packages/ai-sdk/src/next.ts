import {
  FlyMyAI,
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
}

/**
 * Determines which required access slots are not yet bound for an external user.
 */
export function findMissingSlots(access: DeploymentAccessResponse): MissingSlotInfo[] {
  const boundSlots = new Set<string>();
  for (const binding of access.bindings) {
    if (Array.isArray(binding.connections) && binding.connections.length > 0) {
      boundSlots.add(binding.slot);
    }
  }
  const missing: MissingSlotInfo[] = [];
  for (const req of access.requirements) {
    if (isSlotRequired(req) && !boundSlots.has(req.slot)) {
      missing.push({
        slot: req.slot,
        toolkitSlug: req.toolkit_slug,
        cardinality: req.cardinality,
      });
    }
  }
  return missing;
}

function isSlotRequired(req: AgentAccessRequirement): boolean {
  if (req.requires_connection === false) {
    return false;
  }
  return req.cardinality === "exactly_one" || req.cardinality === "one_or_more";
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

/**
 * Encodes a completed FlyMy.AI execution as Vercel AI SDK UI Message Stream Protocol v1
 * (`x-vercel-ai-ui-message-stream: v1`), directly consumable by Next.js `useChat()`.
 */
export function encodeVercelAISDKStream(
  execution: AgentExecutionDetail,
  prices?: ExecutionPriceResponse | null,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const text = extractResultText(execution);
  const messageId = `flymy_${execution.id}`;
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
  events.push({ type: "finish", finishReason: execution.status === "completed" ? "stop" : "error" });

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

export interface NextAgentHandlerOptions {
  client: FlyMyAI;
  deploymentId: string;
  /**
   * Resolves the authenticated customer ID from your app session/JWT.
   * Return null or empty string to reject with HTTP 401 (fail-closed).
   */
  getExternalUserId: (request: Request) => Promise<string | null> | string | null;
  /**
   * Maps the incoming JSON request body to FlyMy.AI deployment `variables`.
   */
  mapVariables?: ((body: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /**
   * When true (default), checks customer OAuth access before running and returns
   * hosted 15-minute connect-session URLs for any missing required slots.
   */
  autoConnectCheck?: boolean | undefined;
  /**
   * When true (default), fetches itemized `/prices/` USD receipt after completion.
   */
  includePrices?: boolean | undefined;
  /**
   * Default wait/polling options passed to `client.deployments.runAndWait`.
   */
  waitOptions?: WaitOptions | undefined;
}

export function createFlyMyAINextHandler(
  options: NextAgentHandlerOptions,
): (request: Request) => Promise<Response> {
  const autoConnectCheck = options.autoConnectCheck ?? true;
  const includePrices = options.includePrices ?? true;

  return async (request: Request): Promise<Response> => {
    try {
      const externalUserId = (await options.getExternalUserId(request))?.trim();
      if (!externalUserId) {
        return Response.json({ error: "Authentication required." }, { status: 401 });
      }

      const rawBody: unknown = await request.json().catch(() => ({}));
      const body: Record<string, unknown> =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};

      const wantStream =
        body["stream"] === true ||
        (request.headers.get("accept") ?? "").includes("text/event-stream");

      if (autoConnectCheck) {
        const access = await options.client.deployments.access(options.deploymentId, {
          externalUserId,
        });
        const missingSlots = findMissingSlots(access);
        if (missingSlots.length > 0) {
          const connectSessions: Record<string, ConnectSessionResponse> = {};
          for (const slot of missingSlots) {
            connectSessions[slot.slot] = await options.client.deployments.connectSession(
              options.deploymentId,
              {
                external_user_id: externalUserId,
                slot: slot.slot,
              },
            );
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
      }

      const variables = options.mapVariables
        ? options.mapVariables(body)
        : body["variables"] && typeof body["variables"] === "object"
          ? (body["variables"] as Record<string, unknown>)
          : body;

      const resourceSetId =
        typeof body["resource_set_id"] === "string" ? body["resource_set_id"] : undefined;
      const resourceSetRevision =
        typeof body["resource_set_revision"] === "number" ? body["resource_set_revision"] : undefined;

      const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
      const execution = await options.client.deployments.runAndWait(
        options.deploymentId,
        {
          external_user_id: externalUserId,
          variables,
          ...(resourceSetId !== undefined ? { resource_set_id: resourceSetId } : {}),
          ...(resourceSetRevision !== undefined
            ? { resource_set_revision: resourceSetRevision }
            : {}),
        },
        {
          ...options.waitOptions,
          idempotencyKey,
          signal: request.signal,
        },
      );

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
        prices,
      });
    } catch (err) {
      if (err instanceof FlyMyAIError) {
        return Response.json(
          {
            error: err.message,
            code: err.code,
            request_id: err.requestId,
          },
          { status: err.status ?? 502 },
        );
      }
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  };
}

export interface NextConnectHandlerOptions {
  client: FlyMyAI;
  deploymentId: string;
  getExternalUserId: (request: Request) => Promise<string | null> | string | null;
}

export function createFlyMyAIConnectHandler(
  options: NextConnectHandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    try {
      const externalUserId = (await options.getExternalUserId(request))?.trim();
      if (!externalUserId) {
        return Response.json({ error: "Authentication required." }, { status: 401 });
      }
      const rawBody: unknown = await request.json().catch(() => null);
      const body =
        rawBody && typeof rawBody === "object" ? (rawBody as Record<string, unknown>) : null;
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
        return Response.json({ error: err.message, code: err.code }, { status: err.status ?? 502 });
      }
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  };
}
